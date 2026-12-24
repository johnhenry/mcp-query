// Events extension (`io.modelcontextprotocol/events`, SEP-3415) — the client side.
//
//   - `list()`   `events/list`, cached under the SEP-2549 ttl/scope helpers, per server and per
//                `client.scope()` partition; invalidated by `notifications/events/list_changed`.
//   - `open()`   an {@link EventSubscription}: a poll loop over `events/poll` that resumes from the
//                last cursor (also across a reconnect), honours the server's `nextPollMs` / `hasMore`
//                (with a floor), dedupes on `eventId`, and reports `truncated: true` as an explicit
//                gap in its snapshot instead of swallowing it. With `mode: "stream"` the same
//                subscription is fed by push (`events/stream`) through the MCP SDK's own Events
//                runtime (SDK >= 2.6.0, opt-in via `MCPClientConfig.eventsSdk`, see eventsSdk.ts).
//
// Every wire call (the list, each poll, opening a stream) and every pushed event is a
// `kind: "event"` operation through the interceptor chain (see MCPClient), so a gateway sees and
// can veto/redact each batch.
//
// `events/subscribe` (webhook) is specified but not driven here; see docs/api.md. Event payloads are untrusted data (spec "Security Considerations"):
// treat `data` like a tool result before it reaches a model.

import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/client";
import type { MCPCache } from "./cache.js";
import type { CallContext } from "./client.js";
import { cacheScope, cacheTtl, type ServerConnection } from "./connection.js";
import {
  EVENTS_EXT,
  ListEventsResultSchema,
  PollEventsResultSchema,
  TERMINAL_EVENT_CODES,
  EVENTS_ERROR,
  type EventOccurrence,
  type EventType,
  type PollEventsResult,
} from "./eventsExt.js";
import { sdkSupportsEventMethods } from "./eventsProbe.js";
import { eventsSdkNotConfigured, eventsSdkUnavailable, type SdkEventSubscription } from "./eventsSdk.js";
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
  /** The fresh cursor the server resumed from. `null` (push only): events of a type without replay may have been missed. */
  cursor: string | null;
  reason: "truncated";
}

export type EventsStatus =
  /** Created; first poll not answered yet. */
  | "starting"
  /** The last poll succeeded. */
  | "live"
  /** The last poll failed transiently; retrying from the last cursor. */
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
  /** The resume position: persist it and pass it as `cursor` next time. `null` = none (no replay, or not yet known). */
  cursor: string | null;
  /** Every `truncated: true` the server reported, oldest first. */
  gaps: readonly EventGap[];
  /** True once any gap was reported. Re-read authoritative state with tools if it matters. */
  truncated: boolean;
  /** The server's last suggested poll interval (ms). */
  nextPollMs?: number;
  /** `Date.now()` of the last successful poll; for push, of the stream opening or the last delivered event. */
  lastPollAt?: number;
  /** Set when `status` is `"error"`, and carries the last transient failure while `"reconnecting"`. */
  error?: MCPError;
}

export interface EventsOpts {
  /**
   * `"poll"` (default), or `"stream"`: push delivery over `events/stream`, on the MCP SDK's own Events
   * runtime. `"stream"` needs `MCPClientConfig.eventsSdk` (SDK >= 2.6.0) and an event type that offers
   * `push`; without `eventsSdk` it throws an `MCPError`. It never falls back to polling by itself.
   * `maxEvents`, `pollFloorMs` and `fallbackPollMs` apply to polling only.
   */
  mode?: "poll" | "stream";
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
  /** Called for each new (deduped) event, in order. Throwing is caught and logged. */
  onEvent?: (event: EventOccurrence) => void;
  /** Called when a poll reports `truncated: true`. */
  onGap?: (gap: EventGap) => void;
  /** Called whenever the resume cursor changes: persist it durably to resume after a restart. */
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
  /** `MCPClientConfig.eventsSdk` is set, so `mode: "stream"` may be tried. */
  streamEnabled: boolean;
  /** Request `_meta` from a CallContext (caller meta, log level). */
  meta(conn: ServerConnection, context?: CallContext): Record<string, unknown> | undefined;
}

type Cacheable = { ttlMs?: number; cacheScope?: "public" | "private" };

