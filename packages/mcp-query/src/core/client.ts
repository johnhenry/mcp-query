// MCPClient — the public, framework-agnostic entry point. Owns the cache, the set
// of server connections (multiplexing), the router, and the host handlers. Exposes
// the imperative read/call/list API that the React hooks sit on top of.

import {
  ProtocolError,
  ResourceNotFoundError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  LOG_LEVEL_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
  type InputRequiredOptions,
  type VersionNegotiationOptions,
} from "@modelcontextprotocol/client";

import { MCPCache, type CachePatch } from "./cache.js";
import type { CacheStore } from "./cacheStore.js";
import { cacheScope, cacheTtl, ServerConnection, type ConnectionConfig } from "./connection.js";
import { rootsResult } from "./handlers.js";
import { InteractionBroker } from "./interactions.js";
import type { TrafficEvent } from "./instrument.js";
import { runInterceptors, type CatalogName, type AnswerFilter, type Operation, type RequestInterceptor } from "./interceptors.js";
import { Router } from "./router.js";
import { argsHash, serializeKey, type CacheKey } from "./keys.js";
import { capsTag, resourceTag, serverTag, type Tag } from "./tags.js";
import {
  SkillsController,
  type ListSkillsOpts,
  type Skill,
  type SkillApprovalConfig,
  type SkillDirectory,
  type SkillFile,
  type SkillOpts,
  type SkillsSdkLoader,
} from "./skills.js";
import type { DevtoolsSink } from "../devtools/protocol.js";
import { describeInteraction, isInputRequiredResult, mrtrParams, type AuditInteraction, type ToolInteraction } from "./interaction.js";
import {
  auditFilesFor,
  capStaleByDownloads,
  downloadsOf,
  clientFilesSettings,
  FILES_EXT,
  FileTargetError,
  resolveFilesOptions,
  uploadTargetsOf,
  type AuditFiles,
  type CheckedTarget,
  type DownloadTarget,
  type ExperimentalFilesOptions,
  type UploadRequestShape,
  type UploadTarget,
} from "./filesExt.js";
import { uploadRequestOf, withoutUploadRequest } from "./uploadRequests.js";
import {
  downloadFile,
  FilesUsageError,
  FileTransferError,
  prepareFileArgs,
  serverFilesCaps,
  uploadFile,
  vetTarget,
  wireArgs,
  type PreparedFile,
  type PreparedFiles,
} from "./filesTransfer.js";
import {
  CallToolOrTaskResultSchema,
  CancelTaskResultSchema,
  GetTaskResultSchema,
  isTaskShaped,
  TASKS_EXT,
  TERMINAL_STATUSES,
  UpdateTaskResultSchema,
  type DetailedTask,
  type Task,
} from "./tasksExt.js";
import { sdkSupportsModernTasks } from "./tasksProbe.js";
import { paramHeadersFor, type RoutingInfo } from "./routingHeaders.js";
import type { EventsSdkLoader } from "./eventsSdk.js";
import { EventsController, type EventSubscription, type EventsOpts, type ListEventsOpts, type ServerEventType } from "./events.js";
import {
  MCPError,
  type ClientInfo,
  type ElicitationRequest,
  type HostHandlers,
  type LoggingLevel,
  type Prompt,
  type Resource,
  type ResourceTemplate,
  type ServerState,
  type Tool,
} from "./types.js";

export interface MCPClientConfig {
  servers: Record<string, ConnectionConfig>;
  handlers?: HostHandlers;
  /** Human-in-the-loop broker; routes sampling + elicitation through one approval queue. */
  interactions?: InteractionBroker;
  /** scheme -> server for resource routing, e.g. { file: "fs", github: "github" }. */
  schemeMap?: Record<string, string>;
  cache?: MCPCache;
  /** Optional async L2 store (cross-instance cache sharing + distributed invalidation). */
  cacheStore?: CacheStore;
  devtools?: DevtoolsSink;
  /** Request interceptors (auth, tracing, rate-limit, …) wrapping every read/call/query. */
  interceptors?: RequestInterceptor[];
  /** @internal For @johnhenry/mcp-gate, which redacts here; may change in any release. See {@link AnswerFilter}. */
  answerFilter?: AnswerFilter;
  /** Retry count for *reads* (resource reads + tool queries are safe to retry). Default 0. */
  retry?: number;
  /** Identity advertised to every server. Defaults to mcp-query's own. */
  clientInfo?: ClientInfo;
  /**
   * Extra MCP extensions to advertise in `capabilities.extensions`, keyed by extension id
   * (e.g. `{ "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } }`
   * for an MCP Apps host). mcp-query's own tasks extension is always advertised and wins on
   * a key collision. Opt-in: nothing extra is advertised by default.
   */
  extensions?: Record<string, object>;
  /**
   * Client-wide protocol-revision preference list, overridable per connection.
   * Absent → v1 only (the classic 2025-era handshake, no probe — the default).
   * `["2026-07-28", "2025-11-25"]` opts into the modern revision with lossless
   * v1 fallback; a modern-only list pins (no fallback). See
   * `ConnectionConfig.versions`.
   */
  versions?: readonly string[];
  /**
   * Low-level client-wide negotiation escape hatch (the SDK's option shape);
   * takes precedence over `versions` when both are set.
   */
  versionNegotiation?: VersionNegotiationOptions;
  /** Client-wide multi-round-trip auto-fulfilment knobs (maxRounds etc.). */
  inputRequired?: InputRequiredOptions;
  /**
   * Modern-era log delivery: servers only emit `notifications/message` for
   * requests carrying the `io.modelcontextprotocol/logLevel` `_meta` key. Set
   * this to attach it to every request (per-call `CallContext.logLevel` wins).
   * Legacy-era log delivery still uses `setLogLevel`.
   *
   * @deprecated The Logging feature is deprecated as of MCP 2026-07-28 (SEP-2577; stays for at
   * least twelve months, SEP-2596). Log to stderr (stdio) or use OpenTelemetry instead.
   */
  defaultLogLevel?: LoggingLevel;
  /**
   * EXPERIMENTAL, MAY CHANGE. Opt-in switches for extensions that are still drafts upstream. Nothing here is
   * on by default, and leaving it out changes nothing.
   *
   * `files`: the file uploads/downloads extension (`io.modelcontextprotocol/files`, a draft with an open SEP and no SDK support).
   * `true` = defaults (declares `download`, inline transfer only). See `ExperimentalFilesOptions` and
   * docs/files-extension.md.
   */
  experimental?: { files?: boolean | ExperimentalFilesOptions };
  /** Fallback poll cadence (ms) for task handles when the server sends no pollIntervalMs. Default 150. */
  taskPollMs?: number;
  /** Client-wide default request timeouts, overridden per-call by `requestOptions`. */
  defaultRequestOptions?: RequestTimeoutOpts;
  /**
   * Durable audit sink — called for every read/call/query with its outcome + timing.
   *
   * - Fires *after* the operation settles — an observability hook, not a veto/blocking
   *   point. It cannot delay, retry, or reject the call; use an `authorize`-style
   *   interceptor for that.
   * - `entry.at` is `Date.now()` at op start; `entry.ms` is wall-clock duration to settle
   *   (`Date.now() - at`), not monotonic — sensitive to system clock adjustments mid-call.
   * - `entry.outcome` is `"ok" | "denied" | "error"`. `"denied"` means specifically an
   *   `AuthorizationError` (mcp-query/server, code -32003); any other thrown error
   *   (a rate-limit rejection, an open circuit breaker, an upstream failure) is `"error"`.
   * - **Not awaited before the call settles.** `run()` invokes this after the operation
   *   has already resolved/rejected — whatever `onCall` does cannot affect that outcome.
   *   You may return `void` or a `Promise<void>`; if you return a Promise, mcp-query awaits
   *   it internally purely to catch a rejection (logged via `console.error`, never
   *   rethrown or left unhandled) — this still cannot delay or affect the call itself.
   *   A synchronous throw is caught the same way.
   */
  onCall?: (entry: CallAuditEntry) => void | Promise<void>;
  /**
   * How to load the SDK's skills module (`@modelcontextprotocol/client/ext/skills`, SDK >= 2.4.0).
   * The default is a runtime `import()` that fails with a clear `MCPError` on older SDKs. Bundled
   * apps should pass `() => import("@modelcontextprotocol/client/ext/skills")` so the bundler
   * resolves it.
   */
  skillsSdk?: SkillsSdkLoader;
  /**
   * Opt-in (default OFF): push delivery for events (`client.events(..., { mode: "stream" })`), on the
   * SDK's own Events runtime, and webhook delivery (`mode: "webhook"`). Pass `() => import("@modelcontextprotocol/client/ext/events")` (SDK >= 2.6.0).
   * Every connection then declares the `io.modelcontextprotocol/events` extension in its client
   * capabilities. Without it nothing changes on the wire and `mode: "stream"` rejects; polling never
   * uses it. If the loader fails, connections still come up and only `mode: "stream"` reports why.
   */
  eventsSdk?: EventsSdkLoader;
  /**
   * Opt-in (default OFF): route "load this skill" through `interactions`. The first
   * `readSkillFile` of a skill asks the broker (`gate("confirm", ...)`, payload
   * `{ action: "skill-load", ... }`); the approval is bound to the manifest's digest set, so a
   * changed manifest asks again. Denied => `MCPError`, nothing read or cached. Requires
   * `interactions`; `true` = default options.
   */
  skillApproval?: boolean | SkillApprovalConfig;
}

/** One audited operation (every read/call/query) for a durable governance log. */
export interface CallAuditEntry {
  at: number;
  ms: number;
  server: string;
  kind: "read" | "call" | "query" | "list" | "prompt" | "skill" | "event" | "task" | "extension";
  target: string;
  /** `context.meta.principal`, if the caller set one. */
  principal?: unknown;
  /** Verified routing facts (method, name, `x-mcp-header` values) of the request, when a gateway recorded them; see {@link CallContext.routing}. */
  routing?: RoutingInfo;
  /** Set when the call was one step of a program a gateway ran on the caller's behalf (mcp-gate's code mode): see {@link CallContext.run}. */
  run?: CallRunInfo;
  outcome: "ok" | "denied" | "error";
  error?: string;
  /** Set when this call was one hop of a multi-round-trip (MRTR) exchange: it returned `input_required` ("request") or carried the consumer's answers ("response"). */
  interaction?: AuditInteraction;
  /** EXPERIMENTAL. Set on a `files/upload` / `files/download` step (`kind: "extension"`): file name, size, digest and host. Never content, never the URL. */
  files?: AuditFiles;
}

/** Per-request timeout knobs (mirrors the SDK's RequestOptions), exposed like Inspector. */
export interface RequestTimeoutOpts {
  timeout?: number;
  resetTimeoutOnProgress?: boolean;
  maxTotalTimeout?: number;
}

/**
 * Marks a call as one step of a larger run (a program a gateway executes for the caller, e.g. mcp-gate's
 * code mode) so audit and policy can tell it from a direct call. It is set by the host that starts the
 * run, never read from a caller's `_meta`, and never sent upstream.
 */
export interface CallRunInfo {
  /** What started the run (`"code-mode"`). */
  kind: string;
  /** One id per run, shared by every call it makes and by the entry for the run itself. */
  id: string;
  /** This call's position in the run, from 1. */
  seq: number;
}

/**
 * Per-call context for server-side / multi-tenant use: isolate cache entries by
 * `partition` (e.g. a tenant or session id) and pass `meta` (a principal/user id, …) to
 * the server via the request's `_meta`. See `client.scope(context)` for an ergonomic
 * per-request wrapper. NOTE: true per-user *auth* on a shared connection isn't an MCP
 * concept — for that, instantiate one MCPClient per principal; `context` gives cache
 * isolation + `_meta` propagation on a shared client.
 */
