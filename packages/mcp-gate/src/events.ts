// The events extension (`io.modelcontextprotocol/events`, SEP-3415) at the gate. A subscription reaches the chain in two
// shapes: as `kind: "event"` from the gate's own client (`client.events()` in library mode) and as `kind: "extension"` with
// an `events/*` method when a consumer's request is passed through. `eventOf` (./config.ts) reads both, so the rules, the
// approval memory and the limiter below treat them alike. Browser-safe.

import { argsHash, EVENTS_ERROR, MCPError, sha256Digest, type Operation, type RequestInterceptor } from "@johnhenry/mcp-query";
import type { AuthzRequest } from "@johnhenry/mcp-query/server";
import { eventOf, explainPolicy, isTaskPush, type ApprovalConfig, type GatePolicy, type PolicyDecision, type PolicyOptions } from "./config.js";

const DELIVERED = "notifications/events/event";

/** What an upstream says about a subscription that is open: it asks for nothing, so it is neither approved nor counted. */
const NOTICES: readonly string[] = ["notifications/events/terminated", "notifications/events/delivery_status"];

/** Runs `inner` (the circuit breaker, the concurrency cap) for everything but those, and but a pushed task snapshot. */
export const exceptNotices =
  (inner: RequestInterceptor): RequestInterceptor =>
  (op, next) =>
    (op.kind === "event" && NOTICES.includes(op.method ?? "")) || isTaskPush(op) ? next(op) : inner(op, next);

/** SHA-256: the arguments can be as long as a request, and the keys are kept. */
const digest = async (parts: unknown[]): Promise<string> => (await sha256Digest(new TextEncoder().encode(argsHash(parts)))).value;

const consumerOf = (server: string, context: Operation["context"]): unknown[] => [server, context?.partition ?? "", (context?.meta as { principal?: unknown } | undefined)?.principal ?? ""];

/** One subscription: same upstream, tenant and principal, event, arguments (and callback URL, for a webhook). */
const subscriptionKey = (server: string, ev: { name?: string; arguments?: unknown; deliveryUrl?: unknown }, context: Operation["context"]): Promise<string> =>
  digest([...consumerOf(server, context), ev.name ?? "", ev.arguments ?? {}, ev.deliveryUrl ?? ""]);

/**
 * Refuses a passed-through `name` that is not a string, which no rule could be matched against, and leaves out events that do
 * not carry the name that was asked for (and judged): of the answer to a poll, and of what is pushed.
 */
export const eventNameGuard: RequestInterceptor = async (op, next) => {
  const ev = eventOf(op);
  if (ev?.badName) throw new MCPError("protocol", `${op.target}: "name" must be a string`, op.peer, EVENTS_ERROR.InvalidParams);
  const result = await next(op);
  const events = ev?.name !== undefined ? (result as { events?: unknown } | null)?.events : undefined;
  return Array.isArray(events) ? { ...(result as object), events: events.filter((e) => (e as { name?: unknown } | null)?.name === ev!.name) } : result;
};

/**
 * Hides the event types a declarative policy denies from `events/list`, the gate's own listing and a passed-through one.
 * `approval.discovery`: `"annotated"` stamps `_meta.requiresApproval` on a type that needs approval, `"hidden"` leaves it out
 * of a passed-through listing (not of the gate's own, which a subscription reads first). Undefined for a function policy.
 */
