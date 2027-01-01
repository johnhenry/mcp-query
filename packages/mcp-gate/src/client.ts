// Browser-safe gate "library mode" (#65): the governed MCPClient (interceptor stack
// authorize -> approve -> circuit-break -> rate-limit -> redact) with no gateway server and no
// Node-only transport. Everything imported here (mcp-query, mcp-query/server's interceptors, the
// pure policy/redaction modules) loads in a browser bundle. ./index.ts builds the full Node
// `createGate` on the same `buildGateClient`, adding the gateway Server and stdio upstreams.

import { MCPClient, type InteractionBroker, type Operation, type RequestInterceptor, type CallAuditEntry, type ConnectionConfig } from "@johnhenry/mcp-query";
import { authorize, listFilter, rateLimit, circuitBreaker, extensionAllowed, interactionModeFor, InteractionRelay, UI_EXT, type AuthzRequest, type RateLimit, type CircuitBreaker } from "@johnhenry/mcp-query/server";
import { redactor } from "./redact.js";
import { compilePolicy, policyListAnnotator, policyListFilter, type GateConfig, type GateUpstream } from "./config.js";
import { createApproval } from "./approval.js";
import { eventApprovals, eventNameGuard, eventRateLimit, exceptEventNotices, policyEventFilter } from "./events.js";
import { forwardsAnything, urlElicitationPolicy } from "./interaction.js";
import { filesGuard, filesProtocolProblem } from "./files.js";
import { resolveHttpUpstream } from "./upstream-http.js";
import { validateGateConfig, validateGateUpstream } from "./validate.js";
import { resolveCodeMode } from "./code-mode/config.js";

/**
 * Per-(server, tenant) keying for rateLimit()/circuitBreaker() — mcp-query's own defaults key
 * by `op.peer` alone (server-only). With no partition ever set (before partitionFrom
 * populates one), every key collapses to `${server}::`, identical across all tenants —
 * so an unconfigured gate behaves exactly like the un-tenant-aware default.
 */
export const tenantKey = (op: Operation) => `${op.peer}::${op.context?.partition ?? ""}`;

export interface GateClientParts {
  client: MCPClient;
  /** The elicitation relay installed on the client (present when any upstream forwards interactions). */
  relay?: InteractionRelay;
  approvals?: InteractionBroker;
  /** Warn if the files policy expects targets from an upstream whose protocol has none. Call once it is connected. */
  warnFiles(name: string, upstream: GateUpstream): void;
  /** Drop per-server rateLimit/circuitBreaker state (used when an upstream is removed). */
  dropServer(name: string): void;
  /** The approval hook for "approve" verdicts (undefined without `config.approval`). */
  onApprove?: (req: AuthzRequest) => Promise<void>;
  /** The crash-safe audit sink the client uses (for entries that never reach the client, e.g. a refused answer). */
  audit: (entry: CallAuditEntry) => void;
}

