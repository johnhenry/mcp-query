// Events extension (`io.modelcontextprotocol/events`, SEP-3415) — the client side.
//
//   - `list()`   `events/list`, cached under the SEP-2549 ttl/scope helpers, per server and per
//                `client.scope()` partition; invalidated by `notifications/events/list_changed`.
//   - `open()`   an {@link EventSubscription}: a poll loop over `events/poll` that resumes from the
//                last cursor (also across a reconnect), honours the server's `nextPollMs` / `hasMore`
//                (with a floor), dedupes on `eventId`, and reports `truncated: true` as an explicit
//                gap in its snapshot instead of swallowing it, and a malformed event as a
//                rejection. With `mode: "stream"` the same
//                subscription is fed by push (`events/stream`) through the MCP SDK's own Events
//                runtime (SDK >= 2.6.0, opt-in via `MCPClientConfig.eventsSdk`, see eventsSdk.ts); with
//                `mode: "webhook"` by signed POSTs to the app's own callback URL, on the same runtime.
//
// Every wire call (the list, each poll, opening a stream) and every pushed event is a
// `kind: "event"` operation through the interceptor chain (see MCPClient), so a gateway sees and
// can veto/redact each batch.
//
// Event payloads are untrusted data (spec "Security Considerations"): treat `data` like a tool result before it reaches a model.

import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/client";
import type { MCPCache } from "./cache.js";
import type { CallContext } from "./client.js";
import { cacheScope, cacheTtl, type ServerConnection } from "./connection.js";
import {
  EVENTS_EXT,
  ListEventsResultSchema,
  PollEventsEnvelopeSchema,
  TERMINAL_EVENT_CODES,
  EVENTS_ERROR,
  EventOccurrenceSchema,
  type EventOccurrence,
  type EventType,
  type PollEventsResult,
} from "./eventsExt.js";
import { sdkSupportsEventMethods } from "./eventsProbe.js";
import { eventsSdkNotConfigured, eventsSdkUnavailable, type SdkDeliveryStatus, type SdkEventSubscription } from "./eventsSdk.js";
import type { Operation } from "./interceptors.js";
import type { CacheKey } from "./keys.js";
import { serverTag, type Tag } from "./tags.js";
import { refusingInput } from "./interaction.js";
import { MCPError } from "./types.js";
import { HEADER_MISMATCH, paramHeadersFor } from "./routingHeaders.js";

export { EVENTS_EXT };
export type { EventOccurrence, EventType };

/** Tag carried by every cached event-type listing of `server`; invalidated by `notifications/events/list_changed`. */
export const eventsTag = (server: string): Tag => `events:${server}`;

// ── public types ─────────────────────────────────────────────────────────────

/** An event type, tagged with the server that offers it. */
export interface ServerEventType extends EventType {
  server: string;
}

export interface ListEventsOpts {
  /** Override the freshness window (ms); default is the server's `ttlMs`, else the cache default. */
  staleTime?: number;
  /** Bypass the cache and re-fetch. */
  force?: boolean;
  signal?: AbortSignal;
  /** `partition` namespaces the cache (use `client.scope({ partition })`). */
  context?: CallContext;
  /**
   * True for a server whose request for input (`input_required`) must be refused with -32003 instead of answered by
   * this client's own handlers. A gateway sets it from its `interactions` mode.
   */
  refuseInput?: (server: string) => boolean;
  /** With no `server`: called when one server's listing fails (that server is skipped). */
  onError?: (server: string, error: MCPError) => void;
}

/** Why a subscription reports a gap. The wire does not distinguish causes (spec "Gaps and truncated"). */
export interface EventGap {
  /** `Date.now()` when it was reported (for polling: when that poll returned). */
  at: number;
  /** The cursor the client supplied; events after it may have been skipped. */
  previousCursor: string | null;
  /**
   * The fresh cursor the server resumed from. `null`: there was nothing to resume from, because a push type has no
   * replay or because the server refused the old cursor after changing the event type's schema.
   */
  cursor: string | null;
  reason: "truncated";
}

/** An entry of a poll's `events` that is not an event and was not handed to the app. Carries nothing the server sent but the id. */
export interface EventRejection {
  /** `Date.now()` when it was rejected. */
  at: number;
  /** The event's id, when it had a usable one. */
  eventId?: string;
  reason: "malformed";
  /** Which fields of the event are missing or have the wrong type. */
  message: string;
}

export type EventsStatus =
  /** Created; first poll not answered yet. */
  | "starting"
  /** The last poll succeeded. */
  | "live"
  /** The last poll failed transiently (retrying from the last cursor), or it was opened during a reconnect and waits for it. */
  | "reconnecting"
  /** Ended by the server or an interceptor (not found, forbidden, denied, ...); see `error`. */
  | "error"
  /** Closed by `close()`, the abort signal, or the client shutting down. */
  | "closed";

