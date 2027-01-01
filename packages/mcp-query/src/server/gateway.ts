// Gateway re-server — re-expose a client's aggregated, namespaced upstream servers as one
// MCP server. Pairs the downstream MCPClient with an SDK Server: the deployable backend
// artifact (a single MCP endpoint fronting many). Same in-memory-Server proxy pattern as
// src/webmcp/index.ts (webMcpToolServer), but aggregating the whole multiplexed client.
//
// Two serving entries share one handler implementation (buildGatewayServer, below):
//   createGateway        — 2025-era: a hand-constructed long-lived Server + transport.
//   createGatewayHandler — 2026-07-28-era: createMcpHandler's per-exchange Server
//                          instances, with subscriptions/listen fan-out via ServerNotifier.

import { createMcpHandler, inputRequired, Server, SdkError, SdkErrorCode, ProtocolError, INVALID_PARAMS, CLIENT_CAPABILITIES_META_KEY, type CreateMcpHandlerOptions, type McpHttpHandler } from "@modelcontextprotocol/server";
import { withRoutingGuard } from "./routingGuard.js";
import { routingFromBody } from "../core/routingHeaders.js";
import { MissingRequiredClientCapabilityError } from "@modelcontextprotocol/client";
import type { MCPClient, CallAuditEntry, CallContext, CallRunInfo, UploadRelay } from "../core/client.js";
import { MCPError, type Tool } from "../core/types.js";
import { listKeyFor } from "../core/keys.js";
import type { CacheKey } from "../core/keys.js";
import { describeInteraction, isInputRequiredResult, type AuditInteraction, type ToolInteraction } from "../core/interaction.js";
import { AuthorizationError } from "./authorize.js";
import { applyInboundAuth, withListenAuth, type InboundAuthOptions } from "./inboundAuth.js";
import { invalidRequestState, isInteractionRelay, type RelayIdentity, type RelayStep } from "./interactionRelay.js";
import { TASKS_EXT, isTaskShaped } from "../core/tasksExt.js";
import { SKILLS_EXT } from "../core/skillsExt.js";
import { FILES_EXT, isUploadRequest, withoutLocalDownloads } from "../core/filesExt.js";
import { serverFilesCaps } from "../core/filesTransfer.js";
import { UploadRounds, type UploadCall, type UploadRelayOptions, type UploadRound } from "./uploadRelay.js";
import {
  UI_EXT,
  TaskIds,
  advertisedExtensions,
  declaredExtensions,
  finishToolCall,
  consumerEnvelopeMeta,
  installExtensionHandlers,
  readSkillFileFor,
  skillCallContext,
  stripUiMeta,
  upstreamMeta,
  cleanMeta,
  type GatewayExtensions,
} from "./gatewayExtensions.js";

export type { GatewayExtensions } from "./gatewayExtensions.js";

/**
 * What the gateway does when an upstream `tools/call` or `prompts/get` returns a
 * 2026-07-28 `input_required` (MRTR) result:
 * - `"answer"` (default, the historic behaviour): the gate's own `MCPClient` host handlers
 *   answer it, or it fails because the gate declared no such capability. The consumer never sees it.
 * - `"forward"`: the round is returned to the consumer (`inputRequests` after the gate's own
 *   interceptors, `requestState` byte-for-byte) and the consumer's retry is routed back to the
 *   same upstream. Elicitation requests only; the upstream is told the consumer's real
 *   elicitation capability. Covers `tools/call`, `prompts/get` and `resources/read`. A modern
 *   (2026-07-28) upstream's in-band round is handed on as it is. A 2025-era upstream asks with a
 *   server-initiated `elicitation/create` during the call: that is relayed through an
 *   {@link InteractionRelay} installed as the client's `interactions` (the gateway fails closed
 *   without one), in the consumer's own form (an `input_required` round for a modern consumer, a
 *   server-initiated `elicitation/create` for a 2025-era consumer that declared the capability).
 * - `"deny"`: the upstream is told the gate cannot ask anyone, and an `input_required` result
 *   anyway is refused with a -32003 error.
 */
export type InteractionMode = "answer" | "forward" | "deny";

/** One mode for every upstream, or a default plus per-upstream (server name) overrides. */
export type GatewayInteractions = InteractionMode | { default?: InteractionMode; upstreams?: Record<string, InteractionMode> };

/** Resolve the mode for one upstream. */
export function interactionModeFor(interactions: GatewayInteractions | undefined, server: string): InteractionMode {
  if (interactions === undefined) return "answer";
  if (typeof interactions === "string") return interactions;
  return (Object.hasOwn(interactions.upstreams ?? {}, server) ? interactions.upstreams![server] : undefined) ?? interactions.default ?? "answer";
}

/** What a {@link GatewayLocalTools} tool is given for one call. */
export interface GatewayLocalToolContext {
  /** The caller's `_meta` (principal, partition, ...): after inbound auth, without the consumer's own capability claims. */
  meta?: Record<string, unknown>;
  /** Aborted when the consumer cancels the request or disconnects. */
  signal?: AbortSignal;
  /**
   * The upstream tools a `tools/list` from this caller shows right now: after `filter` and `annotate`.
   * `name` is the upstream's own tool name; `tool` is the entry as listed (its `name` qualified as listed).
   * A tool the gateway hides is not in it.
   */
  listTools(): Array<{ server: string; name: string; tool: Tool }>;
  /**
   * Call an upstream tool the way a direct `tools/call` would: the same `_meta` hand-over, routing facts
   * and interceptor chain (policy, approval, circuit breaker, rate limit, redaction, audit). `run` marks
   * the call as one step of a larger run; it reaches the interceptors as `context.run` and the audit entry
   * as `run`. Resolves to the tool's result, or rejects with whatever the chain rejects with (e.g. an
   * `AuthorizationError`). An upstream that asks for input (`input_required`) or returns a task handle is
   * not forwarded from here. This does not check what `listTools` shows: a caller that must honour hiding checks it first.
   */
  callTool(server: string, tool: string, args: Record<string, unknown>, opts?: { run?: CallRunInfo; signal?: AbortSignal }): Promise<unknown>;
}

/**
 * Tools the gateway serves itself, next to (or instead of) the upstreams' (mcp-gate's code mode uses this).
 * They are listed first, under the names given (never namespaced), and `call` runs them. They are not
 * subject to `filter`/`annotate`, and a call of one does not pass the client's interceptor chain (no policy, rate limit
 * or circuit breaker judges it; it is not audited unless it audits itself). Whatever they do to upstreams goes through
 * {@link GatewayLocalToolContext.callTool}, which does.
 */
export interface GatewayLocalTools {
  /** The tools to list. Read on every `tools/list`. An upstream tool whose listed name equals one of these is left out of the list. */
  list(): Tool[];
  /**
   * `"hide"`: the upstreams' tools are left out of `tools/list` and a `tools/call` naming one is refused with
   * `refusal(name)`; the local tools are the whole tool surface. Default `"show"`.
   */
  upstream?: "show" | "hide";
  /** The message for a refused upstream call when `upstream` is `"hide"`. */
  refusal?: (name: string) => string;
  /** Run a local tool. Return a tool result (`isError: true` for a tool-level failure) or throw for a protocol-level error. */
  call(name: string, args: Record<string, unknown>, ctx: GatewayLocalToolContext): Promise<unknown>;
}