export interface CallContext {
  partition?: string;
  meta?: Record<string, unknown>;
  /**
   * The request's routing facts (SEP-2243): the JSON-RPC method, the `Mcp-Name` value and the values
   * of `x-mcp-header`-annotated arguments, so a policy, rate limit or audit sink can decide without
   * re-reading the body. Set by a gateway from the BODY of the request it served (never copied from a
   * header, and never read from a caller's `_meta`); it is not sent upstream.
   */
  routing?: RoutingInfo;
  /** Set when this call is one step of a run the host started on the caller's behalf; copied to the audit entry. Not sent upstream. */
  run?: CallRunInfo;
  /**
   * Modern-era per-request log delivery (2026-07-28): attaches the
   * `io.modelcontextprotocol/logLevel` `_meta` key so the server emits
   * `notifications/message` for this request at the given severity.
   *
   * @deprecated The Logging feature is deprecated as of MCP 2026-07-28 (SEP-2577; stays for at
   * least twelve months, SEP-2596). Log to stderr (stdio) or use OpenTelemetry instead.
   */
  logLevel?: LoggingLevel;
}

export interface ReadResourceOpts {
  server?: string;
  subscribe?: boolean;
  staleTime?: number;
  /** ms an unobserved entry lingers before eviction (per-entry gc). Default 5 min. */
  gcTime?: number;
  /** Extra tags this entry provides — a list, or a function of the result (entity layer). */
  providesTags?: Tag[] | ((result: unknown) => Tag[]);
  requestOptions?: RequestTimeoutOpts;
  context?: CallContext;
  /**
   * Manual MRTR (2026-07-28), as for {@link CallToolOpts.interaction}: hand an upstream `input_required`
   * result back and carry a retry's `inputResponses` / `requestState`. Used by the gateway's
   * `interactions: "forward"`. A read that carries this bypasses the cache and request de-duplication
   * (an answer-dependent result is not a function of the URI) and never writes either.
   */
  interaction?: ToolInteraction;
}

export interface QueryToolOpts {
  server?: string;
  /** ms an unobserved entry lingers before eviction (per-entry gc). Default 5 min. */
  gcTime?: number;
  /** Extra tags this cached result provides — list or function of result (entity layer). */
  providesTags?: Tag[] | ((result: unknown) => Tag[]);
  requestOptions?: RequestTimeoutOpts;
  context?: CallContext;
  /**
   * Cancel THIS caller's wait. The caller's promise rejects with an `AbortError`; the
   * underlying request (possibly de-duplicated with other callers' / observers') is
   * cancelled only once every caller waiting on it has aborted (reference-counted).
   * An already-aborted signal rejects immediately without starting a request.
   */
  signal?: AbortSignal;
}

/** Request options carrying the `Mcp-Param-*` headers (SEP-2243) for `arguments` under `inputSchema`; nothing when there are none. */
function routingOptions(inputSchema: unknown, args: unknown): { headers?: Record<string, string> } {
  if (inputSchema === undefined) return {};
  const headers = paramHeadersFor(inputSchema, args);
  return Object.keys(headers).length ? { headers } : {};
}

/** Options for {@link MCPClient.forward}. */
export interface ForwardOpts {
  /** What the interceptor chain treats the request as. Default `"extension"`. */
  kind?: "task" | "extension";
  /** `Operation.target` (default: the method). */
  target?: string;
  /** `Operation.args`: what policies may read (not sent). */
  args?: Record<string, unknown>;
  context?: CallContext;
  /** MRTR answers this request carries, for the audit entry (`describeInteraction`); not sent. */
  interaction?: ToolInteraction;
  /**
   * The `inputSchema` the request's `arguments` follow (a tool's, or an event type's for `events/*`).
   * When it has `x-mcp-header` annotations, the matching `Mcp-Param-{Name}` headers are sent (SEP-2243).
   */
  inputSchema?: unknown;
  /**
   * Hand an upstream `input_required` answer back instead of having this client's own handlers answer it.
   * A gateway sets it for an upstream whose `interactions` mode is not `"answer"`.
   */
  allowInputRequired?: boolean;
  signal?: AbortSignal;
}

/** Options for task-augmented tool calls (callToolTask). */
export interface TaskCallOpts {
  server?: string;
  /**
   * @deprecated Ignored — under the tasks extension (SEP-2663, 2026-07-28)
   * task creation is server-directed; there are no client task params.
   */
  task?: Record<string, unknown>;
  signal?: AbortSignal;
  requestOptions?: RequestTimeoutOpts;
  context?: CallContext;
}

/**
 * A live handle on a task-augmented tool call. Status snapshots are cache-backed —
 * `subscribe` fires on the handle's own `tasks/get` polling and, on legacy
 * connections, server `notifications/tasks` pushes (modern-era status is poll-only), and `useTask` observes the same entries.
 */
export interface TaskHandle<R = unknown> {
  taskId: string;
  server: string;
  /** Latest known status snapshot (undefined only before the first write lands). */
  task(): Task | undefined;
  /** Observe live status updates. Returns unsubscribe. */
  subscribe(fn: (task: Task) => void): () => void;
  /** Resolves with the tool result when the task completes; rejects on failure/cancel. */
  result(): Promise<R>;
  /** Ask the server to cancel this task (tasks/cancel). */
  cancel(): Promise<void>;
}

export interface CallToolOpts<A, R> {
  server?: string;
  invalidates?: Tag[] | ((args: A, result: R) => Tag[]);
  optimistic?: (args: A) => CachePatch[];
  signal?: AbortSignal;
  onProgress?: (p: { progress: number; total?: number }) => void;
  requestOptions?: RequestTimeoutOpts;
  context?: CallContext;
  /**
   * Manual MRTR (2026-07-28): hand an upstream `input_required` result back instead of
   * answering it with the host handlers, and carry a retry's `inputResponses` /
   * `requestState`. Used by the gateway's `interactions: "forward"`. Never cached.
   */
  interaction?: ToolInteraction;
  /** @internal EXPERIMENTAL files extension, for the gateway: never upload here. See {@link UploadRelay}. */
  relayUploads?: UploadRelay;
}

/**
 * What a gateway wants done with an upload request: `{ refuse }` fails the call with that message; otherwise the checked
 * request is handed back as the result.
 */
export type UploadRelay =
  | { refuse: string }
  | {
      refuse?: undefined;
      /** The upstream's `requestState`, on a repeated call. */
      requestState?: string;
      /** An upload request was already passed on in this logical call: another one fails it. */
      uploaded?: boolean;
      /** Hosts the consumer says it uploaded to (for the audit trail). */
      hosts?: string[];
    };

function abortError(signal: AbortSignal): Error {
  const e = new DOMException("The operation was aborted", "AbortError");
  (e as { cause?: unknown }).cause = signal.reason;
  return e;
}

/** The item type of each {@link CatalogName}. */
export interface CatalogItems {
  tools: Tool;
  resources: Resource;
  resourceTemplates: ResourceTemplate;
  prompts: Prompt;
}
type CatalogItemOf<C extends CatalogName> = CatalogItems[C];
const listMethod = (catalog: CatalogName): string =>
  catalog === "tools" ? "tools/list" : catalog === "resources" ? "resources/list" : catalog === "prompts" ? "prompts/list" : "resources/templates/list";

export class MCPClient {
  readonly cache: MCPCache;
  /** The human-in-the-loop broker, if one was configured (read by useInteractions). */
  readonly interactions?: InteractionBroker;
  private conns = new Map<string, ServerConnection>();
  private router: Router;
  private handlers: HostHandlers;
  /** Per-server handler views (broker-routed when a broker is configured). */
  private serverHandlers = new Map<string, HostHandlers>();
  private devtools?: DevtoolsSink;
  private stateListeners = new Set<() => void>();
  private capListeners = new Set<(server: string, kind: "tools" | "resources" | "prompts") => void>();
  private stateVersion = 0;
  private retryCount = 0;
  private clientInfo?: ClientInfo;
  private extensions?: Record<string, object>;
  private eventsSdk?: EventsSdkLoader;
  private versions?: readonly string[];
  private versionNegotiation?: VersionNegotiationOptions;
  private inputRequired?: InputRequiredOptions;
  private defaultLogLevel?: LoggingLevel;
  private taskPollMs: number;
  private defaultRequestOptions?: RequestTimeoutOpts;
  private interceptors: RequestInterceptor[];
  private answerFilter?: AnswerFilter;
  private onCall?: (entry: CallAuditEntry) => void | Promise<void>;
  private draining = false;
  private inFlight = new Set<Promise<unknown>>();
  private cacheStore?: CacheStore;
  private schemeMap?: Record<string, string>;
  private syncTaskSeq = 0;
  private skills: SkillsController;
  /** EXPERIMENTAL: resolved `experimental.files` options; undefined when not opted in. */
  private files?: ExperimentalFilesOptions;
  private eventsCtl: EventsController;
  /** Interceptor-vetted catalogs (what the sync `list*()` return when interceptors are configured). Key `server\0catalog`. */
  private views = new Map<string, unknown[]>();
  private viewGen = new Map<string, number>();

  constructor(cfg: MCPClientConfig) {
    this.handlers = cfg.handlers ?? {};
    this.devtools = cfg.devtools;
    this.interactions = cfg.interactions;
    this.interceptors = cfg.interceptors ?? [];
    this.answerFilter = cfg.answerFilter;
    this.onCall = cfg.onCall;
    this.cacheStore = cfg.cacheStore;
    this.retryCount = cfg.retry ?? 0;
    this.clientInfo = cfg.clientInfo;
    this.files = resolveFilesOptions(cfg.experimental?.files);
    this.eventsSdk = cfg.eventsSdk;
    this.extensions = this.files ? { [FILES_EXT]: clientFilesSettings(this.files), ...(cfg.extensions ?? {}) } : cfg.extensions;
    this.versions = cfg.versions;
    this.versionNegotiation = cfg.versionNegotiation;
    this.inputRequired = cfg.inputRequired;
    this.defaultLogLevel = cfg.defaultLogLevel;
    this.taskPollMs = cfg.taskPollMs ?? 150;
    this.defaultRequestOptions = cfg.defaultRequestOptions;
    // Mirror the broker's audit trail into devtools as host-call events.
    if (this.interactions && this.devtools) {
      this.interactions.addAuditSink((e) =>
        this.devtools?.emit({ type: "host-call", server: e.peer, kind: e.type as "sampling" | "elicitation" }),
      );
    }
    this.cache =
      cfg.cache ??
      new MCPCache({
        events: {
          // Ref-counted resources/subscribe: first observer subscribes, last unsubscribes.
          onSubscribe: (e) => this.maybeProtocolSubscribe(e.cacheKey, true),
          onUnsubscribe: (e) => {
            this.maybeProtocolSubscribe(e.cacheKey, false);
            this.cache.abortInflight(e.cacheKey); // cancel a fetch nobody is watching anymore
          },
          onInvalidate: (keys) => this.devtools?.emit({ type: "invalidate", keys }),
          // Distributed invalidation: declared invalidations fan out to other nodes via L2.
          onInvalidateTags: (tags) => void this.cacheStore?.publishInvalidation?.(tags),
        },
      });

    // Apply other nodes' invalidations to this L1 (without re-broadcasting → no loop).
    this.cacheStore?.subscribeInvalidations?.((tags) => this.cache.invalidateTags(tags, false));

    this.schemeMap = cfg.schemeMap;
    for (const [name, conf] of Object.entries(cfg.servers)) {
      this.conns.set(name, this.newConnection(name, conf));
    }
    this.router = new Router(this.conns, cfg.schemeMap);
    if (cfg.skillApproval && !cfg.interactions) {
      throw new MCPError("protocol", "skillApproval needs `interactions` (an InteractionBroker) to route the approval through");
    }
    this.skills = new SkillsController({
      cache: this.cache,
      connection: (n) => this.conns.get(n),
      connections: () => [...this.conns.values()],
      wake: (n) => this.wake(n),
      toError: (e, n) => this.toError(e, n, "protocol"),
      loader: cfg.skillsSdk,
      meta: (conn, context) => this.withMeta(conn, context),
      cacheStore: cfg.cacheStore,
      ...(cfg.skillApproval && cfg.interactions
        ? { approval: { broker: cfg.interactions, config: cfg.skillApproval === true ? {} : cfg.skillApproval } }
        : {}),
    });
    this.eventsCtl = new EventsController({
      cache: this.cache,
      connection: (n) => this.conns.get(n),
      connections: () => [...this.conns.values()],
      wake: (n) => this.wake(n),
      toError: (e, n) => this.toError(e, n, "protocol"),
      run: (op, exec) => this.run(op, exec),
      listTypes: (n, o) => this.listEvents(n, o),
      seenList: (types) => this.seen(types, "event", "events"),
      streamEnabled: cfg.eventsSdk !== undefined,
      meta: (c, ctx) => this.withMeta(c, ctx),
    });
    // Skills are resources: a resources list_changed makes the cached skill catalog stale.
    this.subscribeCapabilities((server, kind) => {
      if (kind === "resources") this.skills.invalidate(server);
    });
  }