/** Immutable view of a subscription; a new object is produced on every change (useSyncExternalStore-safe). */
export interface EventsSnapshot {
  server: string;
  name: string;
  status: EventsStatus;
  /** Delivered events, oldest first, deduped on `eventId`, capped to the newest `maxBuffer`. */
  events: readonly EventOccurrence[];
  /** Number of events delivered so far (not capped; `events.length` is). */
  delivered: number;
  /**
   * The resume position: pass it as `cursor` next time. `null` = none (no replay, or not yet known). It covers every
   * event taken in so far, also those of a batch that `close()` cut short: to resume without skipping those, persist
   * what `onCursor` gave you instead.
   */
  cursor: string | null;
  /** The gaps the server reported (`truncated: true`), oldest first, capped to the newest 100. */
  gaps: readonly EventGap[];
  /** True once any gap was reported. Re-read authoritative state with tools if it matters. */
  truncated: boolean;
  /** Number of malformed events so far, which were not delivered (a repeated `eventId` counts once). */
  rejected: number;
  /** Those events, without their payload, oldest first, capped to the newest 100. */
  rejections: readonly EventRejection[];
  /** The server's last suggested poll interval (ms). */
  nextPollMs?: number;
  /** `Date.now()` of the last successful poll; for push and webhook, of the subscription opening or the last delivered event. */
  lastPollAt?: number;
  /** Webhook only: delivery health as the server reported it when the subscription was last refreshed. */
  deliveryStatus?: SdkDeliveryStatus;
  /** Set when `status` is `"error"`, and carries the last transient failure while `"reconnecting"`. */
  error?: MCPError;
}

export interface EventsOpts {
  /**
   * `"poll"` (default), or `"stream"`: push delivery over `events/stream`, on the MCP SDK's own Events
   * runtime. `"stream"` needs `MCPClientConfig.eventsSdk` (SDK >= 2.6.0) and an event type that offers
   * `push`; without `eventsSdk` it throws an `MCPError`. It never falls back to polling by itself.
   * `maxEvents`, `pollFloorMs` and `fallbackPollMs` apply to polling only.
   *
   * `"webhook"`: the server POSTs signed events to this process (`events/subscribe`), for a backend with a public
   * https address. Needs `eventsSdk`, the connection's `eventsWebhook: { url }`, and
   * `createEventWebhookHandler` (from `@johnhenry/mcp-query/server`) mounted at that URL.
   */
  mode?: "poll" | "stream" | "webhook";
  /** Resume from this position (a cursor you persisted); `null`/absent = start from now. */
  cursor?: string | null;
  /** Ends the subscription when aborted. */
  signal?: AbortSignal;
  /** Bound replay on resume: the server starts from the later of `cursor` and `now - maxAgeMs`. Ignored by servers for a null cursor. */
  maxAgeMs?: number;
  /** Cap the events per poll; the server answers `hasMore: true` for the rest. */
  maxEvents?: number;
  /** Floor for the wait between polls (ms), so a misbehaving server cannot induce a tight loop. Default 1000 (the spec's). */
  pollFloorMs?: number;
  /** Wait between polls when the server sent no `nextPollMs` (ms). Client-chosen; default 5000. */
  fallbackPollMs?: number;
  /** Events kept in `snapshot.events`. Default 500. */
  maxBuffer?: number;
  /** `eventId`s remembered for dedupe. Default 2000. */
  dedupeWindow?: number;
  /** Backoff after a transient failure: `base * 2^n`, capped at `max` (ms). Default 500 / 30000. */
  retry?: { baseMs?: number; maxMs?: number };
  /** Called for each new (deduped) event, in the order of arrival, until the subscription is closed. Throwing is caught and logged. */
  onEvent?: (event: EventOccurrence) => void;
  /**
   * Called for each malformed event a poll returned. It is not delivered; the events around it are. When the
   * subscription is closed in a callback of the same poll, it is still called if `onCursor` is.
   */
  onRejected?: (rejection: EventRejection) => void;
  /** Called when a poll reports `truncated: true`. */
  onGap?: (gap: EventGap) => void;
  /**
   * Called whenever the resume cursor changes: persist it durably to resume after a restart. Called once
   * `onEvent` was called for every event it covers (one that threw included), so a crash in between replays them, and
   * after `onGap` and `onRejected` of the same poll. Not called if the subscription was closed before that; closing it
   * in the poll's last `onEvent` (or in `onGap` or `onRejected` with no event left) still gives the cursor. If it throws,
   * it is not called again until the cursor next changes.
   */
  onCursor?: (cursor: string | null) => void;
  /**
   * `partition` namespaces the type-listing cache; `meta` rides on every request's `_meta`
   * (not on `events/stream` itself: the SDK's runtime takes no `_meta`; interceptors still see it).
   */
  context?: CallContext;
}

/**
 * A live subscription to one event type with one set of arguments. `subscribe` / `getSnapshot` are
 * `useSyncExternalStore`-shaped. Created by `client.events(...)`, started immediately, ended by `close()`.
 */
export interface EventSubscription {
  readonly server: string;
  readonly name: string;
  subscribe(listener: () => void): () => void;
  getSnapshot(): EventsSnapshot;
  /** Poll (or, for push, reconnect) now instead of waiting out the interval (no-op while a poll is in flight, a stream is open, or once ended). */
  refresh(): void;
  /** Stop polling, or end the stream. Idempotent. */
  close(): void;
  /** Settles when the subscription has ended (closed or terminal error); never rejects. */
  readonly done: Promise<void>;
}

// ── the controller ───────────────────────────────────────────────────────────