export interface GatewayOptions {
  name?: string;
  version?: string;
  /** Prefix tool/prompt names with `${server}.` so they're unambiguous. Default true. */
  namespace?: boolean;
  /** Exclude servers/items from the gateway. */
  filter?: (server: string, kind: "tool" | "resource" | "prompt", name: string) => boolean;
  /**
   * Extra `_meta` merged into a listed tool/resource/prompt (a returned key wins over an
   * upstream `_meta` key of the same name). Return undefined to leave an item untouched.
   * `name` is the upstream (un-namespaced) name, or the URI for a resource. Used by
   * mcp-gate to flag approval-gated tools; list-only — it never changes call behavior.
   */
  annotate?: (server: string, kind: "tool" | "resource" | "prompt", name: string) => Record<string, unknown> | undefined;
  /**
   * How upstream `input_required` (MRTR) rounds are handled; see {@link InteractionMode}.
   * Default `"answer"`. Give an object for per-upstream overrides.
   */
  interactions?: GatewayInteractions;
  /**
   * Map the host-verified bearer token (`AuthInfo` from the SDK's `requireBearerAuth` /
   * `verifyBearerToken`, delivered as `handler.fetch(req, { authInfo })`) into each call's
   * `_meta` (`principal`, `authScopes`, `authClientId`) so policy, `partitionFrom` and audit can
   * use it. Verifier-owned keys supplied by the caller are always dropped. `true` uses defaults.
   */
  inboundAuth?: boolean | InboundAuthOptions;
  /**
   * Called on the answer hop of a forwarded round (`interactions: "forward"`): the consumer's
   * retry carries `inputResponses`, and this hook may rewrite them (redact, decline) or refuse
   * the retry (throw) before anything goes upstream. `requestState` never passes through it.
   * Absent: answers are forwarded untouched. mcp-gate installs one from its `redact` rules and
   * `answerPolicy`.
   */
  guardAnswers?: AnswerGuard;
  /**
   * Called on the request hop of a relayed round (`interactions: "forward"` to a 2025-era upstream, see
   * {@link InteractionRelay}): the upstream's elicitation, before the consumer is shown it. A modern
   * upstream's in-band round passes the client's interceptor chain (redact, URL policy) instead; this
   * hook is that same step for the round the chain never sees. It may rewrite the requests (redact) or
   * refuse (throw: the upstream's request is cancelled and the consumer's call fails with the error).
   * Absent: requests are forwarded untouched. mcp-gate installs one from its `redact` rules and `urlElicitation` policy.
   */
  guardInputRequests?: InputRequestGuard;
  /**
   * Which MCP extensions the gateway offers and passes through: tasks, skills, MCP Apps (UI) and an
   * opt-in allowlist for unknown extension methods; see {@link GatewayExtensions}. An extension is
   * offered to a consumer only when an upstream advertises it, this policy allows it and the consumer
   * declared it. Default: the three known extensions allowed, no generic pass-through.
   */
  extensions?: GatewayExtensions;
  /**
   * EXPERIMENTAL, MAY CHANGE. Pass an upstream's upload request (files extension, `io.modelcontextprotocol/files`) on to the
   * consumer, which uploads to the targets itself and repeats the call. Needs a client with `experimental.files.upload`, and a
   * consumer that speaks 2026-07-28 and declares `upload`. Only `url` targets with `credentials: "omit"` are passed on. The
   * rounds are kept in memory: the repeated call must reach the same gateway. Default off: an upload request fails the call.
   */
  uploads?: boolean | UploadRelayOptions;
  /**
   * Derive the tenant partition from request `_meta`. A task id is bound to the partition (and
   * `_meta.principal`) that created it, so another tenant cannot poll, answer or cancel it.
   * Default `(meta) => meta?.partition`; mcp-gate passes its own `partitionFrom`.
   */
  partitionFrom?: (meta: Record<string, unknown> | undefined) => string | undefined;
  /** Hide a skill from `skills/list` and refuse it on `skills/get` / file reads, by upstream server and `SKILL.md` URI. List-only filtering; call-time policy is the interceptor chain's. */
  skillFilter?: (server: string, uri: string) => boolean;
  /** Audit sink for refusals that never reach the interceptor chain (e.g. another tenant's task id). */
  audit?: (entry: CallAuditEntry) => void;
  /** Tools the gateway serves itself; see {@link GatewayLocalTools}. Absent: `tools/list` and `tools/call` are exactly the upstreams'. */
  localTools?: GatewayLocalTools;
}

/** What an {@link AnswerGuard} sees: one forwarded round's answers, before they go upstream. */
export interface AnswerGuardRequest {
  /** `tools/call`, `prompts/get`, `resources/read` (`"resource"`: `target` is the URI), or `tasks/update` (`"task"`: `target` is the tool that started the task). */
  kind: "tool" | "prompt" | "resource" | "task";
  server: string;
  /** Un-namespaced tool or prompt name, or the resource URI. */
  target: string;
  args?: Record<string, unknown>;
  /** The consumer's `_meta` (principal, partition, ...), as for any other call. */
  context?: { meta?: Record<string, unknown> };
  /** The consumer's answers, keyed like the previous round's `inputRequests`. */
  inputResponses: Record<string, unknown>;
}

/** The guard's verdict: the answers to send upstream, and (names only, never values) what changed. */
export interface AnswerGuardResult {
  inputResponses: Record<string, unknown>;
  /** Paths of redacted values, e.g. `q0.content.password`. */
  redactedFields?: string[];
  /** Keys of input requests whose answer was replaced by a decline. */
  declined?: string[];
}

export type AnswerGuard = (req: AnswerGuardRequest) => AnswerGuardResult | Promise<AnswerGuardResult>;

/** What an {@link InputRequestGuard} sees: the requests a relayed upstream wants shown to the consumer. */
export interface InputRequestGuardRequest {
  kind: "tool" | "prompt" | "resource";
  server: string;
  /** Un-namespaced tool or prompt name, or the resource URI. */
  target: string;
  context?: { meta?: Record<string, unknown> };
  /** Keyed like an `input_required` round's `inputRequests`. */
  inputRequests: Record<string, { method: string; params?: Record<string, unknown> }>;
}

/** The (possibly redacted) requests to show. Throw an `AuthorizationError` to refuse the round. */
export type InputRequestGuard = (req: InputRequestGuardRequest) => { inputRequests: InputRequestGuardRequest["inputRequests"] } | Promise<{ inputRequests: InputRequestGuardRequest["inputRequests"] }>;

export interface GatewayHandlerOptions extends GatewayOptions {
  /** Passthrough to createMcpHandler — see its own TSDoc for each option. */
  legacy?: CreateMcpHandlerOptions["legacy"];
  onerror?: CreateMcpHandlerOptions["onerror"];
  responseMode?: CreateMcpHandlerOptions["responseMode"];
  keepAliveMs?: CreateMcpHandlerOptions["keepAliveMs"];
  maxSubscriptions?: CreateMcpHandlerOptions["maxSubscriptions"];
  bus?: CreateMcpHandlerOptions["bus"];
}

/**
 * Thrown in place of an upstream's raw `MissingRequiredClientCapability` (-32021): that
 * error's `requiredCapabilities` describes what mcp-query's own connection to the
 * *upstream* lacks, which is misleading if rethrown verbatim to the gateway's actual
 * consumer (a different hop, a different client capability set entirely).
 */
export class GatewayUpstreamCapabilityError extends Error {
  readonly code = -32004;
  constructor(
    readonly server: string,
    readonly requiredCapabilities: unknown,
    message?: string,
  ) {
    super(message ?? `upstream "${server}" requires a client capability the gateway's connection to it does not declare`);
    this.name = "GatewayUpstreamCapabilityError";
  }
}

/** The slice of the SDK's handler context the MRTR pass-through reads. */
interface MrtrCtx {
  http?: { authInfo?: import("./inboundAuth.js").InboundAuthInfo };
  mcpReq: {
    signal?: AbortSignal;
    envelope?: Record<string, unknown>;
    inputResponses?: unknown;
    requestState<T = unknown>(): T | undefined;
  };
}