  /** Build a ServerConnection with the shared deps (broker routing, devtools taps, identity). */
  private newConnection(name: string, conf: ConnectionConfig): ServerConnection {
    // When a broker is present, sampling + elicitation are routed through it with
    // server context; other handlers (roots) pass through. On modern connections
    // the SDK's multi-round-trip driver reuses the SAME handlers, so the broker
    // gates in-band input_required rounds too.
    const handlers = this.interactions ? this.interactions.handlersFor(name, this.handlers) : this.handlers;
    this.serverHandlers.set(name, handlers);
    return new ServerConnection(name, conf, {
      cache: this.cache,
      handlers,
      clientInfo: this.clientInfo,
      extensions: this.extensions,
      carryUploadRequests: this.files !== undefined,
      eventsSdk: this.eventsSdk,
      defaultVersionNegotiation: this.versionNegotiation,
      defaultVersions: this.versions,
      defaultInputRequired: this.inputRequired,
      onStateChange: (s, state, caps) => {
        this.bumpServerState();
        this.devtools?.emit({ type: "server-state", server: s, state, capabilities: caps });
      },
      onEventsListChanged: (s) => this.eventsCtl.invalidate(s),
      filterTask: (task) => this.seen(task, "task", task.taskId),
      onCatalogFetched: (s, kind) => (this.interceptors.length ? this.refreshView(s, kind) : undefined),
      onCapabilitiesChanged: (s, kind) => {
        for (const cb of this.capListeners) cb(s, kind);
        this.devtools?.emit({ type: "capabilities", server: s, kind });
      },
      onLog: (s, entry) => this.devtools?.emit({ type: "log", server: s, level: entry.level, data: entry.data }),
      onMessage: this.devtools ? (s, ev) => this.onTraffic(s, ev) : undefined,
    });
  }

  /** Connect all eager servers. Lazy ones connect on first use. Failures are isolated. */
  async connect(): Promise<void> {
    await Promise.allSettled([...this.conns.values()].filter((c) => !c.isLazy).map((c) => c.connect()));
  }

  /** Wake a (possibly lazy) server before routing — no-op for eager/already-connected. */
  private async wake(server: string | undefined): Promise<void> {
    if (server) await this.conns.get(server)?.ensureReady();
  }

  /** Best-effort server hint from an explicit opt, a `server.tool` prefix, or a URI scheme. */
  private hint(target: string, explicit?: string): string | undefined {
    if (explicit) return explicit;
    const dot = target.indexOf(".");
    if (dot > 0 && this.conns.has(target.slice(0, dot))) return target.slice(0, dot);
    const scheme = target.includes("://") ? target.slice(0, target.indexOf(":")) : undefined;
    return scheme ? this.schemeMap?.[scheme] : undefined;
  }

  async close(): Promise<void> {
    this.eventsCtl.closeAll();
    await Promise.allSettled([...this.conns.values()].map((c) => c.close()));
  }

  connection(server: string): ServerConnection | undefined {
    return this.conns.get(server);
  }
  connections(): ServerConnection[] {
    return [...this.conns.values()];
  }
  serverState(server: string): ServerState {
    return this.conns.get(server)?.state ?? "idle";
  }

  /** Subscribe to upstream capability changes (list_changed re-lists). Returns unsubscribe. */
  subscribeCapabilities(cb: (server: string, kind: "tools" | "resources" | "prompts") => void): () => void {
    this.capListeners.add(cb);
    return () => this.capListeners.delete(cb);
  }

  /**
   * A per-request view bound to a `CallContext` (partition + meta). Lets one shared
   * client serve many principals: `const s = client.scope({ partition: tenantId, meta:
   * { userId } }); await s.readResource(uri)`. Per-call opts override the bound context.
   */
  scope(context: CallContext) {
    const merge = <O extends { context?: CallContext }>(opts: O): O => ({
      ...opts,
      context: { ...context, ...opts.context },
    });
    return {
      readResource: (uri: string, opts: ReadResourceOpts = {}) => this.readResource(uri, merge(opts)),
      callTool: <A extends Record<string, unknown>, R = unknown>(name: string, args: A, opts: CallToolOpts<A, R> = {}) =>
        this.callTool<A, R>(name, args, merge(opts)),
      queryTool: <A extends Record<string, unknown>, R = unknown>(name: string, args: A, opts: QueryToolOpts = {}) =>
        this.queryTool<A, R>(name, args, merge(opts)),
      getPrompt: (name: string, args: Record<string, unknown>, server?: string, opts: { context?: CallContext; interaction?: ToolInteraction } = {}) =>
        this.getPrompt(name, args, server, merge(opts)),
      discover: (catalog: CatalogName, server?: string, opts: { context?: CallContext } = {}) => this.discover(catalog as never, server as never, merge(opts)),
      listSkills: (server?: string, opts: ListSkillsOpts = {}) => this.listSkills(server, merge(opts)),
      getSkill: (uri: string, server: string, opts: SkillOpts = {}) => this.getSkill(uri, server, merge(opts)),
      readSkillFile: (skill: Skill, ref?: string, opts: SkillOpts = {}) => this.readSkillFile(skill, ref, merge(opts)),
      listEvents: (server?: string, opts: ListEventsOpts = {}) => this.listEvents(server, merge(opts)),
      events: (server: string, name: string, input: Record<string, unknown> = {}, opts: EventsOpts = {}) =>
        this.events(server, name, input, merge(opts)),
      readSkillDirectory: (uri: string, server: string, opts: SkillOpts = {}) => this.readSkillDirectory(uri, server, merge(opts)),
    };
  }

  /** Run an operation through the interceptor chain (audited + tracked for drain). */
  private run(op: Operation, exec: (op: Operation) => Promise<unknown>): Promise<unknown> {
    if (this.draining) return Promise.reject(new Error("client is draining"));
    const at = this.onCall ? Date.now() : 0;
    // A non-async interceptor that throws synchronously still becomes a (audited) rejection.
    let base: Promise<unknown>;
    try {
      base = this.interceptors.length ? runInterceptors(this.interceptors, op, exec) : exec(op);
    } catch (e) {
      base = Promise.reject(e);
    }
    if (this.onCall) {
      base = base.then(
        (r) => (this.audit(op, at, "ok", undefined, r), r),
        (e) => {
          // -32003 is AuthorizationError's code (mcp-query/server); don't import across layers.
          // (Safe vs the 2026-07-28 reserved band, which starts at -32020.)
          this.audit(op, at, (e as { code?: number })?.code === -32003 ? "denied" : "error", e instanceof Error ? e.message : String(e));
          throw e;
        },
      );
    }
    this.inFlight.add(base);
    const rm = () => this.inFlight.delete(base);
    base.then(rm, rm);
    return base;
  }

  /** An upstream's answer as it may be cached and handed out (`answerFilter`). Whatever the client itself needs, it reads from the original. */
  private seen<T>(answer: T, kind: Operation["kind"], target: string): T {
    return this.answerFilter ? (this.answerFilter.answer(answer, { kind, target }) as T) : answer;
  }
  private seenError<E>(err: E): E {
    return this.answerFilter ? (this.answerFilter.error(err) as E) : err;
  }

  private audit(op: Operation, at: number, outcome: CallAuditEntry["outcome"], error?: string, result?: unknown): void {
    if (!this.onCall) return;
    const interaction = describeInteraction(result, op.interaction);
    const entry: CallAuditEntry = { at, ms: Date.now() - at, server: op.peer, kind: op.kind, target: op.target, principal: (op.context?.meta as { principal?: unknown } | undefined)?.principal, ...(op.context?.routing ? { routing: op.context.routing } : {}), ...(op.context?.run ? { run: op.context.run } : {}), outcome, error, ...(interaction ? { interaction } : {}), ...(op.state.files ? { files: op.state.files as AuditFiles } : {}) };
    try {
      const r = this.onCall(entry);
      if (r && typeof (r as PromiseLike<unknown>).then === "function") {
        Promise.resolve(r).catch((e) => console.error("[mcp-query] onCall rejected:", e));
      }
    } catch (e) {
      console.error("[mcp-query] onCall threw:", e);
    }
  }

  /**
   * Build the request `_meta` from a CallContext: caller meta plus, on modern-era
   * connections, the per-request logLevel envelope key (absent key = the server
   * emits no notifications/message for the request, per the 2026-07-28 spec).
   */
  private withMeta(conn: ServerConnection, context?: CallContext): Record<string, unknown> | undefined {
    const level = context?.logLevel ?? this.defaultLogLevel;
    const wantLevel = conn.era === "modern" && level != null;
    if (!context?.meta && !wantLevel) return undefined;
    return { ...(context?.meta ?? {}), ...(wantLevel ? { [LOG_LEVEL_META_KEY]: level } : {}) };
  }

  /** L2 read-through: if L1 has no fresh data, populate it from the store. Returns the hit. */
  private async l2ReadThrough(key: CacheKey): Promise<{ data: unknown } | undefined> {
    if (!this.cacheStore || this.cache.getSnapshot(key)?.status === "success") return undefined;
    const stored = await this.cacheStore.get(serializeKey(key));
    if (!stored) return undefined;
    this.cache.write(key, stored.data, { tags: stored.tags, scope: stored.scope });
    return { data: stored.data };
  }
  private l2WriteThrough(key: CacheKey, data: unknown, tags: string[], scope?: "public" | "private"): void {
    // SEP-2549: never share a private-scoped entry across authorization contexts.
    // A partitioned key is already isolated per context, so it may go to L2.
    if (scope === "private" && !key.partition) return;
    void this.cacheStore?.set(serializeKey(key), { data, tags, updatedAt: Date.now(), scope });
  }

  /** Graceful shutdown: refuse new ops, await in-flight, then close all connections (SIGTERM). */
  async drain(): Promise<void> {
    this.draining = true;
    this.eventsCtl.closeAll();
    await Promise.allSettled([...this.inFlight]);
    await this.close();
  }

  /**
   * Per-server health snapshot for readiness probes. Round-trips `ping` on
   * legacy connections and `server/discover` on modern ones (the 2026-07-28
   * revision removed `ping`).
   */
  async health(): Promise<Record<string, { state: ServerState; pingMs?: number; ok: boolean }>> {
    const out: Record<string, { state: ServerState; pingMs?: number; ok: boolean }> = {};
    await Promise.all(
      this.connections().map(async (c) => {
        const start = Date.now();
        let ok = false;
        let pingMs: number | undefined;
        try {
          if (c.era === "modern") await c.sdk.discover();
          else await c.sdk.ping();
          ok = true;
          pingMs = Date.now() - start;
        } catch {
          ok = false;
        }
        out[c.name] = { state: c.state, pingMs, ok };
      }),
    );
    return out;
  }