/** What the controller needs from MCPClient (closures over its private members). */
export interface EventsHost {
  cache: MCPCache;
  connection(server: string): ServerConnection | undefined;
  connections(): ServerConnection[];
  /** Wake a possibly lazy server. */
  wake(server: string): Promise<void>;
  /** MCPClient's SDK-error -> MCPError mapping. */
  toError(err: unknown, server: string): MCPError;
  /** Run a `kind: "event"` operation through the interceptor chain. */
  run(op: Operation, exec: (op: Operation) => Promise<unknown>): Promise<unknown>;
  /** `client.listEvents(server, opts)`: the cached listing, run through the interceptor chain as a `kind: "event"` operation. */
  listTypes(server: string, opts?: ListEventsOpts): Promise<ServerEventType[]>;
  /** What of a listing is cached and handed out (`MCPClientConfig.answerFilter`). */
  seenList(types: ServerEventType[]): ServerEventType[];
  /** `MCPClientConfig.eventsSdk` is set, so `mode: "stream"` may be tried. */
  streamEnabled: boolean;
  /** Request `_meta` from a CallContext (caller meta, log level). */
  meta(conn: ServerConnection, context?: CallContext): Record<string, unknown> | undefined;
}

type Cacheable = { ttlMs?: number; cacheScope?: "public" | "private" };

const MAX_LIST_PAGES = 100;
/** Gaps and rejections kept in a snapshot. */
const MAX_REPORTS = 100;
/** `setTimeout` fires at once for anything longer, which would turn a huge `nextPollMs` into a tight loop. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Back-to-back `hasMore` polls that bring no event before the poll floor applies again. */
const MAX_EMPTY_DRAINS = 100;
/** How often an open stream's position is copied from the SDK (heartbeats move it between events). */
const CURSOR_SYNC_MS = 1000;

/** `AbortSignal` plus the `Mcp-Param-*` headers an `events/*` request owes its server (SEP-3415). */
function requestOptions(signal: AbortSignal | undefined, inputSchema: unknown, args: unknown): { signal?: AbortSignal; headers?: Record<string, string> } | undefined {
  const headers = inputSchema === undefined ? {} : paramHeadersFor(inputSchema, args);
  const out = { ...(signal ? { signal } : {}), ...(Object.keys(headers).length ? { headers } : {}) };
  return Object.keys(out).length ? out : undefined;
}

export class EventsController {
  private readonly active = new Set<EventSubscription>();

  constructor(private readonly host: EventsHost) {}