/** Assemble and connect the governed client. `resolve` turns each upstream into a ConnectionConfig. */
export async function buildGateClient(config: GateConfig, resolve: (u: GateUpstream) => ConnectionConfig, opts: { skillsOnly?: { peer: string; live: boolean } } = {}): Promise<GateClientParts> {
  validateGateConfig(config); // fail loudly on typo'd keys / malformed upstreams before anything connects

  const partitionFrom = config.partitionFrom ?? ((meta: Record<string, unknown> | undefined) => meta?.partition as string | undefined);
  const populatePartition: RequestInterceptor = (op, next) => {
    if (op.context?.partition === undefined) {
      const p = partitionFrom(op.context?.meta as Record<string, unknown> | undefined);
      if (p !== undefined) op.context = { ...op.context, partition: p };
    }
    return next(op);
  };

  // Order is the onion (outermost first): resolve tenant, deny early, protect, then redact the result.
  const interceptors: RequestInterceptor[] = [populatePartition, eventNameGuard];
  // `skillsOnly`: an upstream that exists to publish skills (the gate's own). Its skill files are also resources, and the
  // skills extension registers a resource template; a consumer that never asked for skills must not see either, so keep
  // both out of the catalog views. Skills themselves are listed and read through skills/list, not these catalogs.
  // `live` goes false when the built-in is removed at runtime, so an operator upstream later added under the same name is not hidden.
  if (opts.skillsOnly) {
    const only = opts.skillsOnly;
    interceptors.push(async (op, next) => {
      const result = await next(op);
      return only.live && op.kind === "list" && op.peer === only.peer && (op.target === "resources" || op.target === "resourceTemplates") && Array.isArray(result) ? [] : result;
    });
  }
  // Approval is resolved inside authorize()'s own slot (an "approve" verdict calls onApprove),
  // i.e. after allow/deny and before circuit-break/rate-limit/redact: a denied call never
  // reaches a human, and a human wait doesn't hold a rate-limit slot or feed the breaker.
  const approval = config.approval ? createApproval(config.approval) : undefined;
  // (An event subscription is asked about once, not at every poll: eventApprovals.)
  const eventAsk = approval ? eventApprovals(approval.onApprove) : undefined;
  if (config.policy) interceptors.push(authorize(compilePolicy(config.policy), { onApprove: eventAsk?.onApprove }));
  // Catalog views (listTools/listResources/listPrompts) follow the same declarative policy as the gateway's
  // own tools/list: name-denied items are hidden, approve-gated ones annotated (approval.discovery).
  if (config.policy) {
    const keep = policyListFilter(config.policy, config.approval?.discovery);
    const annotate = policyListAnnotator(config.policy, config.approval?.discovery);
    if (keep || annotate) interceptors.push(listFilter({ keep, annotate }));
    const eventTypes = policyEventFilter(config.policy, config.approval?.discovery);
    if (eventTypes) interceptors.push(eventTypes);
  }
  // A forwarded URL-mode elicitation sends a person to an upstream-chosen URL: judge the host
  // here (outside redact, so the URL checked is the URL shown) and fail closed.
  // (Always on: a task waiting for input carries its requests the same way, whatever `interactions` says.)
  interceptors.push(urlElicitationPolicy(config.urlElicitation));
  // EXPERIMENTAL files extension: deny upload rounds not on the host allowlist, police download URLs and file
  // arguments (the latter two only when `experimental.files` is set). Outside redact so the hosts judged are the hosts used.
  const mcpHostOf = (server: string): string | undefined => {
    const at = client.connection(server)?.filesEndpoint?.mcpAddress;
    return at !== undefined && URL.canParse(String(at)) ? new URL(at).hostname : undefined;
  };
  interceptors.push(filesGuard(config.experimental?.files, mcpHostOf));
  // Outside the breaker and the concurrency cap: waiting for a turn holds no slot, and a refusal is not an upstream failure.
  const events = config.rateLimit?.eventsPerMinute ? eventRateLimit(config.rateLimit.eventsPerMinute) : undefined;
  if (events) interceptors.push(events.interceptor);
  const cb: CircuitBreaker | undefined = config.circuitBreaker ? circuitBreaker({ ...config.circuitBreaker, keyFn: tenantKey }) : undefined;
  if (cb) interceptors.push(exceptEventNotices(cb.interceptor));
  const rl: RateLimit | undefined = config.rateLimit ? rateLimit({ concurrency: config.rateLimit.concurrency, keyFn: config.rateLimit.keyFn ?? tenantKey }) : undefined;
  if (rl) interceptors.push(exceptEventNotices(rl.interceptor));
  const dlp = config.redact?.length ? redactor(config.redact) : undefined;
  if (dlp) interceptors.push(dlp.interceptor);

  const rawAudit: (entry: CallAuditEntry) => unknown =
    config.audit ?? ((e) => console.error(`[gate] ${e.principal ?? "-"} ${e.kind} ${e.server}.${e.target} -> ${e.outcome}`));
  // mcp-query calls onCall fire-and-forget (not awaited — see the "audit" TSDoc on GateConfig for
  // the full contract); this wrapper only adds crash-safety, catching a sync throw or an
  // async rejection so a broken audit sink can't take down the process or produce an
  // unhandled rejection. It cannot make the operation wait on audit completion.
  const onCall = (entry: CallAuditEntry) => {
    try {
      const r = rawAudit(entry);
      if (r && typeof (r as PromiseLike<unknown>).then === "function") {
        Promise.resolve(r).catch((e) => console.error("[gate] audit callback rejected:", e));
      }
    } catch (e) {
      console.error("[gate] audit callback threw:", e);
    }
  };

  // `interactions: "forward"` for a 2025-era upstream relays its server-initiated elicitation to the consumer;
  // the relay is the client's broker. Upstreams that do not forward keep the client's ordinary handlers.
  const relay = forwardsAnything(config.interactions)
    ? new InteractionRelay({ forwards: (s) => interactionModeFor(config.interactions, s) === "forward", timeoutMs: config.interactionTimeoutMs })
    : undefined;
  const client: MCPClient = new MCPClient({
    ...(relay ? { interactions: relay } : {}),
    // Declarative `{command}`/`{url}` specs get their transport factory built here.
    servers: Object.fromEntries(Object.entries(config.upstreams).map(([name, up]) => [name, resolve(up)])),
    interceptors,
    // The client caches and polls past the chain: redact there too, before anything is kept.
    ...(dlp ? { answerFilter: dlp.filter } : {}),
    onCall,
    ...(config.eventsSdk ? { eventsSdk: config.eventsSdk } : {}),
    clientInfo: config.clientInfo ?? { name: "mcp-gate", version: "0.4.0", title: "MCP Gate" },
    // MCP Apps: declare the UI extension to upstreams so they send their `_meta.ui` / `ui://` resources; the gateway
    // hands them on only to consumers that declared it themselves. (Opt out with `extensions: { deny: [UI extension id] }`.)
    // EXPERIMENTAL: the gate's own client declares the files extension only if the policy asks for it (default: not at all).
    ...(config.experimental?.files && (config.experimental.files.upload || config.experimental.files.download)
      ? { experimental: { files: { upload: config.experimental.files.upload === true, download: config.experimental.files.download === true, digest: true } } }
      : {}),
    ...(extensionAllowed(config.extensions, UI_EXT) ? { extensions: { [UI_EXT]: { mimeTypes: ["text/html;profile=mcp-app"] } } } : {}),
  });
  await client.connect();
  const warnFiles = (name: string, upstream: GateUpstream) => {
    const conn = client.connection(name);
    const live = conn?.state === "ready" || conn?.state === "degraded";
    const problem = filesProtocolProblem(config.experimental?.files, upstream as ConnectionConfig, live ? conn.era : undefined);
    if (problem) console.warn(`[gate] experimental.files: no file targets from upstream "${name}": ${problem}`);
  };
  for (const [name, up] of Object.entries(config.upstreams)) if (name !== opts.skillsOnly?.peer) warnFiles(name, up);
  return {
    client,
    warnFiles,
    relay,
    approvals: approval?.broker,
    onApprove: approval?.onApprove,
    audit: onCall,
    dropServer: (name) => {
      rl?.dropServer(name);
      cb?.dropServer(name);
      events?.dropServer(name);
      eventAsk?.dropServer(name);
    },
  };
}

