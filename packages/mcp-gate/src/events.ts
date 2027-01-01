// The events extension (`io.modelcontextprotocol/events`, SEP-3415) at the gate. A subscription reaches the chain in two
// shapes: as `kind: "event"` from the gate's own client (`client.events()` in library mode) and as `kind: "extension"` with
// an `events/*` method when a consumer's request is passed through. `eventOf` (./config.ts) reads both, so the rules, the
// approval memory and the limiter below treat them alike. Browser-safe.

import { argsHash, EVENTS_ERROR, type Operation, type RequestInterceptor } from "@johnhenry/mcp-query";
import type { AuthzRequest } from "@johnhenry/mcp-query/server";
import { eventOf, explainPolicy, type ApprovalConfig, type GatePolicy, type PolicyDecision, type PolicyOptions } from "./config.js";

const DELIVERED = "notifications/events/event";

/** One subscription: same upstream, event, arguments, tenant and principal (and callback URL, for a webhook). */
function subscriptionKey(server: string, ev: { name?: string; arguments?: unknown; deliveryUrl?: unknown }, context: Operation["context"]): string {
  return argsHash([server, ev.name ?? "", ev.arguments ?? {}, ev.deliveryUrl ?? "", context?.partition ?? "", (context?.meta as { principal?: unknown } | undefined)?.principal ?? ""]);
}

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
      const ev = eventOf(req);
      if (!ev) return ask(req);
      if (ev.list) return; // a catalog view, like `list`: nothing to approve
      if (ev.method === "events/unsubscribe") return;
      const key = subscriptionKey(req.server, ev, req.context);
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

interface Bucket {
  server: string;
  /** When each operation of the last minute went through, oldest first (at most `perMinute`). */
  times: number[];
  waiting: Set<() => void>;
}

/**
 * At most `perMinute` polls, subscription openings and delivered events in any 60 seconds for one subscription (same
 * upstream, event, arguments, tenant and principal). The gate's own subscriptions wait for their turn, which slows the
 * poll loop or holds a stream back; a passed-through request is refused at once with {@link EventRateLimitError}.
 */
export function eventRateLimit(perMinute: number, now: () => number = Date.now): { interceptor: RequestInterceptor; dropServer(server: string): void } {
  const buckets = new Map<string, Bucket>();
  let swept = now();

  const sweep = (t: number) => {
    if (t - swept < WINDOW_MS) return;
    swept = t;
    for (const [k, b] of buckets) if (!b.waiting.size && (b.times.at(-1) ?? 0) <= t - WINDOW_MS) buckets.delete(k);
  };
  /** 0 when the operation may go (and is counted), else how long until a place is free. */
  const take = (key: string, server: string): { wait: number; bucket: Bucket } => {
    const t = now();
    let bucket = buckets.get(key);
    if (!bucket) buckets.set(key, (bucket = { server, times: [], waiting: new Set() }));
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
      if (!ev || ev.list || ev.method === "events/unsubscribe") return next(op);
      const key = subscriptionKey(op.peer, ev, op.context);
      sweep(now());
      for (;;) {
        const { wait, bucket } = take(key, op.peer);
        if (wait <= 0) return next(op);
        if (op.kind !== "event") throw new EventRateLimitError(perMinute, wait);
        await pause(bucket, wait, op.signal);
      }
    },
    dropServer(server) {
      for (const [k, b] of buckets) {
        if (b.server !== server) continue;
        buckets.delete(k);
        for (const go of [...b.waiting]) go(); // they go on, and fail on the server that is gone
      }
    },
  };
}