  /** `events/list` for one server, cached. (The union over servers is assembled by MCPClient so each server is its own chain operation.) */
  async list(server: string, opts: ListEventsOpts = {}): Promise<ServerEventType[]> {
    const key = this.listKey(server, opts.context);
    const hit = this.fresh<ServerEventType[]>(key, opts);
    if (hit) return hit;
    return this.dedupe(key, async () => {
      // Inside the dedupe so "no such server / no extension / wrong era" lands on the cache entry (hooks show it).
      const conn = await this.ready(server);
      const events: EventType[] = [];
      let cursor: string | undefined;
      let last: Cacheable = {};
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const res = await this.request(
          conn,
          "events/list",
          cursor ? { cursor } : {},
          ListEventsResultSchema,
          opts.context,
          opts.signal,
          undefined,
          opts.refuseInput?.(server),
        );
        events.push(...res.events);
        last = res as Cacheable;
        cursor = res.nextCursor;
        if (!cursor) break;
      }
      const tagged = this.host.seenList(events.map((e) => ({ ...e, server })));
      this.host.cache.write(key, tagged, {
        staleTime: opts.staleTime ?? cacheTtl(last),
        tags: [serverTag(server), eventsTag(server)],
        scope: cacheScope(last),
      });
      return tagged;
    });
  }

  /** Mark every cached event-type listing of `server` stale (`notifications/events/list_changed`). */
  invalidate(server: string): void {
    this.host.cache.invalidateTags([eventsTag(server)], false);
  }

  /** The cache key of `server`'s listing (hooks read it). */
  listKey(server: string, context?: CallContext): CacheKey {
    return { kind: "eventList", server, partition: context?.partition };
  }

  /** Start a subscription. Throws synchronously on a programmer error (unknown server, unsupported or unconfigured mode). */
  open(server: string, name: string, input: Record<string, unknown>, opts: EventsOpts = {}): EventSubscription {
    const mode = opts.mode ?? "poll";
    if (mode !== "poll" && mode !== "stream" && mode !== "webhook") {
      throw new MCPError("protocol", `unknown events mode ${JSON.stringify(mode)} (expected "poll", "stream" or "webhook")`, server);
    }
    if (mode !== "poll" && !this.host.streamEnabled) throw eventsSdkNotConfigured(server, mode);
    const conn = this.host.connection(server);
    if (!conn) {
      const known = this.host.connections().map((c) => c.name).join(", ") || "(none)";
      throw new MCPError("protocol", `unknown server "${server}"; configured: ${known}`, server);
    }
    if (mode === "webhook" && !conn.eventsWebhook) {
      throw new MCPError("protocol", `events mode "webhook" needs \`eventsWebhook: { url }\` in the connection config of "${server}"`, server);
    }
    const Subscription = mode === "poll" ? PollSubscription : mode === "stream" ? StreamSubscription : WebhookSubscription;
    const sub = new Subscription(this, this.host, server, name, input, opts);
    this.active.add(sub);
    void sub.done.then(() => this.active.delete(sub));
    return sub;
  }

  /** End every live subscription (client close / drain). */
  closeAll(): void {
    for (const s of [...this.active]) s.close();
  }

  // ── used by the subscriptions ───────────────────────────────────────────────

  /** Resolve the connection and check the extension can be used on it; throws an MCPError that says why not. */
  async ready(server: string): Promise<ServerConnection> {
    await this.host.wake(server);
    const conn = this.host.connection(server);
    if (!conn) {
      const known = this.host.connections().map((c) => c.name).join(", ") || "(none)";
      throw new MCPError("protocol", `unknown server "${server}"; configured: ${known}`, server);
    }
    await this.assertCallable(conn);
    return conn;
  }

  async assertCallable(conn: ServerConnection): Promise<void> {
    if (!conn.supports("events")) {
      throw new MCPError(
        "protocol",
        `server "${conn.name}" does not advertise the events extension (capabilities.extensions["${EVENTS_EXT}"])`,
        conn.name,
      );
    }
    if (conn.era !== "modern") {
      throw new MCPError(
        "protocol",
        `events need a 2026-07-28 connection (the extension requires protocol 2026-07-28 or later); "${conn.name}" negotiated the 2025 era. ` +
          `Configure versions/versionNegotiation to allow 2026-07-28 for this server.`,
        conn.name,
      );
    }
    if (!(await sdkSupportsEventMethods(conn.sdk))) {
      throw new MCPError(
        "protocol",
        `events are not callable on a 2026-07-28 connection with the installed @modelcontextprotocol/client: ` +
          `it blocks ${EVENTS_EXT} requests (events/*) on that protocol version. Upgrade @modelcontextprotocol/client.`,
        conn.name,
      );
    }
  }

  /** One `events/*` request, declaring the extension in this request's client capabilities. */
  request<S extends { parse(v: unknown): unknown }>(
    conn: ServerConnection,
    method: string,
    params: Record<string, unknown>,
    schema: S,
    context?: CallContext,
    signal?: AbortSignal,
    /** The event type's `inputSchema`: its `x-mcp-header` annotations become `Mcp-Param-*` request headers (SEP-3415 / SEP-2243). */
    inputSchema?: unknown,
    refuseInput?: boolean,
  ): Promise<ReturnType<S["parse"]>> {
    const meta = {
      ...(this.host.meta(conn, context) ?? {}),
      // The envelope's capabilities are replaced as a whole, so carry the client's own plus the extension.
      [CLIENT_CAPABILITIES_META_KEY]: conn.clientCapabilitiesWith(EVENTS_EXT),
    };
    return (refuseInput ? refusingInput(conn.sdk, conn.name) : conn.sdk)
      .request({ method, params: { ...params, _meta: meta } } as never, schema as never, requestOptions(signal, inputSchema, params.arguments))
      .catch((err: unknown) => {
        throw this.host.toError(err, conn.name);
      }) as Promise<ReturnType<S["parse"]>>;
  }

  // ── cache plumbing (same shape as the skills controller) ───────────────────

  private fresh<T>(key: CacheKey, opts: { force?: boolean }): T | undefined {
    if (opts.force) return undefined;
    const snap = this.host.cache.getSnapshot(key);
    if (snap?.status === "success" && !this.host.cache.isStale(key)) return snap.data as T;
    return undefined;
  }

  private dedupe<T>(key: CacheKey, run: () => Promise<T>): Promise<T> {
    const existing = this.host.cache.inflight(key) as Promise<T> | undefined;
    if (existing) return existing;
    const server = key.server;
    this.host.cache.setFetching(key);
    const p = (async () => {
      try {
        return await run();
      } catch (err) {
        const mapped = err instanceof MCPError ? err : this.host.toError(err, server);
        this.host.cache.setError(key, mapped);
        throw mapped;
      } finally {
        this.host.cache.setInflight(key, undefined);
      }
    })();
    this.host.cache.setInflight(key, p);
    return p;
  }
}

// ── subscriptions ────────────────────────────────────────────────────────────

/**
 * What both delivery modes share: preflight, the retry loop, cursor, dedupe, gaps and the snapshot.
 * A mode supplies `step()`: exchange with the server, `ingest()` what came back, and say how long to
 * wait before the next step.
 */
abstract class BaseSubscription implements EventSubscription {
  readonly done: Promise<void>;

  protected snap: EventsSnapshot;
  private readonly listeners = new Set<() => void>();
  protected readonly ac = new AbortController();
  protected cursor: string | null;
  private readonly seen = new Set<string>();
  protected failures = 0;
  private wake?: () => void;
  private sleeping?: ReturnType<typeof setTimeout>;
  protected ended = false;
  protected readonly floorMs: number;
  protected readonly fallbackMs: number;
  private readonly maxBuffer: number;
  private readonly dedupeWindow: number;
  /** Ids of malformed events already reported (same window as `seen`). */
  private readonly seenRejected = new Set<string>();
  /** `events/list` must be re-read before the next exchange. */
  private typeStale = false;
  /** Consecutive `schema_changed` answers. */
  protected schemaChanges = 0;
  protected readonly retryBase: number;
  protected readonly retryMax: number;

  /** The delivery mode the event type must offer. */
  protected abstract readonly delivery: "poll" | "push" | "webhook";
  protected abstract step(): Promise<number>;