const SEP = ".";

/** The first protocol revision with upload requests. */
const FIRST_FILES_REVISION = "2026-07-28";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The wire code of MissingRequiredClientCapability (-32021). */
const MISSING_CAPABILITY = -32021;

/**
 * Translate an upstream's "missing required client capability" into the gateway-facing
 * {@link GatewayUpstreamCapabilityError}; rethrow anything else. `MCPClient` wraps the SDK's
 * error in an `MCPError` (code -32021, `data.requiredCapabilities`) before it reaches here, so
 * that is what is matched; the raw SDK error is matched too for embedders that hand the
 * gateway a client of their own. With `passthrough` (a forwarding upstream) the capability
 * that is missing is the consumer's own, so -32021 is the right code and is left alone.
 */
async function viaUpstream<T>(server: string, run: () => Promise<T>, passthrough: boolean | ((required: unknown) => boolean) = false): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const required = (e as { requiredCapabilities?: unknown } | null)?.requiredCapabilities ?? (e as { data?: { requiredCapabilities?: unknown } } | null)?.data?.requiredCapabilities;
    if (!(typeof passthrough === "function" ? passthrough(required) : passthrough)) {
      if (e instanceof MissingRequiredClientCapabilityError) {
        throw new GatewayUpstreamCapabilityError(server, e.requiredCapabilities, e.message);
      }
      if (e instanceof MCPError && e.code === MISSING_CAPABILITY) {
        throw new GatewayUpstreamCapabilityError(server, (e.data as { requiredCapabilities?: unknown } | undefined)?.requiredCapabilities, e.message);
      }
    }
    throw e;
  }
}

/**
 * Build the (stateless, side-effect-free) request-handler wiring shared by both serving
 * entries below. Safe to call once per exchange — registers request handlers only, no
 * subscriptions or other cross-request state (that's each entry's own job, since a
 * per-request modern Server and a long-lived legacy Server manage it very differently).
 */