const MAX_LIST_PAGES = 100;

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
      const tagged: ServerEventType[] = events.map((e) => ({ ...e, server }));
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
    if (opts.mode === "stream" && !this.host.streamEnabled) throw eventsSdkNotConfigured(server);
    if (opts.mode !== undefined && opts.mode !== "poll" && opts.mode !== "stream") {
      throw new MCPError("protocol", `unknown events mode ${JSON.stringify(opts.mode)} (expected "poll" or "stream")`, server);
    }
    if (!this.host.connection(server)) {
      const known = this.host.connections().map((c) => c.name).join(", ") || "(none)";
      throw new MCPError("protocol", `unknown server "${server}"; configured: ${known}`, server);
    }
    const sub = new (opts.mode === "stream" ? StreamSubscription : PollSubscription)(this, this.host, server, name, input, opts);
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

  private snap: EventsSnapshot;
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
  protected readonly retryBase: number;
  protected readonly retryMax: number;

  /** The delivery mode the event type must offer. */
  protected abstract readonly delivery: "poll" | "push";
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
    };
    if (opts.signal) {
      if (opts.signal.aborted) this.end("closed");
      else opts.signal.addEventListener("abort", () => this.close(), { once: true });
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
      await this.preflight();
      while (!this.ended) {
        let waitMs: number;
        try {
          waitMs = await this.step();
          this.failures = 0;
          this.relisted = false;
        } catch (err) {
          if (this.ended) break;
          const e = err instanceof MCPError ? err : this.host.toError(err, this.server);
          if (e.kind === "cancelled" && this.ac.signal.aborted) break;
          // Spec (SEP-3415): on HeaderMismatch re-read events/list, then retry with the headers the current inputSchema calls for.
          if (e.code === HEADER_MISMATCH && !this.relisted) {
            this.relisted = true;
            const fresh = (await this.host.listTypes(this.server, { context: this.opts.context, force: true }).catch(() => [] as ServerEventType[])).find((t) => t.name === this.name);
            if (fresh) this.inputSchema = fresh.inputSchema;
            continue;
          }
          if (this.isTerminal(e)) {
            this.end("error", e);
            break;
          }
          this.patch({ status: "reconnecting", error: e });
          waitMs = Math.min(this.retryMax, this.retryBase * 2 ** Math.min(this.failures++, 20));
        }
        if (this.ended) break;
        await this.sleep(waitMs);
      }
    } catch (err) {
      // preflight (or anything unexpected) failed for good.
      if (!this.ended) this.end("error", err instanceof MCPError ? err : this.host.toError(err, this.server));
    }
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

  /** Take one batch: dedupe, buffer, advance the cursor, report a gap, call back. `sent` is the cursor it was asked from. */
  protected ingest(res: PollEventsResult, sent: string | null): void {
    // Spec: an absent cursor is `null` (no replay): nothing to persist, always poll from now.
    const next = res.cursor ?? null;
    const fresh: EventOccurrence[] = [];
    for (const ev of res.events ?? []) {
      if (this.seen.has(ev.eventId)) continue;
      this.seen.add(ev.eventId);
      fresh.push(ev);
    }
    while (this.seen.size > this.dedupeWindow) this.seen.delete(this.seen.values().next().value as string);

    const gaps = res.truncated === true ? [...this.snap.gaps, { at: Date.now(), previousCursor: sent, cursor: next, reason: "truncated" as const }] : this.snap.gaps;
    const buffered = fresh.length ? [...this.snap.events, ...fresh].slice(-this.maxBuffer) : this.snap.events;
    this.cursor = next;
    this.patch({
      status: "live",
      events: buffered,
      delivered: this.snap.delivered + fresh.length,
      cursor: next,
      gaps,
      truncated: this.snap.truncated || res.truncated === true,
      nextPollMs: res.nextPollMs,
      lastPollAt: Date.now(),
      error: undefined,
    });
    if (next !== sent) this.safely(() => this.opts.onCursor?.(next), "onCursor");
    if (res.truncated === true) this.safely(() => this.opts.onGap?.(gaps[gaps.length - 1]!), "onGap");
    for (const ev of fresh) this.safely(() => this.opts.onEvent?.(ev), "onEvent");
  }

  /** Record a gap outside a batch (a poll reports its own through `truncated`). */
  protected gap(cursor: string | null): void {
    const gap: EventGap = { at: Date.now(), previousCursor: this.cursor, cursor, reason: "truncated" };
    this.patch({ gaps: [...this.snap.gaps, gap], truncated: true });
    this.safely(() => this.opts.onGap?.(gap), "onGap");
  }

  protected notOffered(offered: readonly string[]): MCPError {
    const instead = this.delivery === "push" && offered.includes("poll") ? `; use mode "poll"` : "";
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

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const finish = () => {
        if (this.sleeping) clearTimeout(this.sleeping);
        this.sleeping = undefined;
        this.wake = undefined;
        resolve();
      };
      this.wake = finish;
      this.sleeping = setTimeout(finish, ms);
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

/** `events/poll` in a loop, on mcp-query's own schemas; works on every supported SDK. */
class PollSubscription extends BaseSubscription {
  protected readonly delivery = "poll";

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
      state: {},
    };
    const res = (await this.host.run(op, (o) =>
      this.controller.request(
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
        PollEventsResultSchema,
        o.context,
        this.ac.signal,
        this.inputSchema,
      ),
    )) as PollEventsResult;
    if (this.ended) return 0;

    this.ingest(res, sent);

    // hasMore: drain the backlog immediately, ignoring nextPollMs (still yields to the event loop).
    if (res.hasMore === true) return 0;
    return Math.max(this.floorMs, res.nextPollMs ?? this.fallbackMs);
  }
}