  constructor(
    protected readonly controller: EventsController,
    protected readonly host: EventsHost,
    readonly server: string,
    readonly name: string,
    protected readonly input: Record<string, unknown>,
    protected readonly opts: EventsOpts,
  ) {
    this.cursor = opts.cursor ?? null;
    this.floorMs = opts.pollFloorMs ?? 1000;
    this.fallbackMs = opts.fallbackPollMs ?? 5000;
    this.maxBuffer = Math.max(1, opts.maxBuffer ?? 500);
    this.dedupeWindow = Math.max(1, opts.dedupeWindow ?? 2000);
    this.retryBase = opts.retry?.baseMs ?? 500;
    this.retryMax = opts.retry?.maxMs ?? 30_000;
    this.snap = {
      server,
      name,
      status: "starting",
      events: [],
      delivered: 0,
      cursor: this.cursor,
      gaps: [],
      truncated: false,
      rejected: 0,
      rejections: [],
    };
    if (opts.signal) {
      if (opts.signal.aborted) this.end("closed");
      else opts.signal.addEventListener("abort", () => this.close(), { once: true, signal: this.ac.signal });
    }
    this.done = this.ended ? Promise.resolve() : this.run();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): EventsSnapshot => this.snap;

  refresh(): void {
    this.wake?.();
  }

  close(): void {
    this.end("closed");
  }

  // ── the loop ───────────────────────────────────────────────────────────────

  private async run(): Promise<void> {
    try {
      await this.start();
      while (!this.ended) {
        let waitMs: number;
        try {
          if (this.typeStale) await this.relist();
          if (this.ended) break;
          waitMs = await this.step();
          this.failures = 0;
          this.relisted = false;
          this.schemaChanges = 0;
        } catch (err) {
          if (this.ended) break;
          const e = err instanceof MCPError ? err : this.host.toError(err, this.server);
          if (e.kind === "cancelled" && this.ac.signal.aborted) break;
          // Spec (SEP-3415): on HeaderMismatch re-read events/list, then retry with the headers the current inputSchema calls for.
          if (e.code === HEADER_MISMATCH && !this.relisted) {
            this.relisted = true;
            this.typeStale = true;
            continue;
          }
          // Spec: the type's schema changed in place. Re-read it and resubscribe; if the cursor itself is what the
          // server refuses (it may encode the schema), start from now and say that events may be missing.
          if (e.code === EVENTS_ERROR.Unsupported && (e.data as { reason?: unknown } | undefined)?.reason === "schema_changed" && this.schemaChanges < 2) {
            if (this.schemaChanges++ === 0) {
              this.typeStale = true;
              continue;
            }
            if (this.cursor !== null) {
              this.gap(null);
              this.cursor = null;
              this.patch({ cursor: null });
              continue;
            }
          }
          if (this.isTerminal(e)) {
            this.end("error", e);
            break;
          }
          this.patch({ status: "reconnecting", error: e });
          waitMs = this.backoff();
        }
        if (this.ended) break;
        await this.sleep(waitMs);
      }
    } catch (err) {
      // preflight (or anything unexpected) failed for good.
      if (!this.ended) this.end("error", err instanceof MCPError ? err : this.host.toError(err, this.server));
    }
  }

  /** `preflight()`, waiting out a reconnect: while one is going on nothing can be asked, and nothing it answers would be true. */
  private async start(): Promise<void> {
    while (!this.ended) {
      let error: MCPError | undefined;
      if (this.reconnecting()) {
        error = new MCPError("transport", `server "${this.server}" is reconnecting`, this.server);
      } else {
        try {
          await this.preflight();
          this.failures = 0;
          return;
        } catch (err) {
          error = err instanceof MCPError ? err : this.host.toError(err, this.server);
          // The connection dropped meanwhile. Anything else is an answer, and final.
          if (this.isTerminal(error) || !this.reconnecting()) throw error;
        }
      }
      if (this.ended) return;
      this.patch({ status: "reconnecting", error });
      await this.sleep(this.backoff());
    }
  }

  /** The connection is between two SDK clients. A lazy one is not waited for: using it connects it. */
  private reconnecting(): boolean {
    const conn = this.host.connection(this.server);
    return conn !== undefined && !conn.isLazy && conn.state === "reconnecting";
  }

  /** The event type's `inputSchema` as last listed, for `Mcp-Param-*` headers. */
  protected inputSchema: unknown;
  /** One re-list per failure streak after a HeaderMismatch. */
  protected relisted = false;

  /** Check the extension is usable and the event type is offered with this delivery mode. */
  protected async preflight(): Promise<void> {
    await this.controller.ready(this.server);
    const find = (types: ServerEventType[]) => types.find((t) => t.name === this.name);
    // Through the chain (client.listEvents), without this subscription's signal: closing it must not
    // leave a "cancelled" error on the shared cache entry.
    let type = find(await this.host.listTypes(this.server, { context: this.opts.context }));
    // The cached listing may predate a dynamic registration: look once more before giving up.
    type ??= find(await this.host.listTypes(this.server, { context: this.opts.context, force: true }));
    if (!type) {
      throw new MCPError("protocol", `server "${this.server}" offers no event type "${this.name}"`, this.server, EVENTS_ERROR.NotFound, {
        kind: "event",
      });
    }
    this.inputSchema = type.inputSchema;
    if (type.delivery.length > 0 && !type.delivery.includes(this.delivery)) {
      throw this.notOffered(type.delivery);
    }
  }