export function policyEventFilter(policy: GatePolicy, discovery: ApprovalConfig["discovery"] = "visible", options?: PolicyOptions): RequestInterceptor | undefined {
  if (typeof policy === "function") return undefined;
  const explain = explainPolicy(policy, options) as (req: AuthzRequest) => PolicyDecision;
  return async (op, next) => {
    const result = await next(op);
    if (!eventOf(op)?.list) return result;
    const own = op.kind === "event";
    const keep = (types: unknown[]) =>
      types.flatMap((t) => {
        const name = (t as { name?: unknown } | null)?.name;
        if (typeof name !== "string") return [];
        const { decision } = explain({ kind: op.kind, server: op.peer, target: own ? name : "events/poll", method: "events/poll", args: { name }, context: op.context, destructive: false, readOnly: false });
        if (decision === "deny" || (decision === "approve" && discovery === "hidden" && !own)) return [];
        if (decision !== "approve" || discovery !== "annotated") return [t];
        return [{ ...(t as object), _meta: { ...(t as { _meta?: object })._meta, requiresApproval: true } }];
      });
    if (Array.isArray(result)) return keep(result);
    const events = (result as { events?: unknown } | null)?.events;
    return Array.isArray(events) ? { ...(result as object), events: keep(events) } : result;
  };
}

const HOUR = 3_600_000;
const MAX_APPROVALS = 1000;

/**
 * Asks for a subscription once, not at every poll: an approval is remembered until the subscription was idle for an hour (for
 * a webhook, whose grant may be refreshed only daily, 25 hours). A refusal is not remembered. Everything else goes to `ask`.
 */
export function eventApprovals(ask: (req: AuthzRequest) => Promise<void>, now: () => number = Date.now) {
  const granted = new Map<string, { server: string; until: number }>();
  const asking = new Map<string, Promise<void>>();
  return {
    async onApprove(req: AuthzRequest): Promise<void> {
      if (isTaskPush(req)) return;
      const ev = eventOf(req);
      if (!ev) return ask(req);
      if (ev.list) return; // a catalog view, like `list`: nothing to approve
      if (ev.method === "events/unsubscribe" || NOTICES.includes(ev.method)) return;
      const key = await subscriptionKey(req.server, ev, req.context);
      const ok = granted.get(key);
      granted.delete(key); // re-inserted below: the map stays ordered by last use
      const grant = () => {
        granted.set(key, { server: req.server, until: now() + (ev.deliveryUrl !== undefined || ev.method === "events/subscribe" ? 25 : 1) * HOUR });
        while (granted.size > MAX_APPROVALS) granted.delete(granted.keys().next().value as string);
      };
      // An event of a stream or webhook that is open was approved when it opened.
      if (ev.method === DELIVERED) {
        if (ok) granted.set(key, { ...ok, until: Math.max(ok.until, now() + HOUR) });
        return;
      }
      if (ok && ok.until > now()) return grant();
      let pending = asking.get(key);
      if (!pending) {
        pending = ask(req).finally(() => asking.delete(key));
        asking.set(key, pending);
      }
      await pending;
      grant();
    },
    /** Forget what was approved on an upstream that is removed: another may take its name. */
    dropServer(server: string): void {
      for (const [k, g] of granted) if (g.server === server) granted.delete(k);
    },
  };
}

/** A passed-through `events/*` request over the subscription's limit. ResourceExhausted: the consumer's client keeps its cursor and retries. */
export class EventRateLimitError extends Error {
  readonly code = EVENTS_ERROR.ResourceExhausted;
  readonly data: { limit: string; max: number; retryAfterMs: number };
  constructor(max: number, retryAfterMs: number) {
    super(`too many requests for one event subscription (at most ${max} a minute)`);
    this.name = "EventRateLimitError";
    this.data = { limit: "eventsPerMinute", max, retryAfterMs };
  }
}

const WINDOW_MS = 60_000;
/** Subscriptions with an allowance of their own: for one consumer (same upstream, tenant and principal), and in all. */
const MAX_BUCKETS_PER_CONSUMER = 1000;
const MAX_BUCKETS = 10_000;

interface Bucket {
  server: string;
  /** Whose it is; undefined for a shared one. */
  consumer?: string;
  /** When each operation of the last minute went through, oldest first (at most `perMinute`). */
  times: number[];
  waiting: Set<() => void>;
}