function buildGatewayServer(
  client: MCPClient,
  opts: GatewayOptions = {},
  ids: TaskIds = new TaskIds(opts.extensions?.tasksSecret),
  rounds: UploadRounds = new UploadRounds(typeof opts.uploads === "object" ? opts.uploads : {}),
): Server {
  const namespace = opts.namespace ?? true;
  const keep = (server: string, kind: "tool" | "resource" | "prompt", name: string) =>
    opts.filter?.(server, kind, name) ?? true;
  const withMeta = <T extends object>(item: T, server: string, kind: "tool" | "resource" | "prompt", name: string): T => {
    const extra = opts.annotate?.(server, kind, name);
    if (!extra) return item;
    return { ...item, _meta: { ...((item as { _meta?: Record<string, unknown> })._meta ?? {}), ...extra } };
  };
  const qualify = (server: string, name: string) => (namespace ? `${server}${SEP}${name}` : name);
  const servers = () => client.connections().map((c) => c.name);

  const server = new Server(
    { name: opts.name ?? "mcp-query-gateway", version: opts.version ?? "0.1.0" },
    { capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true } } },
  );
  // ── inbound auth: ONE choke point ──
  // With `inboundAuth`, every request handler (tools/prompts/resources, task, skill and extension
  // handlers installed below) sees `params._meta` rebuilt from the host-verified token: the
  // verifier-owned keys (principal, partition, authScopes, authClientId) are replaced, never
  // trusted from the consumer. Installed before any handler is registered, so none can bypass it.
  if (opts.inboundAuth) {
    type Ctx = MrtrCtx;
    const register = server.setRequestHandler.bind(server) as (...a: unknown[]) => void;
    const remap = (params: Record<string, unknown> | undefined, ctx: Ctx): Record<string, unknown> | undefined => {
      const meta = applyInboundAuth(params?._meta as Record<string, unknown> | undefined, ctx.http?.authInfo, opts.inboundAuth);
      if (meta === undefined && params === undefined) return params;
      const out = { ...(params ?? {}) };
      if (meta !== undefined) out._meta = meta;
      else delete out._meta;
      return out;
    };
    // Handlers also read the raw per-request meta off `ctx.mcpReq._meta` (the extension handlers
    // prefer it over params), so that is replaced too, on a proxy: the SDK's own context is untouched.
    const ctxFor = (ctx: Ctx): Ctx => {
      const mcpReq = ctx.mcpReq as unknown as Record<string, unknown>;
      const raw = mcpReq._meta as Record<string, unknown> | undefined;
      if (raw === undefined) return ctx;
      const mapped = applyInboundAuth(raw, ctx.http?.authInfo, opts.inboundAuth);
      const reqProxy = new Proxy(mcpReq, {
        get: (t, k) => (k === "_meta" ? mapped : typeof t[k as string] === "function" ? (t[k as string] as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, k, t)),
      });
      return new Proxy(ctx as object, { get: (t, k) => (k === "mcpReq" ? reqProxy : Reflect.get(t, k, t)) }) as Ctx;
    };
    // Two registration shapes exist: (method, handler(request, ctx)) and
    // (method, { params: schema }, handler(params, ctx)) (the extension methods).
    (server as unknown as { setRequestHandler: (...a: unknown[]) => void }).setRequestHandler = (...a: unknown[]) => {
      const handler = a[a.length - 1] as (x: never, ctx: Ctx) => unknown;
      const wrapped =
        a.length >= 3
          ? (params: Record<string, unknown> | undefined, ctx: Ctx) => handler(remap(params, ctx) as never, ctxFor(ctx))
          : (req: { params?: Record<string, unknown> }, ctx: Ctx) => handler({ ...req, params: remap(req.params, ctx) } as never, ctxFor(ctx));
      register(...a.slice(0, -1), wrapped);
    };
  }
  const partitionOf = opts.partitionFrom ?? ((meta: Record<string, unknown> | undefined) => (typeof meta?.partition === "string" ? meta.partition : undefined));

  // ── extension negotiation (#82) ──
  // `capabilities.extensions` is computed per consumer: what upstreams advertise AND policy allows,
  // narrowed to what this consumer declared once its declaration is known (`initialize` on the
  // 2025 era; the per-request envelope on 2026-07-28). Before it is known (nothing declared yet)
  // the full computed set is shown, so a modern `server/discover` still tells a client what exists.
  // ── relayed upload requests (files extension, #84) ──
  const filesOf = (caps: unknown) => serverFilesCaps((caps as { extensions?: Record<string, unknown> } | undefined)?.extensions?.[FILES_EXT]);
  /** Can an upload request of this upstream be passed on to a consumer that declared `upload`? */
  const relaysUploads = (s: string): boolean => {
    const c = client.connection(s);
    return Boolean(opts.uploads) && !opts.extensions?.deny?.includes(FILES_EXT) && c?.era === "modern" && filesOf(c.capabilities).upload && filesOf(c.clientCapabilities).upload;
  };
  /** What the consumer declared for the files extension on this request. Nothing counts on the 2025 protocol, which has no upload requests. */
  const consumerFiles = (ctx: MrtrCtx | undefined, meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
    if (!((server.getNegotiatedProtocolVersion() ?? "") >= FIRST_FILES_REVISION)) return undefined;
    return declaredExtensions({ allow: [FILES_EXT] }, server, ctx as never, meta)[FILES_EXT] as Record<string, unknown> | undefined;
  };
  const declaresUpload = (ctx: MrtrCtx | undefined, meta: Record<string, unknown> | undefined): boolean => serverFilesCaps(consumerFiles(ctx, meta)).upload;
  /** The files settings for one upstream call: `upload` only for a consumer that gets the request. Undefined: leave the declaration as it is. */
  const filesFor = (s: string, relay: boolean, consumer?: Record<string, unknown>): Record<string, object> | undefined => {
    const own = (client.connection(s)?.clientCapabilities?.extensions as Record<string, Record<string, object>> | undefined)?.[FILES_EXT];
    if (!own?.upload) return undefined;
    if (relay) return { upload: {}, ...(own.download && consumer?.download ? { download: {} } : {}) };
    const { upload: _performedByNobody, ...rest } = own;
    return interactionModeFor(opts.interactions, s) === "answer" ? rest : undefined;
  };
  const staticCaps = server.getCapabilities.bind(server);
  type Caps = ReturnType<Server["getCapabilities"]>;
  (server as { getCapabilities: () => Caps }).getCapabilities = () => {
    const known = server.getClientCapabilities();
    const consumer = known === undefined ? undefined : declaredExtensions(opts.extensions, server, undefined, undefined);
    const extensions = advertisedExtensions(client, opts.extensions, consumer);
    // `upload` only while an upstream has it, and never to a 2025-era consumer, which cannot be sent an upload request.
    if (servers().some(relaysUploads) && (known === undefined || declaresUpload(undefined, undefined))) extensions[FILES_EXT] = { ...extensions[FILES_EXT], upload: {} };
    return Object.keys(extensions).length ? ({ ...staticCaps(), extensions } as Caps) : staticCaps();
  };
  // ── a finished task's result ──
  // The result of a finished task takes the place of the `tools/call` result, so an `input_required` in it is
  // held to the same `interactions` mode as a direct one. The client that polled the task does not see it as a
  // round (it only judges `tools/call` answers), so it is judged here, before the consumer can be asked anything.
  const judgeTaskResult = (s: string, tool: string, result: unknown, meta: Record<string, unknown> | undefined): void => {
    if (!isInputRequiredResult(result)) return;
    const mode = interactionModeFor(opts.interactions, s);
    const other = Object.entries(result.inputRequests ?? {}).find(([, r]) => r?.method !== "elicitation/create");
    let why: string | undefined;
    if (mode === "deny") why = `denied: ${s} asked for input, and this gateway does not relay interactions`;
    else if (mode === "answer") why = `denied: ${s}.${tool} finished a task with a request for input, which this gateway does not relay`;
    else if (other) why = `denied: ${s} sent a ${other[1]?.method} request ("${other[0]}"); only elicitation is forwarded`;
    if (why === undefined) return;
    opts.audit?.({
      at: Date.now(), ms: 0, server: s, kind: "task", target: tool, principal: meta?.principal,
      outcome: "denied", error: why, interaction: describeInteraction(result, undefined),
    });
    throw new AuthorizationError(why);
  };
  // The same rule for a `tasks/*` or passed-through extension request that is itself answered with a request for
  // input. Only tools/call, prompts/get and resources/read can carry a round to a consumer, so outside "answer"
  // (the gateway client's own handlers) it is refused.
  const ownAnswers = (s: string): boolean => interactionModeFor(opts.interactions, s) === "answer";
  const refuseRound = (s: string, method: string, result: unknown): void => {
    if (!ownAnswers(s) && isInputRequiredResult(result)) throw new AuthorizationError(`denied: ${s} answered ${method} with a request for input, which this gateway does not relay`);
  };
  installExtensionHandlers({
    judgeTaskResult,
    ownAnswers,
    refuseRound,
    client,
    server,
    ext: opts.extensions,
    ids,
    namespace,
    partitionOf,
    guardAnswers: opts.guardAnswers,
    skillFilter: opts.skillFilter,
    audit: opts.audit,
  });

  // ── MRTR pass-through (#82) ──
  // Returns the per-call `_meta` and retry params for an upstream whose mode isn't "answer",
  // plus a `settle` that turns an upstream `input_required` into this gateway's own result.
  // "answer" returns undefined: the call is made exactly as before.
  const mrtr = async (s: string, req: { params: { _meta?: unknown; arguments?: unknown } }, ctx: MrtrCtx, kind: "tool" | "prompt" | "resource", target: string, declared: Record<string, object> = {}, round?: UploadRound) => {
    const mode = interactionModeFor(opts.interactions, s);
    if (mode === "answer") return undefined;
    const callerMeta = req.params._meta as Record<string, unknown> | undefined;
    const consumerCaps = (ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? callerMeta?.[CLIENT_CAPABILITIES_META_KEY] ?? server.getClientCapabilities()) as
      | { elicitation?: object }
      | undefined;
    // Per-request client capabilities for the upstream hop: the consumer's real elicitation
    // support when forwarding, nothing when denying. Never claim more than we can deliver.
    const caps = mode === "forward" && consumerCaps?.elicitation ? { elicitation: consumerCaps.elicitation } : {};
    const state = round ? round.requestState : ctx.mcpReq.requestState<string>();
    const interaction: ToolInteraction = {
      ...(ctx.mcpReq.inputResponses ? { inputResponses: ctx.mcpReq.inputResponses as Record<string, unknown> } : {}),
      ...(state !== undefined ? { requestState: state } : {}),
    };
    // The answer hop: let the guard redact/decline/refuse what the consumer typed before it
    // goes upstream. `requestState` is not handed to the guard and is left as it came.
    if (mode === "forward" && opts.guardAnswers && interaction.inputResponses) {
      const guarded = await opts.guardAnswers({
        kind,
        server: s,
        target,
        args: (req.params.arguments as Record<string, unknown> | undefined) ?? {},
        context: callerMeta ? { meta: callerMeta } : undefined,
        inputResponses: interaction.inputResponses,
      });
      interaction.inputResponses = guarded.inputResponses;
      if (guarded.redactedFields?.length || guarded.declined?.length) {
        interaction.answers = { ...(guarded.redactedFields?.length ? { redactedFields: guarded.redactedFields } : {}), ...(guarded.declined?.length ? { declined: guarded.declined } : {}) };
      }
    }
    const meta = upstreamMeta(callerMeta, client.connection(s), declared, caps) as Record<string, unknown>;
    const settle = (res: unknown): unknown => {
      if (!isInputRequiredResult(res)) return res;
      if (mode === "deny") throw new AuthorizationError(`denied: ${s} asked for input, and this gateway does not relay interactions`);
      const requests = res.inputRequests ?? {};
      for (const [key, r] of Object.entries(requests)) {
        if (r.method !== "elicitation/create") throw new AuthorizationError(`denied: ${s} sent a ${r.method} request ("${key}"); only elicitation is forwarded`);
      }
      // Rebuild with only the three MRTR fields; requestState is passed through untouched.
      return inputRequired({
        ...(res.inputRequests ? { inputRequests: res.inputRequests as never } : {}),
        ...(res.requestState !== undefined ? { requestState: res.requestState } : {}),
      });
    };
    return { meta, interaction, settle };
  };


  // ── relayed interactions: `forward` to a 2025-era upstream (#82) ──
  // A 2025-era upstream asks with a server-initiated `elicitation/create` while the call is open. The
  // InteractionRelay (the client's `interactions`) holds the call, and this turns what it holds into a
  // round in the form the consumer's era uses: an `input_required` result either way. A modern consumer
  // retries it; for a 2025-era consumer the SDK's legacy shim turns the same result into a
  // server-initiated `elicitation/create` and re-enters this handler with the answer. Both come back
  // here with the same one-use `requestState`.
  const relayOf = () => (isInteractionRelay(client.interactions) ? client.interactions : undefined);
  const relays = (s: string): boolean => interactionModeFor(opts.interactions, s) === "forward" && client.connection(s)?.era === "legacy";
  const OP_KIND = { tool: "call", prompt: "prompt", resource: "read" } as const;
  const relayed = async <T>(
    s: string,
    kind: "tool" | "prompt" | "resource",
    target: string,
    args: Record<string, unknown>,
    req: { params: { _meta?: unknown } },
    ctx: MrtrCtx,
    start: () => Promise<T>,
  ): Promise<{ done: T } | { round: unknown }> => {
    const relay = relayOf();
    if (!relay) {
      throw new GatewayUpstreamCapabilityError(
        s,
        { elicitation: {} },
        `interactions "forward" for the 2025-era upstream "${s}" needs an InteractionRelay as the client's \`interactions\` (new MCPClient({ interactions: new InteractionRelay() })); none is installed, so the request cannot be relayed`,
      );
    }
    const callerMeta = req.params._meta as Record<string, unknown> | undefined;
    const partition = partitionOf(callerMeta);
    const who: RelayIdentity = { ...(typeof callerMeta?.principal === "string" ? { principal: callerMeta.principal } : {}), ...(partition !== undefined ? { partition } : {}) };
    const expect = { server: s, surface: kind, target } as const;
    const note = (outcome: CallAuditEntry["outcome"], interaction: AuditInteraction, error?: string) =>
      opts.audit?.({ at: Date.now(), ms: 0, server: s, kind: OP_KIND[kind], target, principal: callerMeta?.principal, outcome, ...(error ? { error } : {}), interaction });
    const caps = (ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? callerMeta?.[CLIENT_CAPABILITIES_META_KEY] ?? server.getClientCapabilities()) as
      | { elicitation?: { form?: object; url?: object } }
      | undefined;
    // An empty `elicitation: {}` means form (the pre-url declaration); url needs its own sub-capability.
    const accepts = (p: Record<string, unknown>): boolean => {
      const el = caps?.elicitation;
      if (!el) return false;
      return p.mode === "url" ? el.url !== undefined : el.form !== undefined || el.url === undefined;
    };
    const state = ctx.mcpReq.requestState<string>();
    let step: RelayStep<T>;
    if (state !== undefined) {
      const pending = relay.inspect(state, who, expect); // unknown / spent / someone else's: one generic error
      let responses = (ctx.mcpReq.inputResponses ?? {}) as Record<string, unknown>;
      let scrub: Pick<AuditInteraction, "redactedFields" | "declined"> = {};
      if (opts.guardAnswers) {
        try {
          const g = await opts.guardAnswers({ kind, server: s, target, args: pending.args, context: callerMeta ? { meta: callerMeta } : undefined, inputResponses: responses });
          responses = g.inputResponses;
          scrub = { ...(g.redactedFields?.length ? { redactedFields: g.redactedFields } : {}), ...(g.declined?.length ? { declined: g.declined } : {}) };
        } catch (e) {
          relay.cancel(state, who, expect); // a refused answer must not leave the upstream waiting
          throw e;
        }
      }
      note("ok", { phase: "response", ...scrub });
      step = await relay.resume<T>(state, who, expect, responses, ctx.mcpReq.signal);
    } else {
      step = await relay.begin<T>(
        {
          ...expect,
          args,
          who,
          accepts,
          signal: ctx.mcpReq.signal,
          onExpire: (ask) => note("error", { phase: "response", declined: [ask.key] }, `the consumer did not answer in time; ${s}'s request was declined`),
        },
        start,
      );
    }
    if (step.kind === "done") return { done: step.value };
    let inputRequests: Record<string, { method: string; params?: Record<string, unknown> }> = { [step.key]: { method: "elicitation/create", params: step.params } };
    try {
      if (opts.guardInputRequests) inputRequests = (await opts.guardInputRequests({ kind, server: s, target, context: callerMeta ? { meta: callerMeta } : undefined, inputRequests })).inputRequests;
    } catch (e) {
      relay.cancel(step.state, who, expect);
      note(e instanceof AuthorizationError ? "denied" : "error", describeInteraction({ resultType: "input_required", inputRequests }, undefined)!, e instanceof Error ? e.message : String(e));
      throw e;
    }
    note("ok", describeInteraction({ resultType: "input_required", inputRequests }, undefined)!);
    return { round: inputRequired({ inputRequests: inputRequests as never, requestState: step.state }) };
  };

  // SEP-2549 cache hints: the 2026-07-28 encode step reads `ttlMs`/`cacheScope` directly
  // off the object a handler returns. Harmless extra fields on legacy (2025) responses —
  // unaware clients ignore unknown result keys — so both serving entries share this.
  const hint = (key: CacheKey): { ttlMs?: number; cacheScope?: "public" | "private" } => {
    const e = client.cache.getSnapshot(key);
    if (!e || e.status !== "success") return {};
    const ttlMs = Math.max(0, Math.round(e.staleTime - (Date.now() - e.updatedAt)));
    return { ttlMs, ...(e.scope ? { cacheScope: e.scope } : {}) };
  };
  // A list the gateway filters or annotates may differ between callers (a `filter` closure can read
  // anything), so it is never `public`. Same when MCP Apps metadata is present: it is stripped per
  // consumer declaration, and a shared cache would hand one consumer another's view.
  const narrowed = Boolean(opts.filter || opts.annotate || opts.skillFilter);
  /**
   * The cache hints for an aggregated list, safe for the aggregate: the minimum remaining ttl of the
   * contributing upstreams (an upstream with no entry yet counts as 0), and `public` only when EVERY
   * contributor said `public` and nothing caller-specific happened here; anything else is `private`.
   */
  const aggregateHint = (ss: string[], key: (s: string) => CacheKey, callerSpecific = false) => {
    const hints = ss.map((s) => hint(key(s)));
    if (!hints.length) return {};
    const ttlMs = hints.some((h) => h.ttlMs === undefined) ? 0 : Math.min(...hints.map((h) => h.ttlMs!));
    const pub = !narrowed && !callerSpecific && hints.every((h) => h.cacheScope === "public");
    return { ttlMs, cacheScope: pub ? ("public" as const) : ("private" as const) };
  };
  const listHint = (ss: string[], what: "tools" | "resources" | "prompts", callerSpecific = false) => aggregateHint(ss, (s) => listKeyFor(s, what), callerSpecific);
  const hasUi = (items: Array<{ _meta?: unknown; uri?: string }>) => items.some((i) => (typeof i.uri === "string" && i.uri.startsWith("ui://")) || (isRecord(i._meta) && (isRecord(i._meta.ui) || "ui/resourceUri" in i._meta)));
  // Deterministic order (the spec says servers SHOULD return tools/list in a stable order): by upstream
  // name, then item name, in plain code-unit order, whatever order upstreams connected or listed in.
  const byKey = <T>(items: T[], key: (item: T) => string): T[] => [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const sortedServers = () => byKey(servers(), (s) => s);
  const routing = (method: string, params: unknown, inputSchema?: unknown) => routingFromBody(method, params, inputSchema);
  /**
   * The consumer's per-request `clientInfo` / `logLevel` (lifted out of `_meta` by the SDK into the
   * envelope) put back on the request's `_meta` so they traverse the gate with the trace context.
   * They are the only envelope fields added: capabilities are the gateway's to declare, and the
   * verifier-owned keys (principal, partition, authScopes, authClientId) never come from here.
   */
  const withEnvelope = <R extends { params: { _meta?: unknown } }>(req: R, ctx: MrtrCtx): R => {
    const env = consumerEnvelopeMeta(ctx);
    if (!Object.keys(env).length) return req;
    return { ...req, params: { ...req.params, _meta: { ...((req.params._meta as Record<string, unknown> | undefined) ?? {}), ...env } } };
  };
  // The server the read will really go to, so its `interactions` mode and the caller's `_meta` apply to it: a
  // resource a policy hides from the list, or one only a `schemeMap` routes, is still readable.
  const findResourceServer = (uri: string): string | undefined =>
    client.resourceServer?.(uri) ?? servers().find((s) => client.listResources(s).some((r) => r.uri === uri));

  // One upstream tool call made on behalf of a gateway-local tool: the same steps as a direct `tools/call`
  // (name resolution, `_meta` hand-over, routing facts from the call itself, the interceptor chain), except
  // that nothing the consumer declared is passed on, and an `input_required` or task result is refused.
  const innerCall = async (s: string, tool: string, args: Record<string, unknown>, callerMeta: Record<string, unknown> | undefined, o: { run?: CallRunInfo; signal?: AbortSignal } | undefined): Promise<unknown> => {
    const qualifiedName = qualify(s, tool);
    const def = client.listTools(s).find((t) => t.name === tool);
    const files = filesFor(s, false);
    const meta = upstreamMeta(callerMeta, client.connection(s), files ? { [FILES_EXT]: files } : {});
    const route = routing("tools/call", { name: qualifiedName, arguments: args }, def?.inputSchema);
    const res = await viaUpstream(s, () =>
      client.callTool(`${s}.${tool}`, args, { signal: o?.signal, context: { ...(meta ? { meta } : {}), routing: route, ...(o?.run ? { run: o.run } : {}) }, ...(ownAnswers(s) ? {} : { interaction: {} }), relayUploads: { refuse: `${qualifiedName} asked for a file upload, which cannot be completed from here` } }),
    );
    if (isInputRequiredResult(res) || isTaskShaped(res)) {
      throw new MCPError("protocol", `${qualifiedName} answered with ${isTaskShaped(res) ? "a task" : "a request for input"}, which cannot be completed from here`, s);
    }
    return res;
  };

  // ── tools ──
  server.setRequestHandler("tools/list", (req, ctx) => {
    const ss = sortedServers();
    // MCP Apps metadata is offered only to a consumer that declared the UI extension.
    const ui = Object.hasOwn(declaredExtensions(opts.extensions, server, ctx as never, req.params?._meta as Record<string, unknown> | undefined), UI_EXT);
    const tools = upstreamTools(ui);
    if (!opts.localTools) return { tools, ...listHint(ss, "tools", hasUi(tools)) };
    // The gateway's own tools come first; an upstream tool listed under the same name is shadowed by them.
    const own = opts.localTools.list();
    const taken = new Set(own.map((t) => t.name));
    return { tools: [...own, ...(opts.localTools.upstream === "hide" ? [] : tools.filter((t) => !taken.has(t.name)))], ...listHint(ss, "tools", true) };
  });
  const upstreamEntries = (ui: boolean) =>
    sortedServers().flatMap((s) => byKey(client.listTools(s), (t) => t.name).filter((t) => keep(s, "tool", t.name)).map((t) => ({ server: s, name: t.name, tool: { ...withMeta(ui ? t : stripUiMeta(t), s, "tool", t.name), name: qualify(s, t.name) } })));
  const upstreamTools = (ui: boolean) => upstreamEntries(ui).map((e) => e.tool);
  server.setRequestHandler("tools/call", async (rawReq, ctx) => {
    const req = withEnvelope(rawReq, ctx);
    const local = opts.localTools;
    if (local && local.list().some((t) => t.name === req.params.name)) {
      const callerMeta = cleanMeta(req.params._meta as Record<string, unknown> | undefined);
      const args = (req.params.arguments as Record<string, unknown> | undefined) ?? {};
      const ui = Object.hasOwn(declaredExtensions(opts.extensions, server, ctx as never, req.params._meta as Record<string, unknown> | undefined), UI_EXT);
      return (await local.call(req.params.name, args, {
        ...(callerMeta ? { meta: callerMeta } : {}),
        signal: ctx.mcpReq.signal,
        listTools: () => upstreamEntries(ui),
        callTool: (srv, t, a, o) => innerCall(srv, t, a, callerMeta, o),
      })) as never;
    }
    if (local?.upstream === "hide") {
      throw new ProtocolError(INVALID_PARAMS, local.refusal?.(String(req.params.name)) ?? `Unknown tool: ${JSON.stringify(String(req.params.name).slice(0, 64))}`);
    }
    const [s, tool] = split(req.params.name, servers(), namespace);
    // Forward the caller's _meta (tenant/principal/progressToken) so context traverses
    // the gate — without this, multi-tenant _meta dies at the gate.
    const callerMeta = req.params._meta as Record<string, unknown> | undefined;
    // What the consumer declared (tasks, MCP Apps, ...) is what the upstream is told, and no more.
    const declared = declaredExtensions(opts.extensions, server, ctx as never, callerMeta);
    const args = (req.params.arguments as Record<string, unknown>) ?? {};
    const partition = partitionOf(callerMeta);
    const consumer = consumerFiles(ctx, callerMeta);
    const relaying = relaysUploads(s) && serverFilesCaps(consumer).upload;
    const files = filesFor(s, relaying, consumer);
    if (files) declared[FILES_EXT] = files;
    const upCall: UploadCall | undefined = relaying ? { upstream: client.connection(s)!, tool, args, principal: callerMeta?.principal, ...(partition !== undefined ? { partition } : {}) } : undefined;
    // A token of ours never goes upstream: it stands for what the upstream sent, for exactly this call and caller.
    const sent = ctx.mcpReq.requestState<string>();
    let round: UploadRound | undefined;
    // These refusals never reach the chain, so they are audited here.
    const audited = (e: unknown): never => {
      opts.audit?.({ at: Date.now(), ms: 0, server: s, kind: "call", target: tool, principal: callerMeta?.principal, outcome: "denied", error: (e as Error).message, files: { phase: "upload", action: "refused" } });
      throw e;
    };
    if (opts.uploads && UploadRounds.owns(sent)) round = await (upCall ? rounds.take(sent, upCall) : Promise.reject(invalidRequestState())).catch(audited);
    const relayUploads: UploadRelay = upCall
      ? { ...(round?.requestState !== undefined ? { requestState: round.requestState } : {}), ...(round?.uploaded ? { uploaded: true } : {}), ...(round?.hosts ? { hosts: round.hosts } : {}) }
      : { refuse: relaysUploads(s) ? `${req.params.name} needs a file upload, and this caller did not declare the files extension with "upload" (protocol ${FIRST_FILES_REVISION})` : `${req.params.name} asked for a file upload, which this gateway does not relay` };
    const relayLegacy = relays(s);
    const m = relayLegacy ? undefined : await mrtr(s, req, ctx, "tool", tool, declared, round);
    const meta = m ? m.meta : upstreamMeta(callerMeta, client.connection(s), declared);
    // What the policy / rate limit / audit may read about this request: from the BODY, never a header.
    const route = routing("tools/call", req.params, client.listTools(s).find((t) => t.name === tool)?.inputSchema);
    let relayedRes: { done: unknown } | undefined;
    if (relayLegacy) {
      const out = await relayed(s, "tool", tool, args, req, ctx, () => viaUpstream(s, () => client.callTool(`${s}.${tool}`, args, { context: { ...(meta ? { meta } : {}), routing: route } })));
      if ("round" in out) return out.round as never;
      relayedRes = out;
    }
    // A missing `upload` is the consumer's own: the upstream's error names the right capability.
    const theirs = (required: unknown): boolean => relaysUploads(s) && Object.hasOwn((required as { extensions?: object } | undefined)?.extensions ?? {}, FILES_EXT);
    let res: unknown;
    try {
      res = relayedRes
        ? relayedRes.done
        : m
        ? await viaUpstream(s, () => client.callTool(`${s}.${tool}`, args, { context: { meta: m.meta, routing: route }, interaction: m.interaction, relayUploads }), interactionModeFor(opts.interactions, s) === "forward" || theirs)
        : await viaUpstream(s, () => client.callTool(`${s}.${tool}`, args, { context: { ...(meta ? { meta } : {}), routing: route }, relayUploads }), theirs);
    } catch (e) {
      // The draft wants these two as a tool result the model sees. A -32602 is passed on: the consumer knows what it means.
      const why = (e as { data?: { files?: unknown } } | null)?.data?.files;
      if (!upCall || !(why === "second-upload-request" || (why === "outcome-unknown" && (e as { code?: unknown }).code !== INVALID_PARAMS))) throw e;
      return { content: [{ type: "text", text: (e as Error).message }], isError: true } as never;
    }
    if (upCall && isUploadRequest(res)) {
      const { uploads } = res._meta[FILES_EXT] as { uploads: Array<{ url: string }> };
      const hosts = [...new Set(uploads.map((t) => new URL(t.url).hostname))];
      const token = await rounds.open(upCall, { requestState: res.requestState as string, uploaded: true, hosts }).catch(audited);
      return { resultType: "input_required", requestState: token, _meta: { [FILES_EXT]: { uploads } } } as never;
    }
    // Every other round of a call that may upload gets a token too: it is the caller's alone, and remembers an earlier upload.
    const settle = async (r: unknown): Promise<unknown> => {
      const out = m ? m.settle(r) : r;
      if (!upCall || !isInputRequiredResult(out) || (out.requestState === undefined && !round?.uploaded)) return out;
      return { ...out, requestState: await rounds.open(upCall, { ...(out.requestState !== undefined ? { requestState: out.requestState } : {}), uploaded: round?.uploaded === true }).catch(audited) };
    };
    // An upstream task handle: namespaced and handed on to a consumer that declared the tasks
    // extension; resolved here (old behaviour: the final result) for one that did not.
    const task = await finishToolCall({ client, ids, ext: opts.extensions, ownAnswers, refuseRound }, res, {
      server: s, tool, meta: callerMeta, partition, declared, consumerTasks: Object.hasOwn(declared, TASKS_EXT),
      context: { ...(partition !== undefined ? { partition } : {}), ...(meta ? { meta } : {}), routing: route },
    });
    if (task !== undefined) {
      if (!isInputRequiredResult(task)) return withoutLocalDownloads(task) as never;
      judgeTaskResult(s, tool, task, callerMeta);
      if (m) return (await settle(task)) as never;
      // `forward` to a 2025-era upstream: its rounds are relayed while the call is open, and this call is over,
      // so there is nothing a consumer's answer could be handed to.
      throw new MCPError("protocol", `${req.params.name} finished a task with a request for input, which cannot be answered through this gateway`, s);
    }
    return withoutLocalDownloads(await settle(res)) as never;
  });

  // ── resources (URIs are global; route reads back through the client's resolver) ──
  server.setRequestHandler("resources/list", (req, ctx) => {
    const ss = sortedServers();
    const ui = Object.hasOwn(declaredExtensions(opts.extensions, server, ctx as never, req.params?._meta as Record<string, unknown> | undefined), UI_EXT);
    const all = ss.flatMap((s) => byKey(client.listResources(s), (r) => r.uri).filter((r) => keep(s, "resource", r.uri) && (ui || !r.uri.startsWith("ui://"))).map((r) => withMeta(ui ? r : stripUiMeta(r), s, "resource", r.uri)));
    return { resources: all, ...listHint(ss, "resources", hasUi(client.connections().flatMap((c) => [...c.resources.values()]))) };
  });
  server.setRequestHandler("resources/templates/list", () => {
    const ss = sortedServers();
    return {
      resourceTemplates: ss.flatMap((s) => byKey(client.listResourceTemplates(s), (t) => t.uriTemplate)),
      ...aggregateHint(ss, (s) => ({ kind: "templateList", server: s })),
    };
  });
  server.setRequestHandler("resources/read", async (rawReq, ctx) => {
    const req = withEnvelope(rawReq, ctx);
    const callerMeta = req.params._meta as Record<string, unknown> | undefined;
    const declared = declaredExtensions(opts.extensions, server, ctx as never, callerMeta);
    // Skill files: the upstream's verified bytes, untouched, from the upstream the (namespaced) URI names.
    if (req.params.uri.startsWith("skill://") && Object.hasOwn(declared, SKILLS_EXT)) {
      const file = await readSkillFileFor(client, namespace, req.params.uri, { context: skillCallContext(callerMeta, partitionOf(callerMeta)), refuseInput: (s) => !ownAnswers(s) }, opts.skillFilter);
      if (file) return file as never;
    }
    const s = findResourceServer(req.params.uri);
    const partition = partitionOf(callerMeta);
    const route = routing("resources/read", req.params);
    // `interactions: "forward"`: an upstream `input_required` round on a read is handed to the consumer
    // like one on a tool call (a modern upstream's in-band round, or a 2025-era upstream's relayed request).
    // A read that may involve an answer is never served from or written to the cache.
    if (s && relays(s)) {
      const ctxFor = (extra?: Record<string, unknown>) => ({ ...(partition !== undefined ? { partition } : {}), ...(extra ? { meta: extra } : {}), routing: route });
      const relMeta = upstreamMeta(callerMeta, client.connection(s), declared);
      const out = await relayed(s, "resource", req.params.uri, {}, req, ctx, () => viaUpstream(s, () => client.readResource(req.params.uri, { context: ctxFor(relMeta), interaction: {} })));
      return ("round" in out ? out.round : out.done) as never;
    }
    const m = s ? await mrtr(s, req, ctx, "resource", req.params.uri, declared) : undefined;
    // The consumer's declaration (MCP Apps mime types, ...) reaches the upstream that serves the read.
    const meta = m ? m.meta : s ? upstreamMeta(callerMeta, client.connection(s), declared) : undefined;
    if (m && s) {
      const res = await viaUpstream(s, () => client.readResource(req.params.uri, { context: { ...(partition !== undefined ? { partition } : {}), meta: m.meta, routing: route }, interaction: m.interaction }), true);
      // An interim round is not a read: no cache hints on it.
      if (isInputRequiredResult(res)) return m.settle(res) as never;
      return { ...(res as Record<string, unknown>) } as never;
    }
    const result = (await (s
      ? viaUpstream(s, () => client.readResource(req.params.uri, { context: { ...(partition !== undefined ? { partition } : {}), ...(meta ? { meta } : {}), routing: route } }))
      : client.readResource(req.params.uri))) as Record<string, unknown>;
    // The upstream's own hints, unchanged: no entry, or no scope from the upstream, leaves the SDK's
    // safe default (`private`, ttl 0). A `private` upstream scope is never rewritten to `public`.
    return { ...result, ...(s ? hint({ kind: "resource", server: s, uri: req.params.uri, ...(partition !== undefined ? { partition } : {}) }) : {}) } as never;
  });

  // ── prompts ──
  server.setRequestHandler("prompts/list", () => {
    const ss = sortedServers();
    return {
      prompts: ss.flatMap((s) => byKey(client.listPrompts(s), (p) => p.name).filter((p) => keep(s, "prompt", p.name)).map((p) => ({ ...withMeta(p, s, "prompt", p.name), name: qualify(s, p.name) }))),
      ...listHint(ss, "prompts"),
    };
  });
  server.setRequestHandler("prompts/get", async (rawReq, ctx) => {
    const req = withEnvelope(rawReq, ctx);
    const [s, name] = split(req.params.name, servers(), namespace);
    const meta = req.params._meta as Record<string, unknown> | undefined;
    const relayLegacy = relays(s);
    const m = relayLegacy ? undefined : await mrtr(s, req, ctx, "prompt", name);
    const route = routing("prompts/get", req.params);
    if (relayLegacy) {
      const args = (req.params.arguments as Record<string, unknown>) ?? {};
      const out = await relayed(s, "prompt", name, args, req, ctx, () => viaUpstream(s, () => client.getPrompt(name, args, s, { context: { ...(meta ? { meta } : {}), routing: route } })));
      return ("round" in out ? out.round : out.done) as never;
    }
    if (m) {
      const res = await viaUpstream(s, () =>
        client.getPrompt(name, (req.params.arguments as Record<string, unknown>) ?? {}, s, { context: { meta: m.meta, routing: route }, interaction: m.interaction }),
        interactionModeFor(opts.interactions, s) === "forward",
      );
      return m.settle(res) as never;
    }
    return (await viaUpstream(s, () =>
      client.getPrompt(name, (req.params.arguments as Record<string, unknown>) ?? {}, s, { context: { ...(meta ? { meta } : {}), routing: route } }),
    )) as never;
  });

  return server;
}