  /** Re-read the event type. If the listing fails, or no longer has it, keep what is known: the next exchange says what is wrong. */
  private async relist(): Promise<void> {
    this.typeStale = false;
    const types = await this.host.listTypes(this.server, { context: this.opts.context, force: true }).catch(() => [] as ServerEventType[]);
    const type = types.find((t) => t.name === this.name);
    if (type) this.inputSchema = type.inputSchema;
  }

  /** Take one batch: dedupe, buffer, advance the cursor, report a gap, call back. `sent` is the cursor it was asked from. Returns the number of new events. */
  protected ingest(res: PollEventsResult, sent: string | null, unread: readonly EventRejection[] = []): number {
    // Spec: an absent cursor is `null` (no replay): nothing to persist, always poll from now.
    const next = res.cursor ?? null;
    const fresh: EventOccurrence[] = [];
    for (const ev of res.events ?? []) {
      if (this.seen.has(ev.eventId)) continue;
      this.seen.add(ev.eventId);
      fresh.push(ev);
    }
    while (this.seen.size > this.dedupeWindow) this.seen.delete(this.seen.values().next().value as string);
    const rejected = unread.filter(({ eventId: id }) => id === undefined || (!this.seenRejected.has(id) && this.seenRejected.add(id)));
    while (this.seenRejected.size > this.dedupeWindow) this.seenRejected.delete(this.seenRejected.values().next().value as string);

    // Spec: `truncated` means nothing for a type without replay (there is no position to have moved past).
    const gap: EventGap | undefined =
      res.truncated === true && (sent !== null || next !== null) ? { at: Date.now(), previousCursor: sent, cursor: next, reason: "truncated" } : undefined;
    const buffered = fresh.length ? [...this.snap.events, ...fresh].slice(-this.maxBuffer) : this.snap.events;
    this.cursor = next;
    this.patch({
      status: "live",
      events: buffered,
      delivered: this.snap.delivered + fresh.length,
      cursor: next,
      ...(gap ? { gaps: [...this.snap.gaps, gap].slice(-MAX_REPORTS), truncated: true } : {}),
      ...(rejected.length
        ? { rejected: this.snap.rejected + rejected.length, rejections: [...this.snap.rejections, ...rejected].slice(-MAX_REPORTS) }
        : {}),
      nextPollMs: res.nextPollMs,
      lastPollAt: Date.now(),
      error: undefined,
    });
    // The cursor comes last, and only if everything it covers was reported: the gap, every event, every rejection.
    // A listener (in `patch`) or a callback may close the subscription. Closed before anything was reported: nothing
    // is. Closed with events left: they are not handed out, and neither is the cursor. Closed after that: the
    // batch is finished, so an app that closes in a callback still gets on.
    let begun = false;
    if (gap && !this.ended) {
      begun = true;
      this.safely(() => this.opts.onGap?.(gap), "onGap");
    }
    let handedOut = 0;
    for (const ev of fresh) {
      if (this.ended) break;
      this.safely(() => this.opts.onEvent?.(ev), "onEvent");
      handedOut++;
    }
    if (handedOut === fresh.length && (begun || handedOut > 0 || !this.ended)) {
      for (const r of rejected) this.safely(() => this.opts.onRejected?.(r), "onRejected");
      if (next !== sent) this.safely(() => this.opts.onCursor?.(next), "onCursor");
    }
    return fresh.length;
  }

  /** Record a gap outside a batch (a poll reports its own through `truncated`). */
  protected gap(cursor: string | null): void {
    const gap: EventGap = { at: Date.now(), previousCursor: this.cursor, cursor, reason: "truncated" };
    this.patch({ gaps: [...this.snap.gaps, gap].slice(-MAX_REPORTS), truncated: true });
    this.safely(() => this.opts.onGap?.(gap), "onGap");
  }

  protected notOffered(offered: readonly string[]): MCPError {
    const instead = this.delivery !== "poll" && offered.includes("poll") ? `; use mode "poll"` : "";
    return new MCPError(
      "protocol",
      `event type "${this.name}" on "${this.server}" does not offer ${this.delivery} delivery (offers: ${offered.join(", ")})${instead}`,
      this.server,
      EVENTS_ERROR.Unsupported,
      { feature: "deliveryMode", value: this.delivery },
    );
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private isTerminal(e: MCPError): boolean {
    if (e.code !== undefined && TERMINAL_EVENT_CODES.includes(e.code)) return true;
    // The client is shutting down or the call was refused by the chain's own bookkeeping.
    return /client is draining/i.test(e.message);
  }

  /** The wait after one more transient failure. */
  private backoff(): number {
    return Math.min(this.retryMax, this.retryBase * 2 ** Math.min(this.failures++, 20));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const finish = () => {
        if (this.sleeping) clearTimeout(this.sleeping);
        this.sleeping = undefined;
        this.wake = undefined;
        resolve();
      };
      this.wake = finish;
      this.sleeping = setTimeout(finish, Math.min(ms, MAX_TIMER_MS));
      this.sleeping.unref?.();
    });
  }

  protected end(status: "closed" | "error", error?: MCPError): void {
    if (this.ended) return;
    this.ended = true;
    this.ac.abort(new Error("events subscription closed"));
    this.wake?.();
    this.patch({ status, ...(error ? { error } : {}) });
  }

  protected patch(p: Partial<EventsSnapshot>): void {
    this.snap = { ...this.snap, ...p };
    for (const l of [...this.listeners]) this.safely(l, "listener");
  }

  protected safely(fn: () => void, what: string): void {
    try {
      fn();
    } catch (e) {
      console.error(`[mcp-query] events ${what} threw:`, e);
    }
  }
}