/**
 * At most `perMinute` polls, subscription openings and delivered events in any 60 seconds for one subscription (same
 * upstream, event, arguments, tenant and principal). The gate's own subscriptions wait for their turn, which slows the
 * poll loop or holds a stream back; a passed-through request is refused at once with {@link EventRateLimitError}.
 *
 * Memory is bounded. A consumer that used more than 1000 subscriptions of an upstream within a minute shares one allowance for
 * the further ones; with 10,000 in all, new subscriptions of an upstream share one. Those that have their own keep it, so
 * inventing arguments neither brings endless allowances nor blocks anyone who is already subscribed.
 */
export function eventRateLimit(perMinute: number, now: () => number = Date.now): { interceptor: RequestInterceptor; dropServer(server: string): void } {
  const buckets = new Map<string, Bucket>();
  const perConsumer = new Map<string, number>();
  let swept = now();

  const drop = (key: string, { consumer }: Bucket) => {
    buckets.delete(key);
    if (consumer === undefined) return;
    const left = perConsumer.get(consumer)! - 1;
    if (left) perConsumer.set(consumer, left);
    else perConsumer.delete(consumer);
  };
  const sweep = (t: number, every: number) => {
    if (t - swept < every) return;
    swept = t;
    for (const [k, b] of buckets) if (!b.waiting.size && (b.times.at(-1) ?? 0) <= t - WINDOW_MS) drop(k, b);
  };
  const bucketOf = (key: string, consumer: string, server: string, t: number): Bucket => {
    const known = buckets.get(key);
    if (known) return known;
    const crowded = () => (perConsumer.get(consumer) ?? 0) >= MAX_BUCKETS_PER_CONSUMER;
    if (crowded() || buckets.size >= MAX_BUCKETS) sweep(t, 1000);
    const shared = crowded() ? `consumer ${consumer}` : buckets.size >= MAX_BUCKETS ? `upstream ${server}` : undefined;
    const bucket = (shared !== undefined && buckets.get(shared)) || { server, times: [], waiting: new Set<() => void>(), ...(shared === undefined ? { consumer } : {}) };
    buckets.set(shared ?? key, bucket);
    if (shared === undefined) perConsumer.set(consumer, (perConsumer.get(consumer) ?? 0) + 1);
    return bucket;
  };
  /** 0 when the operation may go (and is counted), else how long until a place is free. */
  const take = (key: string, consumer: string, server: string): { wait: number; bucket: Bucket } => {
    const t = now();
    const bucket = bucketOf(key, consumer, server, t);
    while (bucket.times.length && bucket.times[0]! <= t - WINDOW_MS) bucket.times.shift();
    if (bucket.times.length < perMinute) {
      bucket.times.push(t);
      return { wait: 0, bucket };
    }
    return { wait: bucket.times[0]! + WINDOW_MS - t, bucket };
  };
  const pause = (bucket: Bucket, ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const done = (settle: () => void) => () => {
        clearTimeout(timer);
        bucket.waiting.delete(go);
        signal?.removeEventListener("abort", stop);
        settle();
      };
      const go = done(resolve);
      const stop = done(() => reject(signal!.reason instanceof Error ? signal!.reason : new Error("the subscription was closed")));
      const timer = setTimeout(go, ms);
      (timer as { unref?: () => void }).unref?.();
      bucket.waiting.add(go);
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    });

  return {
    interceptor: async (op, next) => {
      const ev = eventOf(op);
      if (!ev || ev.list || ev.method === "events/unsubscribe" || NOTICES.includes(ev.method)) return next(op);
      const key = await subscriptionKey(op.peer, ev, op.context);
      const consumer = await digest(consumerOf(op.peer, op.context));
      sweep(now(), WINDOW_MS);
      for (;;) {
        const { wait, bucket } = take(key, consumer, op.peer);
        if (wait <= 0) return next(op);
        if (op.kind !== "event") throw new EventRateLimitError(perMinute, wait);
        await pause(bucket, wait, op.signal);
      }
    },
    dropServer(server) {
      for (const [k, b] of buckets) {
        if (b.server !== server) continue;
        drop(k, b);
        for (const go of [...b.waiting]) go(); // they go on, and fail on the server that is gone
      }
    },
  };
}