  /**
   * The server a `readResource(uri)` without an explicit `server` goes to; undefined when none can be chosen.
   * Unlike `listResources`, it also knows a resource the interceptor chain hides and a `schemeMap` server.
   */
  resourceServer(uri: string): string | undefined {
    try {
      return this.router.resolveResource(uri).server;
    } catch {
      return undefined;
    }
  }

  // ── reads (useResource) ────────────────────────────────────────────────
  async readResource(uri: string, opts: ReadResourceOpts = {}): Promise<unknown> {
    await this.wake(this.hint(uri, opts.server));
    const { server } = this.router.resolveResource(uri, opts.server);
    const op: Operation = { kind: "read", peer: server, target: uri, context: opts.context, interaction: opts.interaction, state: {} };
    if (opts.interaction) return this.run(op, (o) => this.execInteractiveRead(o.peer, o.target, { ...opts, context: o.context }));
    return this.run(op, (o) => this.execRead(o.peer, o.target, { ...opts, context: o.context }));
  }

  /** A `resources/read` that may answer `input_required` (gateway forwarding): raw, uncached, never de-duplicated. */
  private async execInteractiveRead(server: string, uri: string, opts: ReadResourceOpts): Promise<unknown> {
    const conn = this.req(server);
    const meta = this.withMeta(conn, opts.context);
    try {
      const raw = await conn.sdk.readResource(
        { uri, ...(meta ? { _meta: meta } : {}), ...mrtrParams(opts.interaction) } as never,
        { allowInputRequired: true, cacheMode: "bypass", ...this.defaultRequestOptions, ...(opts.requestOptions ?? {}) } as never,
      );
      return this.seen(raw, "read", uri);
    } catch (err) {
      throw this.toError(err, server, "protocol");
    }
  }

  private execRead(server: string, uri: string, opts: ReadResourceOpts): Promise<unknown> {
    const conn = this.req(server);
    const key = { kind: "resource", server, uri, partition: opts.context?.partition } as const;

    // De-dupe: concurrent reads of the same key share one in-flight request.
    const existing = this.cache.inflight(key);
    if (existing) return existing;

    this.cache.setFetching(key);
    const abort = new AbortController();
    const p = (async () => {
      try {
        // L2 read-through: another node may have cached this; skip the network on a hit.
        const fromL2 = await this.l2ReadThrough(key);
        if (fromL2) {
          if (opts.subscribe) await this.maybeProtocolSubscribe(key, true);
          return fromL2.data;
        }
        const meta = this.withMeta(conn, opts.context);
        const raw = await this.withRetry(() =>
          conn.sdk.readResource(
            { uri, ...(meta ? { _meta: meta } : {}) },
            // mcp-query's MCPCache is the caching layer — bypass the SDK's own
            // response cache to avoid double-storing an unbounded URI keyspace.
            { signal: abort.signal, cacheMode: "bypass", ...this.defaultRequestOptions, ...(opts.requestOptions ?? {}) },
          ),
        );
        const res = this.seen(raw, "read", uri);
        const extra = typeof opts.providesTags === "function" ? opts.providesTags(res) : opts.providesTags ?? [];
        const tags = [resourceTag(server, uri), serverTag(server), ...extra];
        // SEP-2549: explicit caller staleTime wins; else the server's ttlMs (0 = stale now).
        const scope = cacheScope(res);
        this.cache.write(key, res, { staleTime: opts.staleTime ?? cacheTtl(res), gcTime: opts.gcTime, tags, scope });
        this.l2WriteThrough(key, res, tags, scope);
        if (opts.subscribe) await this.maybeProtocolSubscribe(key, true);
        return res;
      } catch (err) {
        this.cache.setError(key, this.toError(err, server, "protocol"));
        throw this.seenError(err);
      } finally {
        this.cache.setInflight(key, undefined);
      }
    })();
    this.cache.setInflight(key, p, abort);
    return p;
  }

  // ── calls (useTool) ───────────────────────────────────────────────────
  async callTool<A extends Record<string, unknown>, R = unknown>(
    name: string,
    args: A,
    opts: CallToolOpts<A, R> = {},
  ): Promise<R> {
    await this.wake(this.hint(name, opts.server));
    const { server, def } = this.router.resolveTool(name, opts.server);
    // EXPERIMENTAL files extension (opt-in): Blob/File params become `FileInput` metadata; inline bytes are
    // attached at send time so interceptors, audit and devtools see metadata only.
    const prepared = this.files ? await this.prepareFiles(server, def, args) : undefined;
    const relay = opts.relayUploads;
    const op: Operation = {
      kind: "call", peer: server, target: def.name, def, args: (prepared?.args ?? args) as A, context: opts.context, interaction: opts.interaction,
      ...(relay && relay.refuse === undefined ? { relaysUploads: true } : {}),
      state: relay?.refuse === undefined && relay?.hosts ? { files: { phase: "upload", hosts: relay.hosts, action: "answered" } satisfies AuditFiles } : {},
    };
    return this.run(op, (o) => this.execCall<A, R>(server, def, o.args as A, { ...opts, context: o.context }, prepared)) as Promise<R>;
  }

  private async execCall<A extends Record<string, unknown>, R = unknown>(
    server: string,
    def: Tool,
    args: A,
    opts: CallToolOpts<A, R>,
    prepared?: PreparedFiles,
  ): Promise<R> {
    const conn = this.req(server);
    const readOnly = def.annotations?.readOnlyHint === true;

    const meta = this.withMeta(conn, opts.context);
    const rollback = opts.optimistic ? this.cache.patch(opts.optimistic(args)) : undefined;
    const relay = opts.relayUploads?.refuse === undefined ? opts.relayUploads : undefined;
    try {
      const sdkCall = (mrtr: ReturnType<typeof mrtrParams> = { ...mrtrParams(opts.interaction), ...(relay?.requestState !== undefined ? { requestState: relay.requestState } : {}) }) =>
        conn.sdk.callTool(
          { name: def.name, arguments: prepared ? wireArgs(args, prepared) : args, ...(meta ? { _meta: meta } : {}), ...mrtr } as never,
          {
            ...(opts.interaction ? { allowInputRequired: true } : {}),
            signal: opts.signal,
            onprogress: opts.onProgress,
            // We already hold the routed Tool — hand it to the SDK so output-schema
            // validation and SEP-2243 header mirroring never depend on its own cache.
            toolDefinition: def,
            ...this.defaultRequestOptions,
            ...(opts.requestOptions ?? {}),
          },
        );
      let result = (await sdkCall().catch((err) => {
        throw relay?.uploaded ? this.afterUpload(err, server) : err;
      })) as unknown as R & { isError?: boolean };
      // EXPERIMENTAL files extension: an upload request is performed (each upload a separate, audited step through
      // the chain) and the call retried with the unchanged `requestState`. The retry repeats no earlier
      // `inputResponses`: the server carries what it still needs in `requestState`.
      const uploadRequest = this.files ? uploadRequestOf(result) : undefined;
      if (uploadRequest && opts.relayUploads) {
        if (!relay) throw new MCPError("protocol", opts.relayUploads.refuse!, server, -32003, { files: "upload-not-relayed" });
        if (relay.uploaded) throw this.secondUpload(server);
        result = (await this.checkRelayedUpload(server, uploadRequest, prepared, opts)) as unknown as R & { isError?: boolean };
      } else if (uploadRequest) {
        const requestState = await this.runUploadRound(server, uploadRequest, prepared, opts);
        result = (await sdkCall({ requestState }).catch((err) => {
          throw this.afterUpload(err, server);
        })) as unknown as R & { isError?: boolean };
        if (uploadRequestOf(result)) throw this.secondUpload(server);
      }

      const raw = result;
      result = this.seen(raw, "call", def.name);
      if (uploadRequest && relay && JSON.stringify(result) !== JSON.stringify(raw)) {
        throw new MCPError("protocol", "upload request refused: a redaction rule would change its targets, and a changed target cannot work", server, -32003, { files: "upload-redacted" });
      }

      // Tool-level error channel: surfaced as data, NOT thrown (mirrors GraphQL errors[]).
      if (result.isError) rollback?.();

      // readOnly tool results may be cached by (name,args) like a query. An interim
      // `input_required` result is not a result — never cache it.
      // A call that carried files is never cached (its args can hold file data); a result carrying download
      // URLs is cached no longer than the earliest `expiresAt` (experimental files extension).
      if (readOnly && !isInputRequiredResult(raw) && !prepared) {
        this.cache.write(
          { kind: "toolResult", server, tool: def.name, argsHash: argsHash(args), partition: opts.context?.partition },
          result,
          { tags: [serverTag(server)], staleTime: capStaleByDownloads(raw, cacheTtl(raw)), scope: cacheScope(raw) },
        );
      }

      // Declared invalidation. A well-behaved server also emits resources/updated,
      // which fires the same tags — so this is the fallback for silent servers.
      const tags = typeof opts.invalidates === "function" ? opts.invalidates(args, result) : opts.invalidates;
      if (tags?.length) this.cache.invalidateTags(tags);

      return result;
    } catch (err) {
      rollback?.();
      throw this.toError(err, server, "protocol");
    }
  }

  // ── EXPERIMENTAL files extension (io.modelcontextprotocol/files; opt-in via `experimental.files`) ──
  /** Turn file params into `FileInput` metadata for one call; undefined when the tool has none in play. */
  private async prepareFiles(server: string, def: Tool, args: Record<string, unknown>): Promise<PreparedFiles | undefined> {
    try {
      const caps = serverFilesCaps(this.req(server).capabilities.extensions?.[FILES_EXT]);
      return await prepareFileArgs(def.inputSchema, args, caps, this.files!);
    } catch (err) {
      if (err instanceof FilesUsageError) throw new MCPError("protocol", err.message, server);
      throw err;
    }
  }

  /**
   * An upload request outside `callTool`, the only call that can carry files (a `queryTool` result, a synchronous
   * `callToolTask` answer or a finished task's result): refuse it, never cache or return it.
   */
  private refuseUploadRequest(result: unknown, server: string): void {
    if (this.files && uploadRequestOf(result)) {
      throw new MCPError("protocol", "the server asked for a file upload, which only callTool can perform (experimental files extension)", server, undefined, { files: "upload-not-supported-here" });
    }
  }

  /**
   * The error of a call that failed after its files were uploaded. Without an answer, or with -32602 (which a server
   * also gives for a retry it has already processed), nobody knows whether the tool ran: say so. Never sent again here.
   */
  private afterUpload(err: unknown, server: string): MCPError {
    const e = this.toError(err, server, "protocol");
    const sdkCode = (e.data as { sdkCode?: unknown } | undefined)?.sdkCode;
    const answered =
      err instanceof ProtocolError ? err.code !== -32602
      : err instanceof SdkError ? sdkCode === SdkErrorCode.NotConnected || (e.kind === "protocol" && sdkCode !== SdkErrorCode.ClientHttpUnexpectedContent) // never sent, or an answer the SDK refused (an HTML page is no answer)
      : err instanceof MCPError || (err as Error | null)?.name === "UnauthorizedError";
    if (answered) return e;
    return new MCPError(e.kind, `${e.message} (the files were uploaded, but the outcome of the call is unknown: the tool may have run; check before calling it again)`, server, e.code, { files: "outcome-unknown", ...(typeof e.data === "object" ? e.data : {}) });
  }

  private secondUpload(server: string): MCPError {
    return new MCPError("protocol", "the server returned a second upload request in one logical call; refusing to upload again (experimental files extension)", server, undefined, { files: "second-upload-request" });
  }