/** Says only which of an event's own fields are wrong: what the server sent has not passed the interceptors. */
function malformed(item: unknown, issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): EventRejection {
  const id = (item as { eventId?: unknown } | null | undefined)?.eventId;
  const fields = [...new Set(issues.flatMap((i) => (i.path.length ? [String(i.path[0])] : [])))];
  return {
    at: Date.now(),
    ...(typeof id === "string" ? { eventId: id } : {}),
    reason: "malformed",
    message: fields.length ? `missing or of the wrong type: ${fields.join(", ")}` : "not an object",
  };
}

/** `events/poll` in a loop, on mcp-query's own schemas; works on every supported SDK. */
class PollSubscription extends BaseSubscription {
  protected readonly delivery = "poll";
  private emptyDrains = 0;

  /** One `events/poll` through the interceptor chain; returns how long to wait before the next. */
  protected async step(): Promise<number> {
    const conn = await this.controller.ready(this.server);
    const sent = this.cursor;
    const op: Operation = {
      kind: "event",
      peer: this.server,
      target: this.name,
      method: "events/poll",
      args: { ...this.input },
      context: this.opts.context,
      signal: this.ac.signal,
      state: {},
    };
    // One malformed entry must not fail the batch: the poll would be repeated from the same cursor for good.
    let rejected: EventRejection[] = [];
    const res = (await this.host.run(op, async (o) => {
      const raw = await this.controller.request(
        conn,
        "events/poll",
        {
          name: this.name,
          arguments: o.args ?? {},
          cursor: sent,
          // Spec: ignored for a null cursor; only send it when it can mean something.
          ...(sent !== null && this.opts.maxAgeMs !== undefined ? { maxAgeMs: this.opts.maxAgeMs } : {}),
          ...(this.opts.maxEvents !== undefined ? { maxEvents: this.opts.maxEvents } : {}),
        },
        PollEventsEnvelopeSchema,
        o.context,
        this.ac.signal,
        this.inputSchema,
      );
      rejected = [];
      const events: EventOccurrence[] = [];
      for (const item of raw.events) {
        const parsed = EventOccurrenceSchema.safeParse(item);
        if (parsed.success) events.push(parsed.data);
        else rejected.push(malformed(item, parsed.error.issues));
      }
      return { ...raw, events };
    })) as PollEventsResult;
    if (this.ended) return 0;

    const fresh = this.ingest(res, sent, rejected);

    // hasMore: drain the backlog immediately, ignoring nextPollMs (still yields to the event loop), as long as it gets anywhere.
    if (res.hasMore === true) {
      if (fresh > 0) this.emptyDrains = 0;
      if (fresh > 0 || (this.cursor !== sent && ++this.emptyDrains <= MAX_EMPTY_DRAINS)) return 0;
      return this.floorMs;
    }
    this.emptyDrains = 0;
    return Math.max(this.floorMs, res.nextPollMs ?? this.fallbackMs);
  }
}

const sameStatus = (a: SdkDeliveryStatus | undefined, b: SdkDeliveryStatus | undefined) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** A stream that stayed open this long was healthy: the next failure starts the backoff over. */
const STABLE_STREAM_MS = 5000;

/**
 * `events/stream` (push) through the SDK's `EventsClientExtension`. The SDK owns the wire: opening the
 * stream, heartbeats, reopening one that ends or goes silent, and header mismatches. What it does not
 * survive is a new SDK client (every mcp-query reconnect builds one), so when its subscription ends this
 * one resubscribes from the last cursor with the same backoff polling uses.
 */
class StreamSubscription extends BaseSubscription {
  protected readonly delivery: "push" | "webhook" = "push";
  /** A stream was open before, so a type without replay may have missed events since. */
  private opened = false;

  protected override async preflight(): Promise<void> {
    await super.preflight();
    const conn = await this.controller.ready(this.server);
    if (!conn.eventsExtension?.supported) {
      throw eventsSdkUnavailable(this.server, conn.eventsSdkError ?? new Error("the installed SDK client did not take the extension"), this.opts.mode);
    }
  }