export interface GateClient {
  /** The governed mcp-query client fronting the upstreams. */
  client: MCPClient;
  /** Pending approvals ("approve" verdicts); undefined unless `config.approval` is set. */
  approvals?: InteractionBroker;
  addUpstream(name: string, upstream: GateUpstream): Promise<void>;
  removeUpstream(name: string): Promise<void>;
  updateUpstream(name: string, upstream: GateUpstream): Promise<void>;
  close(): Promise<void>;
}

/**
 * Browser-safe library mode: build and connect a governed client, with no gateway server
 * and no Node-only imports. Upstreams must be a `ConnectionConfig` (any transport factory,
 * e.g. a WebSocket bridge) or an `{ url }` Streamable HTTP spec; a stdio `{ command }` spec
 * throws. In Node, `createGate` from the main entry also gives you `gate.server`.
 */
export async function createGateClient(config: GateConfig): Promise<GateClient> {
  validateGateConfig(config); // first, so a config that is not an object (or has a bad codeMode) gets the validation error, not a TypeError
  if (resolveCodeMode(config.codeMode)) throw new Error("invalid gate config: codeMode serves two gateway tools and needs createGate (Node); createGateClient has no gateway server");
  const parts = await buildGateClient(config, resolveHttpUpstream);
  const { client } = parts;
  const addUpstream = async (name: string, upstream: GateUpstream) => {
    validateGateUpstream(name, upstream);
    await client.addServer(name, resolveHttpUpstream(upstream));
    parts.warnFiles(name, upstream);
  };
  const removeUpstream = async (name: string) => {
    await client.removeServer(name);
    parts.dropServer(name);
  };
  return {
    client,
    approvals: parts.approvals,
    addUpstream,
    removeUpstream,
    updateUpstream: async (name, upstream) => {
      await removeUpstream(name);
      await addUpstream(name, upstream);
    },
    close: () => client.close(),
  };
}