  /** Check an upload request as a whole and each of its targets. Nothing is sent. */
  private async checkUploadRound(server: string, request: UploadRequestShape, prepared: PreparedFiles | undefined): Promise<{ requestState: string; vetted: Array<{ t: UploadTarget; checked: CheckedTarget; file: PreparedFile }> }> {
    const o = this.files!;
    const endpoint = this.req(server).filesEndpoint;
    const fail = (message: string, reason: string, code?: number): never => {
      throw new MCPError("protocol", message, server, code, { files: reason });
    };
    if (!o.upload) fail("the server asked for an out-of-band upload, which is not enabled (experimental.files.upload); not uploading", "upload-not-enabled");
    const requestState = request.requestState;
    if (typeof requestState !== "string" || requestState === "") return fail("the upload request carried no string requestState; not uploading", "bad-requestState");
    // The draft lets a client read `null` as absent; anything else, an empty object included, fails the call.
    if (request.inputRequests !== undefined && request.inputRequests !== null) fail("the upload request also carried inputRequests; not uploading", "unexpected-inputRequests");
    const uploads = uploadTargetsOf(request);
    if (!uploads) return fail("the upload request carried no list of upload targets; not uploading", "bad-uploads");
    const wanted = (prepared?.files ?? []).filter((f) => f.input.size > 0 && f.inlineData === undefined);
    const targets = uploads as UploadTarget[];
    const ids = targets.map((t) => (t as { fileId?: unknown } | null)?.fileId);
    if (ids.length !== wanted.length || new Set(ids).size !== ids.length || !wanted.every((f) => ids.includes(f.input.id))) {
      fail("the upload request did not list exactly the files that were sent without data; not uploading", "mismatched-uploads");
    }
    // Vet every target BEFORE any bytes leave: one bad target stops the whole round.
    const vetted = [];
    for (const t of targets) {
      try {
        vetted.push({ t, checked: await vetTarget(t, "upload", o, endpoint), file: wanted.find((f) => f.input.id === t.fileId)! });
      } catch (err) {
        if (err instanceof FileTargetError) fail(err.message, `target-${err.reason}`);
        throw err;
      }
    }
    return { requestState, vetted };
  }

  /** One upload as the interceptor chain sees it. */
  private uploadOp(server: string, { checked, file }: { checked: CheckedTarget; file: PreparedFile }, context: CallContext | undefined, relayed = false): Operation {
    const host = checked.url.hostname;
    const { id: fileId, name, mimeType, size, digest } = file.input;
    const info = auditFilesFor("upload", { fileId, name, mimeType, size, digest, method: checked.method }, host);
    return {
      kind: "extension",
      peer: server,
      target: host,
      method: "files/upload",
      args: { fileId, name, mimeType, size, digest: info.digest, host, method: checked.method },
      context,
      state: { files: relayed ? { ...info, action: "relayed" } : info },
    };
  }

  /** An upload request as a gateway's consumer may get it: every target checked and passed by the chain, and nothing but what the draft defines. */
  private async checkRelayedUpload(server: string, request: UploadRequestShape, prepared: PreparedFiles | undefined, opts: { context?: CallContext }): Promise<UploadRequestShape> {
    for (const t of uploadTargetsOf(request) ?? []) {
      const { path, credentials } = (t ?? {}) as Partial<UploadTarget>;
      if ((path ?? undefined) !== undefined || credentials === "include") {
        throw new MCPError("protocol", "upload request refused: a target names a path on the upstream or asks for the gateway's credential, which a gateway does not pass on", server, -32003, { files: "target-gateway-only" });
      }
    }
    const { requestState, vetted } = await this.checkUploadRound(server, request, prepared);
    for (const v of vetted) await this.run(this.uploadOp(server, v, opts.context, true), async () => undefined);
    const uploads = vetted.map(({ t, checked, file }) => ({
      fileId: file.input.id,
      url: checked.url.href, // as it was judged: another parser may read another host from the original text
      method: checked.method,
      ...(t.form ? { form: t.form } : {}),
      ...(Object.keys(checked.headers).length ? { headers: checked.headers } : {}),
      credentials: "omit" as const,
      ...(t.expiresAt ? { expiresAt: t.expiresAt } : {}),
    }));
    return { resultType: "input_required", requestState, _meta: { [FILES_EXT]: { uploads } } };
  }

  /** Perform every upload an upload request asks for; returns the `requestState` to echo. */
  private async runUploadRound(server: string, request: UploadRequestShape, prepared: PreparedFiles | undefined, opts: { signal?: AbortSignal; context?: CallContext }): Promise<string> {
    const o = this.files!;
    const endpoint = this.req(server).filesEndpoint;
    const { requestState, vetted } = await this.checkUploadRound(server, request, prepared);
    // A hand-built FileInput without `data` is metadata only: there is nothing to upload.
    if (vetted.some(({ file }) => file.bytes.byteLength !== file.input.size)) {
      throw new MCPError("protocol", "the server asked for the bytes of a file that was given as metadata only; pass a Blob, a File or { name, mimeType, data }. Not uploading", server, undefined, { files: "no-bytes" });
    }
    for (const v of vetted) {
      const { t, checked, file } = v;
      await this.run(this.uploadOp(server, v, opts.context), async () => {
        if (checked.expiresAtMs !== undefined && checked.expiresAtMs <= (o.now ?? Date.now)()) {
          throw new FileTargetError("expired", "file target refused: it expired before the transfer started");
        }
        return uploadFile(t, checked, { name: file.input.name, mimeType: file.input.mimeType, size: file.input.size, bytes: file.bytes }, o, opts.signal, endpoint);
      }).catch((err) => {
        if (err instanceof MCPError) throw err;
        const code = (err as { code?: number } | null)?.code;
        const kind = err instanceof FileTransferError ? "transport" : "protocol";
        throw new MCPError(opts.signal?.aborted ? "cancelled" : kind, err instanceof Error ? err.message : String(err), server, code, { files: "upload-failed" });
      });
    }
    return requestState;
  }

  /**
   * EXPERIMENTAL. Fetch one download target from a tool result's `_meta["io.modelcontextprotocol/files"].downloads`,
   * through the interceptor chain (`kind: "extension"`, method `files/download`). HTTPS GET, no redirects, checks
   * the declared size and digest, never writes to disk. Needs `experimental.files`.
   */
  async fetchDownload(server: string, target: DownloadTarget, opts: { signal?: AbortSignal; context?: CallContext } = {}): Promise<{ bytes: Uint8Array; name?: string; mimeType: string }> {
    const o = this.files;
    if (!o) throw new MCPError("protocol", "fetchDownload needs experimental.files to be enabled", server);
    const endpoint = this.req(server).filesEndpoint;
    let checked;
    try {
      checked = await vetTarget(target, "download", o, endpoint);
    } catch (err) {
      if (err instanceof FileTargetError) throw new MCPError("protocol", err.message, server, undefined, { files: `target-${err.reason}` });
      throw err;
    }
    const host = checked.url.hostname;
    const info = auditFilesFor("download", { name: target.name, mimeType: target.mimeType, size: target.size, digest: target.digest }, host);
    const op: Operation = { kind: "extension", peer: server, target: host, method: "files/download", args: { name: target.name, mimeType: target.mimeType, size: target.size, digest: info.digest, host }, context: opts.context, state: { files: info } };
    return this.run(op, () => downloadFile(target, checked, o, opts.signal, endpoint)).catch((err) => {
      if (err instanceof MCPError) throw err;
      throw new MCPError(opts.signal?.aborted ? "cancelled" : "transport", err instanceof Error ? err.message : String(err), server, (err as { code?: number } | null)?.code, { files: "download-failed" });
    }) as Promise<{ bytes: Uint8Array; name?: string; mimeType: string }>;
  }

  // ── raw requests through the chain (gateway extension pass-through, #82) ──
  /**
   * Send one raw request to a single upstream through the interceptor chain (authorize, audit,
   * rate-limit, redact, ...), for methods the client has no typed API for: the tasks extension's
   * `tasks/get|update|cancel` and allowlisted extension methods a gateway re-serves. `kind` is what
   * the chain sees (default `"extension"`). `args` is what policies see (default none: wire params
   * can carry answers, which a policy should not read); the result is returned as the loose object.
   */
  async forward(server: string, method: string, params: Record<string, unknown>, opts: ForwardOpts = {}): Promise<Record<string, unknown>> {
    await this.wake(server);
    const conn = this.req(server);
    const op: Operation = {
      kind: opts.kind ?? "extension",
      peer: server,
      target: opts.target ?? method,
      method,
      args: opts.args,
      context: opts.context,
      interaction: opts.interaction,
      state: {},
    };
    return this.run(op, async (o) => {
      const meta = this.withMeta(conn, o.context);
      try {
        return await conn.sdk.request(
          { method, params: { ...params, ...(meta ? { _meta: meta } : {}) } },
          UpdateTaskResultSchema,
          { signal: opts.signal, ...(opts.allowInputRequired ? { allowInputRequired: true } : {}), ...this.defaultRequestOptions, ...routingOptions(opts.inputSchema, params.arguments) } as never,
        );
      } catch (err) {
        throw this.toError(err, server, "protocol");
      }
    }) as Promise<Record<string, unknown>>;
  }

  // ── capability lists (useTools / useResourceList / usePrompts) ───────────
  /** The connections a `list*` call covers: one named server (throws if unknown) or all of them. */
  private listScope(server: string | undefined): Array<[string, ServerConnection]> {
    if (server === undefined) return [...this.conns.entries()];
    return [[server, this.req(server)]];
  }
  private listCaps<T extends object>(server: string | undefined, catalog: CatalogName, pick: (c: ServerConnection) => T[]): T[] {
    const scope = this.listScope(server);
    // With interceptors configured the accessors return the catalog as the chain last vetted it (#90).
    if (server !== undefined) return this.vetted(server, catalog, pick(scope[0]![1]));
    return scope.flatMap(([name, c]) => this.vetted(name, catalog, pick(c)).map((x) => ({ ...x, server: name })));
  }
  /** Raw (unfiltered) catalog items of one connection. */
  private rawCatalog(c: ServerConnection, catalog: CatalogName): unknown[] {
    return catalog === "tools" ? [...c.tools.values()] : catalog === "resources" ? [...c.resources.values()] : catalog === "prompts" ? [...c.prompts.values()] : [...c.templates];
  }
  private vetted<T>(server: string, catalog: CatalogName, raw: T[]): T[] {
    if (!this.interceptors.length) return raw;
    const v = this.views.get(`${server}\0${catalog}`);
    // Not vetted yet: fail closed (nothing is shown that no interceptor has seen).
    return v ? (v.slice() as T[]) : raw.length ? [] : raw;
  }
  /** Run the chain over one fetched catalog (`kind: "list"`, no caller context) and keep the outcome as the sync view. */
  private async refreshView(server: string, catalog: CatalogName | "tools" | "resources" | "prompts"): Promise<void> {
    const conn = this.conns.get(server);
    if (!conn) return;
    const key = `${server}\0${catalog}`;
    const gen = (this.viewGen.get(key) ?? 0) + 1;
    this.viewGen.set(key, gen);
    let out: unknown[];
    try {
      const op: Operation = { kind: "list", peer: server, target: catalog, method: listMethod(catalog), state: {} };
      const r = await this.run(op, async () => this.rawCatalog(conn, catalog));
      // A non-array answer is "no opinion" (an interceptor written before `list` existed that swallows
      // kinds it does not know): the catalog is shown as fetched. Denying is done by throwing.
      out = Array.isArray(r) ? r : this.rawCatalog(conn, catalog);
    } catch {
      if (this.draining) return;
      out = []; // a denial or interceptor failure hides the catalog (audited by run())
    }
    if (this.viewGen.get(key) === gen) this.views.set(key, out);
  }
  /**
   * Async, gated read of a catalog: the same chain as the sync view, but run now and with the
   * caller's `context` (principal, partition), so a per-principal policy can decide. Returns
   * the interceptors' result (filtered/annotated); a denial throws. With no `server`, the
   * union across servers (each tagged `server`), omitting servers whose list is denied.
   */
  discover<C extends CatalogName>(catalog: C, server: string, opts?: { context?: CallContext }): Promise<Array<CatalogItemOf<C>>>;
  discover<C extends CatalogName>(catalog: C, server?: undefined, opts?: { context?: CallContext }): Promise<Array<CatalogItemOf<C> & { server: string }>>;
  discover<C extends CatalogName>(catalog: C, server?: string, opts?: { context?: CallContext }): Promise<Array<CatalogItemOf<C>> | Array<CatalogItemOf<C> & { server: string }>>;
  async discover(catalog: CatalogName, server?: string, opts: { context?: CallContext } = {}): Promise<unknown[]> {
    await this.wake(server);
    const one = async (name: string, conn: ServerConnection): Promise<unknown[]> => {
      const op: Operation = { kind: "list", peer: name, target: catalog, method: listMethod(catalog), context: opts.context, state: {} };
      const r = await this.run(op, async () => this.rawCatalog(conn, catalog));
      return Array.isArray(r) ? r : this.rawCatalog(conn, catalog);
    };
    const scope = this.listScope(server);
    if (server !== undefined) return one(server, scope[0]![1]);
    const parts = await Promise.all(
      scope.map(async ([name, c]) => {
        try {
          return (await one(name, c)).map((x) => ({ ...(x as object), server: name }));
        } catch (e) {
          if ((e as { code?: number })?.code === -32003) return []; // denied: this server's list is not shown
          throw e;
        }
      }),
    );
    return parts.flat();
  }
  /**
   * Tools of one server (`listTools("fs")`) or, with no argument, the union across every
   * configured server with each entry tagged `server`. An unknown server name throws an
   * `MCPError` (it used to return `[]`, indistinguishable from an empty server).
   */
  listTools(server: string): Tool[];
  listTools(server?: undefined): Array<Tool & { server: string }>;
  listTools(server?: string): Tool[] | Array<Tool & { server: string }>;
  listTools(server?: string) {
    return this.listCaps(server, "tools", (c) => [...c.tools.values()]);
  }
  /** Like {@link listTools}, for resources. */
  listResources(server: string): Resource[];
  listResources(server?: undefined): Array<Resource & { server: string }>;
  listResources(server?: string): Resource[] | Array<Resource & { server: string }>;
  listResources(server?: string) {
    return this.listCaps(server, "resources", (c) => [...c.resources.values()]);
  }
  /** Like {@link listTools}, for resource templates. */
  listResourceTemplates(server: string): ResourceTemplate[];
  listResourceTemplates(server?: undefined): Array<ResourceTemplate & { server: string }>;
  listResourceTemplates(server?: string): ResourceTemplate[] | Array<ResourceTemplate & { server: string }>;
  listResourceTemplates(server?: string) {
    return this.listCaps(server, "resourceTemplates", (c) => [...c.templates]);
  }
  /** Like {@link listTools}, for prompts. */
  listPrompts(server: string): Prompt[];
  listPrompts(server?: undefined): Array<Prompt & { server: string }>;
  listPrompts(server?: string): Prompt[] | Array<Prompt & { server: string }>;
  listPrompts(server?: string) {
    return this.listCaps(server, "prompts", (c) => [...c.prompts.values()]);
  }
  capsTagFor = capsTag;