  protected async step(): Promise<number> {
    const conn = await this.controller.ready(this.server);
    const ext = conn.eventsExtension;
    if (!ext) throw eventsSdkUnavailable(this.server, conn.eventsSdkError ?? new Error("the extension is not installed"), this.opts.mode);
    const release = conn.retain();
    let sub: SdkEventSubscription | undefined;
    let openedAt: number | undefined;
    const cancel = () => void sub?.cancel().catch(() => {});
    let sync: ReturnType<typeof setInterval> | undefined;
    this.ac.signal.addEventListener("abort", cancel, { once: true });
    try {
      const sent = this.cursor;
      const method = this.delivery === "webhook" ? "events/subscribe" : "events/stream";
      const first = await this.chain(method, async (args) => {
        cancel(); // an interceptor that retries `next()` must not leave the first stream open
        sub = await this.orAborted(
          ext.subscribe({
            name: this.name,
            arguments: args,
            delivery: this.delivery,
            cursor: sent,
            ...(sent !== null && this.opts.maxAgeMs !== undefined ? { maxAgeMs: this.opts.maxAgeMs } : {}),
            onGap: (cursor) => {
              if (!this.ended) this.gap(cursor);
            },
          }),
        );
        return { events: [], cursor: sub.cursor };
      });
      if (this.ended) return 0;
      if (!sub) throw new MCPError("protocol", "an interceptor answered the subscription without opening it", this.server, EVENTS_ERROR.Unsupported);
      openedAt = Date.now();
      this.relisted = false;
      this.schemaChanges = 0;
      if (this.opened && sent === null) this.gap(null); // nothing to resume from: what was emitted in between is gone
      this.opened = true;
      this.ingest(first, sent);

      const it = (sub as SdkEventSubscription)[Symbol.asyncIterator]();
      // Heartbeats move the position while nothing matches. The SDK's cursor never passes an event that is still
      // queued or being handled, so between events it is safe to persist, and a quiet stream's saved cursor stays fresh.
      let waiting = false;
      let health: SdkDeliveryStatus | undefined;
      const syncCursor = () => {
        const at = (sub as SdkEventSubscription).cursor;
        const reported = (sub as SdkEventSubscription).deliveryStatus;
        if (!this.ended && !reported && this.snap.deliveryStatus) this.patch({ deliveryStatus: undefined });
        if (!this.ended && reported && !sameStatus(reported, health)) void this.showHealth((health = reported), () => health === reported);
        if (waiting && !this.ended && at !== null && at !== this.cursor) this.ingest({ events: [], cursor: at }, this.cursor);
      };
      sync = setInterval(syncCursor, CURSOR_SYNC_MS);
      (sync as { unref?: () => void }).unref?.();
      while (!this.ended) {
        let next: IteratorResult<EventOccurrence>;
        try {
          waiting = true;
          next = await it.next();
        } catch (err) {
          syncCursor(); // every delivered event is finished
          if (this.ended) throw err;
          // The server's own words, like a failed poll: what the app sees of them went through the chain.
          await this.chain("notifications/events/terminated", () => Promise.reject(err as Error));
          const code = (err as { code?: unknown } | null)?.code;
          throw new MCPError("protocol", "the event subscription was ended", this.server, typeof code === "number" ? code : undefined); // an interceptor kept the error
        } finally {
          waiting = false;
        }
        if (next.done || this.ended) break;
        const event = next.value;
        // The cursor moves only once the chain let the event through: if it fails, the resubscribe replays the event.
        const batch = await this.chain("notifications/events/event", async () => ({ events: [event], cursor: event.cursor ?? null }));
        if (this.ended) break;
        this.ingest(batch, this.cursor);
      }
      return this.retryBase;
    } catch (err) {
      if (openedAt !== undefined && Date.now() - openedAt >= STABLE_STREAM_MS) this.failures = 0;
      // The type stopped offering push after preflight: retrying cannot help.
      if ((err as Error | undefined)?.name === "NoCompatibleDeliveryModeError") throw this.notOffered((err as { offered?: string[] }).offered ?? []);
      throw err;
    } finally {
      clearInterval(sync);
      this.ac.signal.removeEventListener("abort", cancel);
      cancel();
      release();
    }
  }

  /** Shows a webhook's delivery health (`lastError` is text of the server) as the chain lets it through, and nothing if it refuses. */
  private async showHealth(reported: SdkDeliveryStatus, current: () => boolean): Promise<void> {
    const res = await this.chain("notifications/events/delivery_status", async () => ({ events: [], deliveryStatus: reported })).catch(() => undefined);
    const deliveryStatus = res?.deliveryStatus as SdkDeliveryStatus | undefined;
    if (!this.ended && current() && !sameStatus(deliveryStatus, this.snap.deliveryStatus)) this.patch({ deliveryStatus });
  }

  /** One `kind: "event"` operation, shaped like a poll: the arguments in, a poll result out. */
  private async chain(method: string, exec: (args: Record<string, unknown>) => Promise<PollEventsResult>): Promise<PollEventsResult> {
    const op: Operation = { kind: "event", peer: this.server, target: this.name, method, args: { ...this.input }, context: this.opts.context, signal: this.ac.signal, state: {} };
    return (await this.host.run(op, (o) => exec((o.args ?? {}) as Record<string, unknown>))) as PollEventsResult;
  }

  /** The SDK's `subscribe()` takes no signal: stop waiting when this subscription is closed, and cancel what it opens later. */
  private orAborted(pending: Promise<SdkEventSubscription>): Promise<SdkEventSubscription> {
    const { signal } = this.ac;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason as Error);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      pending.then(
        (sub) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) void sub.cancel().catch(() => {});
          resolve(sub);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err as Error);
        },
      );
    });
  }
}

/**
 * `events/subscribe` on the same SDK runtime: the server POSTs signed events to the connection's `eventsWebhook.url`,
 * the SDK's handler verifies them and feeds them in here, and it refreshes the grant before it ends. Ending the last
 * subscription to a type with the same arguments sends `events/unsubscribe`.
 */
class WebhookSubscription extends StreamSubscription {
  protected override readonly delivery = "webhook";
}