/** A stream that stayed open this long was healthy: the next failure starts the backoff over. */
const STABLE_STREAM_MS = 5000;

/**
 * `events/stream` (push) through the SDK's `EventsClientExtension`. The SDK owns the wire: opening the
 * stream, heartbeats, reopening one that ends or goes silent, and header mismatches. What it does not
 * survive is a new SDK client (every mcp-query reconnect builds one), so when its subscription ends this
 * one resubscribes from the last cursor with the same backoff polling uses.
 */
class StreamSubscription extends BaseSubscription {
  protected readonly delivery = "push";
  /** A stream was open before, so a type without replay may have missed events since. */
  private opened = false;

  protected override async preflight(): Promise<void> {
    await super.preflight();
    const conn = await this.controller.ready(this.server);
    if (!conn.eventsExtension?.supported) {
      throw eventsSdkUnavailable(this.server, conn.eventsSdkError ?? new Error("the installed SDK client did not take the extension"));
    }
  }

  protected async step(): Promise<number> {
    const conn = await this.controller.ready(this.server);
    const ext = conn.eventsExtension;
    if (!ext) throw eventsSdkUnavailable(this.server, conn.eventsSdkError ?? new Error("the extension is not installed"));
    const release = conn.retain();
    let sub: SdkEventSubscription | undefined;
    let openedAt: number | undefined;
    const cancel = () => void sub?.cancel().catch(() => {});
    this.ac.signal.addEventListener("abort", cancel, { once: true });
    try {
      const sent = this.cursor;
      const first = await this.chain("events/stream", async (args) => {
        cancel(); // an interceptor that retries `next()` must not leave the first stream open
        sub = await this.orAborted(
          ext.subscribe({
            name: this.name,
            arguments: args,
            delivery: "push",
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
      if (!sub) throw new MCPError("protocol", "an interceptor answered events/stream without opening the stream", this.server, EVENTS_ERROR.Unsupported);
      openedAt = Date.now();
      this.relisted = false;
      if (this.opened && sent === null) this.gap(null); // nothing to resume from: what was emitted in between is gone
      this.opened = true;
      this.ingest(first, sent);

      const it = (sub as SdkEventSubscription)[Symbol.asyncIterator]();
      while (!this.ended) {
        let next: IteratorResult<EventOccurrence>;
        try {
          next = await it.next();
        } catch (err) {
          // Every delivered event is finished, and heartbeats may have moved the cursor past the last one.
          const at = (sub as SdkEventSubscription).cursor;
          if (!this.ended && at !== null && at !== this.cursor) this.ingest({ events: [], cursor: at }, this.cursor);
          throw err;
        }
        if (next.done) break;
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
      this.ac.signal.removeEventListener("abort", cancel);
      cancel();
      release();
    }
  }

  /** One `kind: "event"` operation, shaped like a poll: the arguments in, a poll result out. */
  private async chain(method: string, exec: (args: Record<string, unknown>) => Promise<PollEventsResult>): Promise<PollEventsResult> {
    const op: Operation = { kind: "event", peer: this.server, target: this.name, method, args: { ...this.input }, context: this.opts.context, state: {} };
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