  // ── skills over MCP (io.modelcontextprotocol/skills, SEP-2640; SDK >= 2.4.0) ─
  /** Skills of one server, or the union across every skills-capable server (each tagged `server`). Cached. */
  async listSkills(server?: string, opts: ListSkillsOpts = {}): Promise<Skill[]> {
    // Through the interceptor chain (`kind: "skill"`, one operation per server). With no server,
    // servers whose list is denied are left out and reported to `onError`, like any failed server.
    const one = (name: string): Promise<Skill[]> =>
      this.run({ kind: "skill", peer: name, target: "skills", method: "skills/list", context: opts.context, state: {} }, (o) =>
        this.skills.list(name, { ...opts, context: o.context }),
      ) as Promise<Skill[]>;
    if (server !== undefined) return one(server);
    const targets = this.connections().filter((c) => c.supports("skills"));
    const settled = await Promise.allSettled(targets.map((c) => one(c.name)));
    const out: Skill[] = [];
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") out.push(...r.value);
      else opts.onError?.(targets[i]!.name, this.toError(r.reason, targets[i]!.name, "protocol"));
    });
    return out;
  }
  /** One skill by its `SKILL.md` URI (listed or not). Cached. */
  getSkill(uri: string, server: string, opts: SkillOpts = {}): Promise<Skill> {
    return this.run({ kind: "skill", peer: server, target: uri, method: "skills/get", context: opts.context, state: {} }, (o) =>
      this.skills.get(uri, server, { ...opts, context: o.context }),
    ) as Promise<Skill>;
  }
  /** One verified file of `skill` (default `SKILL.md`; `ref` is relative to the skill root or absolute). */
  readSkillFile(skill: Skill, ref?: string, opts: SkillOpts = {}): Promise<SkillFile> {
    const op: Operation = { kind: "skill", peer: skill.server, target: ref ?? skill.uri, method: "skills/read", args: { skill: skill.uri }, context: opts.context, state: {} };
    return this.run(op, (o) => this.skills.readFile(skill, ref, { ...opts, context: o.context })) as Promise<SkillFile>;
  }

  // ── events (io.modelcontextprotocol/events, SEP-3415) ─────────────────────
  /**
   * Event types of one server, or the union across every events-capable server (each tagged
   * `server`). Cached (SEP-2549 ttl/scope), invalidated by `notifications/events/list_changed`.
   * Needs a 2026-07-28 connection; a server without the extension throws.
   */
  async listEvents(server?: string, opts: ListEventsOpts = {}): Promise<ServerEventType[]> {
    // `kind: "event"`, one `events/list` operation per server. With no server, a server whose list is
    // denied or fails is left out and reported to `onError`, like any failed server.
    const one = (name: string): Promise<ServerEventType[]> =>
      this.keepEventView(
        name,
        opts.context,
        this.run({ kind: "event", peer: name, target: "events", method: "events/list", context: opts.context, state: {} }, (o) =>
          this.eventsCtl.list(name, { ...opts, context: o.context }),
        ) as Promise<ServerEventType[]>,
      );
    if (server !== undefined) return one(server);
    const targets = this.connections().filter((c) => c.supports("events"));
    const settled = await Promise.allSettled(targets.map((c) => one(c.name)));
    const out: ServerEventType[] = [];
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") out.push(...r.value);
      else opts.onError?.(targets[i]!.name, this.toError(r.reason, targets[i]!.name, "protocol"));
    });
    return out;
  }

  /** With interceptors, the last `listEvents` outcome per server as they let it through: the cache holds the raw listing. */
  private eventViews = new Map<string, { types: ServerEventType[]; error?: MCPError }>();
  private keepEventView(server: string, context: CallContext | undefined, listing: Promise<ServerEventType[]>): Promise<ServerEventType[]> {
    if (!this.interceptors.length || context?.partition !== undefined || context?.meta !== undefined) return listing;
    const keep = (types: ServerEventType[], error?: MCPError) => {
      const before = this.eventViews.get(server);
      if (before && before.error?.message === error?.message && argsHash(before.types) === argsHash(types)) return;
      this.eventViews.set(server, { types, ...(error ? { error } : {}) });
      this.bumpServerState();
    };
    return listing.then(
      (types) => (keep(types), types),
      (err) => {
        keep([], this.toError(err, server, "protocol"));
        throw err;
      },
    );
  }
  /**
   * @internal What the hooks show of `server`'s event types: the last listing as the interceptor chain vetted it
   * (`undefined` until then, so nothing is shown that no interceptor has seen). `null` without interceptors: read the cache.
   */
  eventTypesView(server: string): { types: ServerEventType[]; error?: MCPError } | undefined | null {
    return this.interceptors.length ? this.eventViews.get(server) : null;
  }

  /**
   * Subscribe to one event type (`events/poll` loop, or with `eventsSdk` `events/stream` for `mode: "stream"` and
   * `events/subscribe` for `mode: "webhook"`). Returns at once with a subscribable
   * (`subscribe` / `getSnapshot` / `close`); it resumes from its last cursor after a reconnect,
   * honours the server's poll interval, dedupes on `eventId` and reports `truncated` as a gap.
   * Each poll, each pushed event, the error that ends a stream (`method: "notifications/events/terminated"`) and a
   * webhook's reported health (`"notifications/events/delivery_status"`) is a `kind: "event"` operation through the
   * interceptor chain.
   */
  events(server: string, name: string, input: Record<string, unknown> = {}, opts: EventsOpts = {}): EventSubscription {
    return this.eventsCtl.open(server, name, input, opts);
  }

  /**
   * The direct children of a skill directory (`resources/directory/read`). Only when the server
   * advertises `directoryRead`; otherwise an `MCPError`. Cached per the server's `ttlMs`. Entries
   * are unverified discovery data — read files with `readSkillFile`.
   */
  readSkillDirectory(uri: string, server: string, opts: SkillOpts = {}): Promise<SkillDirectory> {
    return this.run({ kind: "skill", peer: server, target: uri, method: "resources/directory/read", context: opts.context, state: {} }, (o) =>
      this.skills.readDirectory(uri, server, { ...opts, context: o.context }),
    ) as Promise<SkillDirectory>;
  }

  // ── server-state reactive store (useServerState) ─────────────────────────
  subscribeServerState = (fn: () => void): (() => void) => {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  };
  serverStateVersion = (): number => this.stateVersion;
  private bumpServerState(): void {
    this.stateVersion++;
    for (const fn of this.stateListeners) fn();
  }

  // ── raw message log (devtools) ───────────────────────────────────────────
  private msgStart = new Map<string | number, number>();
  private onTraffic(server: string, ev: TrafficEvent): void {
    const m = ev.message;
    if (m.method != null && m.id != null) {
      this.msgStart.set(m.id, Date.now());
      this.devtools?.emit({ type: "request", server, method: m.method, id: String(m.id), params: m.params, dir: ev.dir });
    } else if (m.method != null) {
      this.devtools?.emit({ type: "notification", server, method: m.method, params: m.params, dir: ev.dir });
    } else if (m.id != null) {
      const start = this.msgStart.get(m.id);
      this.msgStart.delete(m.id);
      this.devtools?.emit({ type: "response", server, id: String(m.id), ok: m.error == null, ms: start ? Date.now() - start : 0, dir: ev.dir });
    }
  }

  /**
   * Set a server's logging verbosity (logging/setLevel).
   *
   * @deprecated Logging is deprecated as of 2026-07-28 (SEP-2577; at least twelve
   * months before removal, SEP-2596); the RPC does
   * not exist on modern connections (no-op there). Use `CallContext.logLevel` /
   * `defaultLogLevel` for modern-era per-request log delivery.
   */
  setLogLevel(server: string, level: string): Promise<void> {
    return this.req(server).setLogLevel(level);
  }

  /**
   * Liveness check — round-trips `ping` (legacy) or `server/discover` (modern;
   * the 2026-07-28 revision removed `ping`).
   *
   * @deprecated Prefer `health()`, which is era-aware and reports per-server state.
   */
  ping(server: string): Promise<unknown> {
    const conn = this.req(server);
    return conn.era === "modern" ? conn.sdk.discover() : conn.sdk.ping();
  }

  /**
   * Argument autocompletion for a prompt or resource template (completion/complete).
   * Pass `opts.context.arguments` (the values already filled in) so servers can narrow
   * dependent completions — e.g. the second argument's candidates depend on the first.
   */
  async complete(
    ref: { type: "ref/prompt"; name: string } | { type: "ref/resource"; uri: string },
    argument: { name: string; value: string },
    server: string,
    opts: { context?: { arguments?: Record<string, string> } } = {},
  ): Promise<string[]> {
    await this.wake(server);
    const res = (await this.req(server).sdk.complete({ ref, argument, context: opts.context }).catch((err) => {
      throw this.seenError(err);
    })) as {
      completion?: { values?: string[] };
    };
    return this.seen(res.completion?.values ?? [], "extension", "completion/complete");
  }

  // ── tasks (io.modelcontextprotocol/tasks extension, SEP-2663) ─────────────
  //
  // Implemented over raw request() with mcp-query-defined schemas (the SDK ships
  // no tasks runtime of its own). On legacy-era connections this always works.
  // On modern (2026-07-28) connections it needs an SDK that lets tasks/get and
  // tasks/cancel onto the 2026 wire (>= 2.3.0); SDK 2.0.0 era-gates them off, so
  // assertTasksCallable probes the installed SDK (see tasksProbe.ts) and fails
  // fast with an accurate message where it cannot. Status is poll-only on the
  // modern era: notifications/tasks needs a subscriptions/listen `taskIds`
  // filter the SDK client does not expose.
  // https://github.com/johnhenry/mcp-query/issues/12

  private async assertTasksCallable(conn: ServerConnection): Promise<void> {
    if (conn.era === "modern" && !(await sdkSupportsModernTasks(conn.sdk))) {
      throw new MCPError(
        "protocol",
        `tasks are not callable on a 2026-07-28 connection with the installed @modelcontextprotocol/client: ` +
          `it blocks ${TASKS_EXT} requests on that protocol version (supported from 2.3.0). ` +
          `Upgrade the SDK to >= 2.3.0, or pin this server's versionNegotiation to { mode: "legacy" }.`,
        conn.name,
      );
    }
    if (!conn.supports("tasks")) {
      throw new MCPError(
        "protocol",
        `server "${conn.name}" does not advertise the tasks extension (capabilities.extensions["${TASKS_EXT}"])`,
        conn.name,
      );
    }
  }

  /** The extension declaration servers read off each request's _meta (per SEP-2663). */
  private tasksMeta(meta?: Record<string, unknown>): Record<string, unknown> {
    return { ...(meta ?? {}), [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [TASKS_EXT]: {} } } };
  }

  private taskKey(server: string, taskId: string, context?: CallContext): CacheKey {
    return { kind: "task", server, taskId, partition: context?.partition };
  }

  /** One `tasks/get`: caches the snapshot and returns it, both as `answerFilter` leaves them. Errors are the SDK's. */
  private async fetchTask(conn: ServerConnection, taskId: string, context?: CallContext): Promise<DetailedTask> {
    const raw = await conn.sdk.request({ method: "tasks/get", params: { taskId } }, GetTaskResultSchema);
    this.writeTaskSnapshot(conn.name, raw, context);
    this.refuseUploadRequest(raw.result, conn.name);
    return this.seen(raw, "task", taskId);
  }

  /** Write a task snapshot: terminal snapshots stay fresh for the retention ttlMs, live ones for a poll beat. */
  private writeTaskSnapshot(server: string, task: Task | DetailedTask, context?: CallContext): void {
    const terminal = TERMINAL_STATUSES.includes(task.status);
    this.cache.write(this.taskKey(server, task.taskId, context), this.seen(this.files ? withoutUploadRequest(task) : task, "task", task.taskId), {
      tags: [serverTag(server)],
      staleTime: terminal ? (task.ttlMs ?? undefined) : (task.pollIntervalMs ?? this.taskPollMs),
    });
  }

  /**
   * Start a task-augmented tool call (call-now, fetch-later). Under SEP-2663 the
   * server decides whether to answer `tools/call` with a task handle or a plain
   * (synchronous) result — the returned TaskHandle covers both: a real task is
   * polled via `tasks/get` (honoring the server's pollIntervalMs), with
   * `input_required` rounds routed through the host handlers/broker and answered
   * via `tasks/update`; a synchronous result yields an already-completed handle.
   * The interceptor chain and audit wrap task INITIATION (authorize/rate-limit
   * apply when the task starts, not per status poll).
   */
  async callToolTask<A extends Record<string, unknown>, R = unknown>(
    name: string,
    args: A,
    opts: TaskCallOpts = {},
  ): Promise<TaskHandle<R>> {
    await this.wake(this.hint(name, opts.server));
    const { server, def } = this.router.resolveTool(name, opts.server);
    const op: Operation = { kind: "call", peer: server, target: def.name, def, args, context: opts.context, state: {} };
    return this.run(op, (o) =>
      this.execCallToolTask<R>(server, def, o.args as Record<string, unknown>, { ...opts, context: o.context }),
    ) as Promise<TaskHandle<R>>;
  }

  private async execCallToolTask<R>(
    server: string,
    def: Tool,
    args: Record<string, unknown>,
    opts: TaskCallOpts,
  ): Promise<TaskHandle<R>> {
    const conn = this.req(server);
    await this.assertTasksCallable(conn);

    const res = await conn.sdk.request(
      {
        method: "tools/call",
        params: { name: def.name, arguments: args, _meta: this.tasksMeta(this.withMeta(conn, opts.context)) },
      },
      CallToolOrTaskResultSchema,
      // Raw request(): the SDK mirrors `x-mcp-header` arguments only inside callTool, so do it here.
      { signal: opts.signal, ...this.defaultRequestOptions, ...(opts.requestOptions ?? {}), ...routingOptions(def.inputSchema, args) },
    ).catch((err) => {
      throw this.seenError(err);
    });

    this.refuseUploadRequest(res, server);
    if (!isTaskShaped(res)) {
      // Server chose synchronous execution — spec says clients MUST handle either.
      const answer = this.seen(res, "call", def.name);
      const syntheticId = `sync-${++this.syncTaskSeq}`;
      const now = new Date().toISOString();
      const snapshot: Task = { taskId: syntheticId, status: "completed", createdAt: now, lastUpdatedAt: now, ttlMs: null };
      this.writeTaskSnapshot(server, snapshot, opts.context);
      return {
        taskId: syntheticId,
        server,
        task: () => this.cache.getSnapshot(this.taskKey(server, syntheticId, opts.context))?.data as Task | undefined,
        subscribe: () => () => {},
        result: () => Promise.resolve(answer as R),
        cancel: () => Promise.resolve(),
      };
    }

    this.writeTaskSnapshot(server, res, opts.context);
    return this.makeTaskHandle<R>(conn, this.seen(res, "task", res.taskId), opts.context);
  }

  private makeTaskHandle<R>(conn: ServerConnection, seed: Task, context?: CallContext): TaskHandle<R> {
    const server = conn.name;
    const key = this.taskKey(server, seed.taskId, context);
    const answered = new Set<string>();
    let loop: Promise<void> | undefined;
    let settled = false;
    let resolveResult!: (r: R) => void;
    let rejectResult!: (e: unknown) => void;
    const result = new Promise<R>((res, rej) => ((resolveResult = res), (rejectResult = rej)));
    result.catch(() => {}); // handle callers may never ask for the result

    const settle = (task: DetailedTask): boolean => {
      if (settled) return true;
      if (task.status === "completed") {
        settled = true;
        try {
          this.refuseUploadRequest(task.result, server);
          resolveResult((task.result ?? {}) as R);
        } catch (err) {
          rejectResult(err);
        }
      } else if (task.status === "failed") {
        settled = true;
        const e = task.error as { message?: string; code?: number; data?: unknown } | undefined;
        rejectResult(new MCPError("protocol", e?.message ?? `task ${task.taskId} failed`, server, e?.code, e?.data));
      } else if (task.status === "cancelled") {
        settled = true;
        rejectResult(new MCPError("cancelled", `task ${task.taskId} was cancelled`, server));
      }
      return settled;
    };

    const answerInputs = async (task: DetailedTask): Promise<void> => {
      if (task.status !== "input_required" || !task.inputRequests) return;
      const handlers = this.serverHandlers.get(server) ?? this.handlers;
      const inputResponses: Record<string, unknown> = {};
      for (const [k, reqObj] of Object.entries(task.inputRequests)) {
        if (answered.has(k)) continue;
        try {
          if (reqObj.method === "elicitation/create" && handlers.elicitation) {
            inputResponses[k] = await handlers.elicitation(reqObj.params as ElicitationRequest);
          } else if (reqObj.method === "sampling/createMessage" && handlers.sampling) {
            inputResponses[k] = await handlers.sampling(reqObj.params);
          } else if (reqObj.method === "roots/list" && handlers.roots) {
            inputResponses[k] = rootsResult(handlers.roots, reqObj.params);
          } else if (reqObj.method === "elicitation/create") {
            inputResponses[k] = { action: "decline" }; // no handler ⇒ decline rather than hang
          } else {
            continue; // unanswerable (no sampling/roots handler) — leave pending
          }
          answered.add(k);
        } catch {
          // Handler rejection (e.g. broker deny) — decline elicitations, skip others.
          if (reqObj.method === "elicitation/create") {
            inputResponses[k] = { action: "decline" };
            answered.add(k);
          }
        }
      }
      if (Object.keys(inputResponses).length) {
        try {
          await conn.sdk.request(
            { method: "tasks/update", params: { taskId: task.taskId, inputResponses } },
            UpdateTaskResultSchema,
          );
        } catch {
          // Failed delivery: un-mark these keys so the next poll retries them
          // (otherwise the handle livelocks on a permanently-pending task).
          for (const k of Object.keys(inputResponses)) answered.delete(k);
        }
      }
    };

    const ensureLoop = (): void => {
      if (loop || settled) return;
      loop = (async () => {
        // Seed status may already be terminal (server settled before answering).
        if (isDetailed(seed) && settle(seed)) return;
        for (;;) {
          let task: DetailedTask;
          try {
            task = await this.fetchTask(conn, seed.taskId, context);
          } catch (err) {
            rejectResult(this.toError(err, server, "protocol"));
            settled = true;
            return;
          }
          if (settle(task)) return;
          await answerInputs(task);
          const beat = task.pollIntervalMs ?? this.taskPollMs;
          await new Promise((r) => setTimeout(r, beat));
        }
      })();
    };

    return {
      taskId: seed.taskId,
      server,
      task: () => this.cache.getSnapshot(key)?.data as Task | undefined,
      subscribe: (fn) => {
        ensureLoop();
        return this.cache.subscribe(key, () => {
          const t = this.cache.getSnapshot(key)?.data as Task | undefined;
          if (t) fn(t);
        });
      },
      result: () => {
        ensureLoop();
        return result;
      },
      cancel: async () => {
        await this.cancelTask(seed.taskId, server, context);
      },
    };
  }

  /** Fetch a task's current status (tasks/get) and refresh the cached snapshot. */
  async getTask(taskId: string, server: string, context?: CallContext): Promise<Task> {
    await this.wake(server);
    const conn = this.req(server);
    await this.assertTasksCallable(conn);
    try {
      return await this.fetchTask(conn, taskId, context);
    } catch (err) {
      throw this.seenError(err);
    }
  }

  /**
   * @deprecated `tasks/list` was removed by the tasks extension redesign
   * (SEP-2663, 2026-07-28) — track task ids from `callToolTask` handles.
   * Always throws.
   */
  async listTasks(server: string): Promise<Task[]> {
    throw new MCPError(
      "protocol",
      "tasks/list was removed by the tasks extension (SEP-2663); track task ids from callToolTask handles",
      server,
    );
  }

  /**
   * Retrieve a task's result.
   *
   * @deprecated `tasks/result` was removed by the tasks extension redesign
   * (SEP-2663) — the result is inlined on the terminal `tasks/get` snapshot.
   * This emulates the old blocking behavior by polling `tasks/get`.
   */
  async getTaskResult<R = unknown>(taskId: string, server: string): Promise<R> {
    await this.wake(server);
    const conn = this.req(server);
    await this.assertTasksCallable(conn);
    for (;;) {
      const task = await this.fetchTask(conn, taskId).catch((err) => {
        throw this.seenError(err);
      });
      if (task.status === "completed") return (task.result ?? {}) as R;
      if (task.status === "failed") {
        const e = task.error as { message?: string; code?: number; data?: unknown } | undefined;
        throw new MCPError("protocol", e?.message ?? `task ${taskId} failed`, server, e?.code, e?.data);
      }
      if (task.status === "cancelled") throw new MCPError("cancelled", `task ${taskId} was cancelled`, server);
      await new Promise((r) => setTimeout(r, task.pollIntervalMs ?? this.taskPollMs));
    }
  }

  /** Cancel a running task (tasks/cancel) and refresh the cached snapshot. */
  async cancelTask(taskId: string, server: string, context?: CallContext): Promise<void> {
    await this.wake(server);
    const conn = this.req(server);
    await this.assertTasksCallable(conn);
    await conn.sdk.request({ method: "tasks/cancel", params: { taskId } }, CancelTaskResultSchema).catch((err) => {
      throw this.seenError(err);
    });
    await this.getTask(taskId, server, context).catch(() => {});
  }

  /**
   * Notify every connected server that the client's roots changed (roots/list_changed).
   *
   * @deprecated Roots are deprecated as of 2026-07-28 (SEP-2577), and the
   * notification does not exist on modern connections (those are skipped;
   * modern-era roots are delivered per multi-round-trip round).
   */
  async notifyRootsChanged(): Promise<void> {
    await Promise.allSettled(
      this.connections()
        .filter((c) => c.era !== "modern")
        .map((c) => c.sdk.sendRootsListChanged()),
    );
  }

  // ── dynamic topology ──────────────────────────────────────────────────────
  /** Add and connect a server at runtime. */
  async addServer(name: string, conf: ConnectionConfig): Promise<void> {
    if (this.conns.has(name)) throw new Error(`server "${name}" already exists`);
    const conn = this.newConnection(name, conf);
    this.conns.set(name, conn);
    await conn.connect();
  }

  /** Disconnect and remove a server at runtime. */
  async removeServer(name: string): Promise<void> {
    const conn = this.conns.get(name);
    if (!conn) return;
    await conn.close();
    this.conns.delete(name);
    this.serverHandlers.delete(name);
    for (const k of [...this.views.keys()]) if (k.startsWith(`${name}\0`)) (this.views.delete(k), this.viewGen.delete(k));
    this.eventViews.delete(name);
    this.cache.markStaleByServer(name);
    this.bumpServerState();
  }

  // ── readOnly tool as a cached query (useToolResult) ──────────────────────
  async queryTool<A extends Record<string, unknown>, R = unknown>(
    name: string,
    args: A,
    opts: QueryToolOpts = {},
  ): Promise<R> {
    if (opts.signal?.aborted) throw abortError(opts.signal);
    await this.wake(this.hint(name, opts.server));
    if (opts.signal?.aborted) throw abortError(opts.signal);
    const { server, def } = this.router.resolveTool(name, opts.server);
    const op: Operation = { kind: "query", peer: server, target: def.name, def, args, context: opts.context, state: {} };
    return this.run(op, (o) => this.execQuery<R>(server, def, o.args as A, { ...opts, context: o.context })) as Promise<R>;
  }

  private execQuery<R = unknown>(server: string, def: Tool, args: Record<string, unknown>, opts: QueryToolOpts): Promise<R> {
    const conn = this.req(server);
    const key = { kind: "toolResult", server, tool: def.name, argsHash: argsHash(args), partition: opts.context?.partition } as const;

    const existing = this.cache.inflight(key);
    if (existing) return this.waitOn(existing as Promise<R>, opts.signal);

    this.cache.setFetching(key);
    const abort = new AbortController();
    const p = (async () => {
      try {
        const fromL2 = await this.l2ReadThrough(key);
        if (fromL2) return fromL2.data as R;
        const meta = this.withMeta(conn, opts.context);
        const raw = (await this.withRetry(() =>
          conn.sdk.callTool({ name: def.name, arguments: args, ...(meta ? { _meta: meta } : {}) }, {
            signal: abort.signal,
            toolDefinition: def,
            ...this.defaultRequestOptions, ...(opts.requestOptions ?? {}),
          }),
        )) as R;
        this.refuseUploadRequest(raw, server);
        const result = this.seen(raw, "query", def.name);
        const extra = typeof opts.providesTags === "function" ? opts.providesTags(result) : opts.providesTags ?? [];
        const tags = [serverTag(server), ...extra];
        const scope = cacheScope(raw);
        this.cache.write(key, result, { gcTime: opts.gcTime, staleTime: capStaleByDownloads(raw, cacheTtl(raw)), tags, scope });
        // Expiring download URLs stay out of the shared (cross-instance) store.
        if (downloadsOf(raw).length === 0) this.l2WriteThrough(key, result, tags, scope);
        return result;
      } catch (err) {
        if (abort.signal.aborted) {
          // Cancelled (every waiter left): not a server error, so don't poison the entry.
          // Keep any prior data; an entry with nothing to show is dropped.
          if (this.cache.getSnapshot(key)?.status === "fetching") this.cache.remove(key);
        } else {
          this.cache.setError(key, this.toError(err, server, "protocol"));
        }
        throw this.seenError(err);
      } finally {
        this.cache.setInflight(key, undefined);
      }
    })();
    this.cache.setInflight(key, p, abort);
    this.waiters.set(p, { count: 0, abort });
    return this.waitOn(p, opts.signal);
  }

  /** Waiter bookkeeping for ref-counted cancellation of shared in-flight queries. */
  private waiters = new WeakMap<Promise<unknown>, { count: number; abort?: AbortController }>();

  private waitOn<R>(p: Promise<R>, signal?: AbortSignal): Promise<R> {
    let w = this.waiters.get(p);
    if (!w) {
      w = { count: 0 };
      this.waiters.set(p, w);
    }
    w.count++;
    if (!signal) return p; // a signal-less waiter holds the request open until it settles
    const state = w;
    return new Promise<R>((resolve, reject) => {
      const onAbort = () => {
        if (--state.count === 0) state.abort?.abort();
        reject(abortError(signal));
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      p.then(
        (v) => (signal.removeEventListener("abort", onAbort), resolve(v)),
        (e) => (signal.removeEventListener("abort", onAbort), reject(e)),
      );
    });
  }

  async getPrompt(name: string, args: Record<string, unknown>, server?: string, opts: { context?: CallContext; interaction?: ToolInteraction } = {}) {
    await this.wake(server);
    // Prompts have their own registry — route by which server offers the prompt, not by tool.
    const s = server ?? this.connections().find((c) => c.prompts.has(name))?.name;
    if (!s) throw new Error(`No connected server offers prompt "${name}"`);
    const conn = this.req(s);
    const op: Operation = { kind: "prompt", peer: s, target: name, method: "prompts/get", args, context: opts.context, interaction: opts.interaction, state: {} };
    return this.run(op, async (o) => {
      // MCP prompt arguments are string-valued; coerce so callers can pass numbers/bools.
      const stringArgs = Object.fromEntries(Object.entries(o.args ?? {}).map(([k, v]) => [k, String(v)]));
      const meta = this.withMeta(conn, o.context);
      try {
        const raw = await conn.sdk.getPrompt(
          { name, arguments: stringArgs, ...(meta ? { _meta: meta } : {}), ...mrtrParams(opts.interaction) } as never,
          opts.interaction ? ({ allowInputRequired: true } as never) : undefined,
        );
        return this.seen(raw, "prompt", name);
      } catch (err) {
        throw this.seenError(err);
      }
    }) as ReturnType<ServerConnection["sdk"]["getPrompt"]>;
  }

  // ── internals ──────────────────────────────────────────────────────────
  /**
   * Ref-counted protocol subscriptions driven by cache subscriber count:
   * legacy era = `resources/subscribe`/`unsubscribe`; modern era = the observed
   * set feeds the connection's `subscriptions/listen` filter (SEP-2575).
   */
  private async maybeProtocolSubscribe(key: CacheKey, want: boolean): Promise<void> {
    if (key.kind !== "resource") return;
    const { server, uri } = key;
    const conn = this.conns.get(server);
    if (!conn?.supports("resources.subscribe")) return;
    if (conn.era === "modern") {
      this.cache.setProtocolSubscribed(key, want);
      const observed = new Set<string>();
      for (const e of this.cache.entriesForDevtools()) {
        if (e.protocolSubscribed && e.cacheKey.kind === "resource" && e.cacheKey.server === server) {
          observed.add(e.cacheKey.uri);
        }
      }
      conn.listen.setObserved(observed);
      return;
    }
    if (want) {
      await conn.sdk.subscribeResource({ uri }).catch(() => {});
      this.cache.setProtocolSubscribed(key, true);
    } else {
      await conn.sdk.unsubscribeResource({ uri }).catch(() => {});
      this.cache.setProtocolSubscribed(key, false);
    }
  }

  private req(server: string): ServerConnection {
    const c = this.conns.get(server);
    if (!c) {
      // One message shape for every method that takes a server name (list*, ping, complete, ...).
      const known = [...this.conns.keys()].join(", ") || "(none)";
      throw new MCPError("protocol", `unknown server "${server}"; configured: ${known}`, server);
    }
    return c;
  }

  /** Retry a read up to `retry` times (no backoff state needed — reads are idempotent). */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.retryCount; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  }

  /** An SDK error as an MCPError, as `answerFilter` leaves it. */
  private toError(err: unknown, server: string, kind: MCPError["kind"]): MCPError {
    if (err instanceof MCPError) return err; // don't re-wrap (scoped/idempotent paths)
    return this.seenError(this.mapError(err, server, kind));
  }

  private mapError(err: unknown, server: string, kind: MCPError["kind"]): MCPError {
    // v2 SDK-local errors (string SdkErrorCode). Brand-based hasInstance makes
    // this safe across package copies (client + server in one process).
    if (err instanceof SdkError) {
      const message = err.message;
      // v2 wraps a caller abort as SdkError(RequestTimeout) with the AbortError
      // message — classify by cause, not code, so aborts stay "cancelled".
      const aborted = /\babort(ed)?\b|\bcancell?ed\b/i.test(message);
      const kindFor: MCPError["kind"] = aborted
        ? "cancelled"
        : err.code === SdkErrorCode.RequestTimeout
          ? "timeout"
          : err.code === SdkErrorCode.ConnectionClosed ||
              err.code === SdkErrorCode.NotConnected ||
              err.code === SdkErrorCode.SendFailed ||
              err instanceof SdkHttpError ||
              err.code === SdkErrorCode.EraNegotiationFailed
            ? "transport"
            : "protocol";
      const out = new MCPError(kindFor, message, server, undefined, {
        sdkCode: err.code,
        ...(err instanceof SdkHttpError ? { status: err.status } : {}),
        ...(err.data !== undefined ? { cause: err.data } : {}),
      });
      if (err.stack) out.stack = err.stack;
      return out;
    }

    // Wire-level JSON-RPC errors: numeric codes. -32602-with-uri (2026-07-28)
    // and legacy -32002 are both resource-not-found.
    if (err instanceof ProtocolError) {
      const uri =
        err instanceof ResourceNotFoundError
          ? err.uri
          : err.code === -32002
            ? ((err.data as { uri?: string } | undefined)?.uri ?? undefined)
            : undefined;
      const out = new MCPError(kind, err.message, server, err.code, err.data, uri);
      if (err.stack) out.stack = err.stack;
      return out;
    }

    const e = err as { message?: string; code?: number; data?: unknown; name?: string };
    const message = e?.message ?? String(err);
    // Classify aborts as "cancelled" — callers gate retry/toast logic on the kind.
    const resolved: MCPError["kind"] =
      e?.name === "AbortError" || /\babort(ed)?\b|\bcancell?ed\b/i.test(message) ? "cancelled" : kind;
    const out = new MCPError(resolved, message, server, e?.code, e?.data);
    if (err instanceof Error && err.stack) out.stack = err.stack;
    return out;
  }
}

/** A Task carrying detail fields (inputRequests/result/error) — i.e. from tasks/get. */
function isDetailed(task: Task): task is DetailedTask {
  return "result" in task || "error" in task || "inputRequests" in task || TERMINAL_STATUSES.includes(task.status);
}