/** A small non-cryptographic hash (cyrb53): enough to tell "the visible catalog changed" from "it did not". */
function hash53(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

/**
 * Change notifications that carry only what a consumer could already see. An upstream's `list_changed`
 * is forwarded to every consumer (and every `subscriptions/listen` stream), so without this a tool the
 * gate hides (`filter`, a policy deny) being added upstream would still tell every consumer "the tool list
 * changed": a signal about items they may not see. The returned function says whether the gateway-facing
 * catalog of `kind` (after `filter` / `annotate`) differs from the one last announced; it records what it
 * announced, so call it once per upstream event.
 */
function visibleChangeGate(client: MCPClient, opts: GatewayOptions): (kind: "tools" | "resources" | "prompts") => boolean {
  const digest = (kind: "tools" | "resources" | "prompts"): string => {
    const rows: string[] = [];
    for (const c of client.connections()) {
      const s = c.name;
      const items: Array<[string, object]> =
        kind === "tools" ? client.listTools(s).map((t) => [t.name, t]) : kind === "resources" ? client.listResources(s).map((r) => [r.uri, r]) : client.listPrompts(s).map((p) => [p.name, p]);
      const k = kind === "tools" ? "tool" : kind === "resources" ? "resource" : "prompt";
      for (const [name, item] of items) {
        if (opts.filter && !opts.filter(s, k, name)) continue;
        if (opts.skillFilter && kind === "resources" && name.startsWith("skill://") && !opts.skillFilter(s, name)) continue;
        rows.push(JSON.stringify([s, name, item, opts.annotate?.(s, k, name) ?? null]));
      }
    }
    return hash53(rows.sort().join("\n"));
  };
  const last = new Map<string, string>();
  const read = (kind: "tools" | "resources" | "prompts") => {
    try {
      return digest(kind);
    } catch {
      return undefined; // cannot tell: announce
    }
  };
  for (const kind of ["tools", "resources", "prompts"] as const) {
    const d = read(kind);
    if (d !== undefined) last.set(kind, d);
  }
  return (kind) => {
    const d = read(kind);
    if (d === undefined) return true;
    const changed = last.get(kind) !== d;
    last.set(kind, d);
    return changed;
  };
}

/**
 * A long-lived, 2025-era gateway: one Server instance served over a transport you connect
 * yourself (`gate.server.connect(transport)`). For modern (2026-07-28) HTTP serving, use
 * `createGatewayHandler` instead — a hand-constructed Server + transport only speaks the
 * legacy wire shape.
 */
export function createGateway(client: MCPClient, opts: GatewayOptions = {}): Server {
  const server = buildGatewayServer(client, opts);

  // ── live list_changed propagation ──
  // Swallow "not connected": `server` is only wired to a transport if the caller chooses to
  // serve it — library-mode callers use `client` directly and never connect `server` at all
  // (see mcp-gate's README). A capability change on the client (a new/removed upstream, or
  // an upstream's own list_changed) must not throw/reject just because nobody's listening.
  const notifyIfConnected = (send: () => Promise<void>) =>
    send().catch((e) => {
      if (!(e instanceof SdkError) || e.code !== SdkErrorCode.NotConnected) throw e;
    });
  const changed = visibleChangeGate(client, opts);
  client.subscribeCapabilities((_s, kind) => {
    if (!changed(kind)) return;
    if (kind === "tools") void notifyIfConnected(() => server.sendToolListChanged());
    else if (kind === "resources") void notifyIfConnected(() => server.sendResourceListChanged());
    else void notifyIfConnected(() => server.sendPromptListChanged());
  });

  return server;
}

/**
 * A modern (2026-07-28) HTTP gateway handler: `handler.fetch(request)` serves both eras
 * (dual-era, per `createMcpHandler`'s own default `legacy: 'stateless'`). Unlike
 * `createGateway`, there is no single long-lived `Server` — `createMcpHandler` builds a
 * fresh one per exchange via the factory, so list_changed fan-out to modern
 * `subscriptions/listen` consumers goes through the handler's own `notify` facade
 * instead (a per-exchange Server is discarded before any listen stream could see
 * `sendXListChanged()` on it). Call `handler.close()` to unsubscribe from the client and
 * tear down the modern leg — a leaked subscription is the same class of bug the
 * NotConnected fix above addresses for `createGateway`, just for a different lifecycle.
 */
export function createGatewayHandler(client: MCPClient, opts: GatewayHandlerOptions = {}): McpHttpHandler {
  // One id-signing key for the handler's lifetime (a Server is built per exchange).
  const ids = new TaskIds(opts.extensions?.tasksSecret);
  // The same for upload rounds: the repeated call is another exchange.
  const rounds = new UploadRounds(typeof opts.uploads === "object" ? opts.uploads : {});
  const handler = createMcpHandler(() => buildGatewayServer(client, opts, ids, rounds), {
    legacy: opts.legacy,
    onerror: opts.onerror,
    responseMode: opts.responseMode,
    keepAliveMs: opts.keepAliveMs,
    maxSubscriptions: opts.maxSubscriptions,
    bus: opts.bus,
  });
  const changed = visibleChangeGate(client, opts);
  const unsubscribe = client.subscribeCapabilities((_s, kind) => {
    if (!changed(kind)) return;
    if (kind === "tools") handler.notify.toolsChanged();
    else if (kind === "resources") handler.notify.resourcesChanged();
    else handler.notify.promptsChanged();
  });
  // SEP-2243: a request whose Mcp-Method / Mcp-Name / Mcp-Param-* headers disagree with its body is
  // answered 400 + HeaderMismatch (-32020) before anything is dispatched.
  const namespace = opts.namespace ?? true;
  const toolSchema = (name: string): unknown => {
    const [server, tool] = split(name, client.connections().map((c) => c.name), namespace);
    return server ? client.listTools(server).find((t) => t.name === tool)?.inputSchema : undefined;
  };
  // `subscriptions/listen` never reaches the request handlers (the SDK serves it), so inbound auth is enforced here.
  const guarded = withListenAuth(withRoutingGuard(handler.fetch.bind(handler) as McpHttpHandler["fetch"], { toolSchema }), opts.inboundAuth);
  return { ...handler, fetch: guarded, close: async () => { unsubscribe(); await handler.close(); } };
}

/** Resolve a (possibly namespaced) name back to [server, bareName]. */
function split(name: string, servers: string[], namespace: boolean): [string, string] {
  if (namespace && name.includes(SEP)) {
    const i = name.indexOf(SEP);
    const s = name.slice(0, i);
    if (servers.includes(s)) return [s, name.slice(i + 1)];
  }
  // not namespaced (or single server): find the unique owner
  return [servers[0] ?? "", name];
}
