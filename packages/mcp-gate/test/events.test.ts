// The events extension at the gate (#83): `policy.events`, approval once per subscription, redaction that leaves the routing
// fields alone, and `rateLimit.eventsPerMinute`; for the gate's own client and for passed-through `events/*` requests.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventSubscription, EventsOpts, EventsSdk, Operation } from "@johnhenry/mcp-query";
import { MockMCPServer } from "@johnhenry/mcp-query/testing";
import { compilePolicy, createGate, explainPolicy, validateGateConfig, type GateConfig } from "../src/index.js";
import { eventApprovals, eventRateLimit } from "../src/events.js";

const V = "2026-07-28";
const EVENTS = "io.modelcontextprotocol/events";
const CLIENT_EVENTS = "@modelcontextprotocol/client/ext/events"; // through a variable: absent below SDK 2.6.0
const eventsSdk = () => import(/* @vite-ignore */ CLIENT_EVENTS) as Promise<EventsSdk>;
const hasSdk = await eventsSdk().then(() => true, () => false);

const closers: Array<() => unknown> = [];
afterEach(async () => {
  while (closers.length) await Promise.resolve(closers.pop()!()).catch(() => {});
});
async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const TYPES = [{ name: "incident.created", delivery: ["poll", "push"] }, { name: "deploy.done" }, { name: "secret.leaked" }];

async function rig(config: Partial<GateConfig> = {}) {
  const up = new MockMCPServer({ tools: [{ name: "t", handler: () => ({ content: [] }) }], events: { types: [...TYPES], nextPollMs: 0 } });
  const gate = await createGate({
    audit: () => {},
    extensions: { passthrough: { [EVENTS]: { methods: ["events/list", "events/poll", "events/subscribe"] } } },
    ...config,
    upstreams: { ops: { transport: up.transport, versions: [V], maxRetries: 0 } },
  });
  const handler = gate.handler();
  closers.push(() => up.close(), () => gate.close(), () => handler.close());
  const open = (name: string, o: EventsOpts = {}, input: Record<string, unknown> = {}): EventSubscription => {
    const sub = gate.client.events("ops", name, input, { pollFloorMs: 0, retry: { baseMs: 5, maxMs: 20 }, ...o });
    closers.push(() => sub.close());
    return sub;
  };
  /** One passed-through request of a 2026-07-28 consumer that declares the extension. */
  const pass = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await handler.fetch(
      new Request("http://gate.local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": V, "mcp-method": method, ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": { extensions: { [EVENTS]: {} } } } } }),
      }),
    );
    return (await res.json()) as { result?: any; error?: { code: number; message: string; data?: any } };
  };
  return { up, src: up.events!, gate, open, pass };
}
const names = (types: Array<{ name: string }>) => types.map((t) => t.name);
const live = (sub: EventSubscription) => until(() => sub.getSnapshot().status === "live", "the subscription");

describe("policy.events", () => {
  const req = (target: string, kind = "event", method = "events/poll", args?: Record<string, unknown>) => ({ kind: kind as never, server: "ops", target, method, args, destructive: false, readOnly: false });
  const passed = (name?: string) => req("events/poll", "extension", "events/poll", name === undefined ? undefined : { name });

  it("adds to the general rules: either deny wins, events.allow stands in for allow, either approve asks", () => {
    const e = explainPolicy({ deny: ["ops.a"], allow: ["ops.tool"], approve: ["ops.d"], events: { deny: ["ops.b"], allow: ["ops.a", "ops.b", "ops.c", "ops.d", "ops.e"], approve: ["ops.e"] } }) as (r: unknown) => unknown;
    for (const r of [req, (n: string) => passed(n)]) {
      expect(e(r("a"))).toEqual({ decision: "deny", rule: { list: "deny", glob: "ops.a" } });
      expect(e(r("b"))).toEqual({ decision: "deny", rule: { list: "deny", glob: "ops.b" } });
      expect(e(r("c"))).toEqual({ decision: "allow", rule: { list: "allow", glob: "ops.c" } });
      expect(e(r("d"))).toEqual({ decision: "approve", rule: { list: "approve", glob: "ops.d" } });
      expect(e(r("e"))).toEqual({ decision: "approve", rule: { list: "approve", glob: "ops.e" } });
      expect(e(r("f"))).toEqual({ decision: "deny", rule: { list: "allow" } });
    }
    expect(e(passed())).toEqual({ decision: "deny" }); // names no event
    expect(compilePolicy({ allow: ["ops.tool"], events: { deny: ["x"] } })(req("c"))).toBe("deny"); // adding a deny opens nothing
  });

  it("without `events`, general globs judge the gate's own subscriptions as before, and only a deny reaches passed-through ones", () => {
    const p = compilePolicy({ allow: ["ops.tool", "ops.ok"], deny: ["ops.bad"] });
    expect([p(req("ok")), p(req("other")), p(req("bad"))]).toEqual(["allow", "deny", "deny"]);
    expect([p(passed("other")), p(passed("bad")), p(passed())]).toEqual(["allow", "deny", "allow"]);
    expect(p(req("events", "event", "events/list"))).toBe("allow"); // filtered per type instead
    expect(compilePolicy({ deny: ["ops.events"] })(req("events", "event", "events/list"))).toBe("deny");
  });

  it("is validated", () => {
    const cfg = (policy: unknown, more = {}) => () => validateGateConfig({ upstreams: {}, policy, ...more });
    expect(cfg({ events: { denied: [] } })).toThrow(/policy\.events/);
    expect(cfg({ events: { deny: "x" } })).toThrow(/policy\.events/);
    expect(cfg({ events: { approve: ["x"] } })).toThrow(/"policy\.events\.approve" rules need an "approval"/);
    expect(cfg({ events: { approve: ["x"] } }, { approval: { handler: () => "allow" } })).not.toThrow();
    for (const n of [0, 1.5, "3"]) expect(cfg(undefined, { rateLimit: { eventsPerMinute: n } })).toThrow(/eventsPerMinute/);
    expect(cfg(undefined, { eventsSdk: 1 })).toThrow(/eventsSdk/);
  });

  it("hides denied types and refuses to subscribe to them, in library mode and passed through", async () => {
    const { gate, open, pass, src } = await rig({ policy: { events: { deny: ["ops.secret.*"] } } });
    expect(names(await gate.client.listEvents("ops"))).toEqual(["incident.created", "deploy.done"]);
    const sub = open("secret.leaked");
    await sub.done;
    expect(sub.getSnapshot()).toMatchObject({ status: "error" });
    expect(names((await pass("events/list")).result.events)).toEqual(["incident.created", "deploy.done"]);
    expect((await pass("events/poll", { name: "secret.leaked" })).error).toMatchObject({ code: -32003 });
    expect((await pass("events/poll", { name: "deploy.done" })).result.events).toEqual([]);
    expect(src.polls.map((p) => p.name)).toEqual(["deploy.done"]);
  });

  it("refuses a name that is not a string, with any policy or none", async () => {
    const bad = { kind: "extension" as const, server: "ops", target: "events/poll", method: "events/poll", args: { name: ["secret.leaked"] }, destructive: false, readOnly: false };
    expect(compilePolicy({ deny: ["ops.secret.*"] })(bad)).toBe("deny");
    for (const policy of [undefined, () => "allow" as const, { deny: ["ops.secret.*"] }]) {
      const { pass, src } = await rig({ policy });
      for (const name of [["secret.leaked"], 7, { a: 1 }]) expect((await pass("events/poll", { name })).error?.code).toBe(-32602);
      expect(src.polls).toEqual([]);
    }
  });

  it("leaves out events of an answer that carry another name than the one that was allowed", async () => {
    const { pass, open, src } = await rig({ policy: { events: { deny: ["ops.secret.*"] } } });
    const at = (eventId: string, name: unknown) => ({ eventId, name, timestamp: "2027-01-01T00:00:00Z", data: {} });
    src.poll = (() => ({ resultType: "complete", events: [at("1", "deploy.done"), at("2", "secret.leaked"), at("3", 5), null], cursor: "c9" })) as never;
    expect((await pass("events/poll", { name: "deploy.done" })).result).toMatchObject({ cursor: "c9", events: [{ eventId: "1" }] });
    const sub = open("deploy.done", { cursor: "c0" });
    await until(() => sub.getSnapshot().cursor === "c9", "the poll");
    expect(sub.getSnapshot().events.map((e) => e.eventId)).toEqual(["1"]);
  });
});

describe("approval of events", () => {
  it("asks once for a subscription, not at each poll, and says which event and arguments", async () => {
    const handler = vi.fn(() => "allow" as const);
    const { open, src } = await rig({ policy: { events: { approve: ["ops.incident.*"] } }, approval: { handler, discovery: "annotated" } });
    const sub = open("incident.created", {}, { sev: "P1" });
    await until(() => src.polls.length > 5, "several polls");
    expect(sub.getSnapshot().status).toBe("live");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]).toMatchObject([{ kind: "event", server: "ops", target: "incident.created", args: { sev: "P1" } }]);
    open("incident.created", {}, { sev: "P2" });
    await until(() => handler.mock.calls.length === 2, "other arguments to be asked about");
  });

  it("a refusal ends the subscription; passed-through polls are asked about once too", async () => {
    let say: "allow" | "deny" = "deny";
    const handler = vi.fn(() => say);
    const { gate, open, pass } = await rig({ policy: { events: { approve: ["ops.*"] } }, approval: { handler, discovery: "annotated" } });
    const sub = open("deploy.done");
    await sub.done;
    expect(sub.getSnapshot().error).toMatchObject({ code: -32003 });
    expect((await gate.client.listEvents("ops"))[0]).toMatchObject({ _meta: { requiresApproval: true } });
    say = "allow";
    handler.mockClear();
    for (let i = 0; i < 3; i++) expect((await pass("events/poll", { name: "deploy.done", arguments: { a: 1 } })).error).toBeUndefined();
    expect(handler.mock.calls).toMatchObject([[{ kind: "extension", target: "events/poll", args: { name: "deploy.done", arguments: { a: 1 } } }]]);
  });

  it("discovery 'hidden' leaves an approval-gated type out of the passed-through listing only", async () => {
    const { gate, pass } = await rig({ policy: { events: { approve: ["ops.secret.*"] } }, approval: { handler: () => "allow", discovery: "hidden" } });
    expect(names((await pass("events/list")).result.events)).toEqual(["incident.created", "deploy.done"]);
    expect(names(await gate.client.listEvents("ops"))).toContain("secret.leaked");
  });

  it("shows the approver a webhook's callback URL but never its secret", async () => {
    const handler = vi.fn(() => "deny" as const);
    const { pass } = await rig({ policy: { events: { approve: ["ops.*"] } }, approval: { handler } });
    await pass("events/subscribe", { name: "deploy.done", delivery: { mode: "webhook", url: "https://h.example/x", secret: "whsec_topsecret" } });
    expect(handler.mock.calls).toMatchObject([[{ args: { name: "deploy.done", deliveryUrl: "https://h.example/x" } }]]);
    expect(JSON.stringify(handler.mock.calls)).not.toContain("topsecret");
  });

  it("the memory is per tenant and principal, ends after an idle hour, and is dropped with the upstream", async () => {
    let t = 0;
    const ask = vi.fn(async () => {});
    const a = eventApprovals(ask, () => t);
    const poll = (context?: object, method = "events/poll") => a.onApprove({ kind: "event", server: "ops", target: "e", method, args: {}, context: context as never, destructive: false, readOnly: false });
    await Promise.all([poll(), poll()]); // at the same time: one question
    await poll();
    expect(ask).toHaveBeenCalledTimes(1);
    await poll({ partition: "b" });
    await poll({ meta: { principal: "bob" } });
    expect(ask).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i++) (t += 3_000_000, await poll()); // never idle for an hour
    await poll(undefined, "notifications/events/event");
    await poll(undefined, "events/unsubscribe");
    expect(ask).toHaveBeenCalledTimes(3);
    t += 3_600_001;
    await poll();
    expect(ask).toHaveBeenCalledTimes(4);
    await a.onApprove({ kind: "event", server: "other", target: "e", method: "events/poll", args: {}, destructive: false, readOnly: false });
    expect(ask).toHaveBeenCalledTimes(5);
    a.dropServer("ops");
    await poll();
    expect(ask).toHaveBeenCalledTimes(6);
    await a.onApprove({ kind: "event", server: "other", target: "e", method: "events/poll", args: {}, destructive: false, readOnly: false });
    expect(ask).toHaveBeenCalledTimes(6); // only the dropped upstream was forgotten
  });

  it("an approval is for one callback URL; the upstream's own notices ask nothing", async () => {
    const ask = vi.fn(async () => {});
    const a = eventApprovals(ask);
    const hook = (deliveryUrl: string) => a.onApprove({ kind: "extension", server: "ops", target: "events/subscribe", method: "events/subscribe", args: { name: "e", deliveryUrl }, destructive: false, readOnly: false });
    await hook("https://a.example/x");
    await hook("https://a.example/x");
    expect(ask).toHaveBeenCalledTimes(1);
    await hook("https://evil.example/x");
    expect(ask).toHaveBeenCalledTimes(2);
    for (const method of ["notifications/events/terminated", "notifications/events/delivery_status"]) await a.onApprove({ kind: "event", server: "ops", target: "never-asked", method, args: {}, destructive: false, readOnly: false });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("remembers the 1000 approvals used last", async () => {
    const ask = vi.fn(async () => {});
    const a = eventApprovals(ask);
    const poll = (n: number) => a.onApprove({ kind: "event", server: "ops", target: "e", method: "events/poll", args: { n }, destructive: false, readOnly: false });
    for (let n = 0; n < 1000; n++) await poll(n);
    await poll(0); // used again: now the newest
    expect(ask).toHaveBeenCalledTimes(1000);
    await poll(1000); // pushes out the one that was idle longest
    await poll(0);
    expect(ask).toHaveBeenCalledTimes(1001);
    await poll(1);
    expect(ask).toHaveBeenCalledTimes(1002);
  }, 60_000);
});

describe("redaction of events", () => {
  const redact = [{ pattern: "sk-\\w+" }, { pattern: "\\d{4}-" }, { pattern: "evt_\\d+|c\\d+|incident" }];

  it("rewrites data but not what routes the event, so resume and dedupe keep working", async () => {
    const { open, src } = await rig({ redact });
    const sub = open("incident.created");
    await live(sub);
    src.emit("incident.created", { key: "sk-abc", note: "see incident evt_1" });
    src.emit("incident.created", { key: "sk-def" });
    await until(() => sub.getSnapshot().delivered === 2, "both events");
    const [first] = sub.getSnapshot().events;
    expect(first).toMatchObject({ eventId: "evt_1", name: "incident.created", data: { key: "[REDACTED]", note: "see [REDACTED] [REDACTED]" } });
    expect(first!.timestamp).toMatch(/^\d{4}-/);
    expect(sub.getSnapshot().cursor).toBe("c2");
    expect(src.polls.every((p) => p.cursor == null || /^c\d$/.test(String(p.cursor)))).toBe(true);
  });

  it("caches a listing redacted, once, with names and schemas as they are", async () => {
    const { gate, src } = await rig({ redact: [{ pattern: "incident|happened", replacement: "<happened>" }] });
    src.spec.types[0] = { name: "incident.created", description: "incident" };
    const [first] = await gate.client.listEvents("ops", { force: true });
    expect(first).toMatchObject({ name: "incident.created", description: "<happened>" });
    expect(gate.client.cache.getSnapshot({ kind: "eventList", server: "ops" })!.data).toContainEqual(first);
  });

  it.skipIf(!hasSdk)("covers the error that ends a stream, which also passes an open breaker and a spent allowance", async () => {
    const ask = vi.fn(() => "allow" as const);
    const audit: Array<{ target: string; outcome: string }> = [];
    const { open, src } = await rig({
      eventsSdk,
      redact: [{ pattern: "sk-\\w+" }],
      policy: { events: { approve: ["ops.*"] } },
      approval: { handler: ask },
      rateLimit: { eventsPerMinute: 1, concurrency: 1 },
      circuitBreaker: { threshold: 1, cooldownMs: 60_000 },
      audit: (e) => void audit.push(e),
    });
    const sub = open("incident.created", { mode: "stream" });
    await live(sub);
    const other = open("deploy.done"); // its failing poll opens the breaker
    src.fail();
    await until(() => audit.some((e) => e.target === "deploy.done" && e.outcome === "error"), "the failure");
    other.close();
    src.terminate({ code: -32024, message: "revoked for sk-abc", data: { key: "sk-abc" } });
    await sub.done;
    const error = sub.getSnapshot().error!;
    expect(error).toMatchObject({ code: -32024, message: "revoked for [REDACTED]", data: { key: "[REDACTED]" } });
    expect(error.stack ?? "").not.toContain("sk-abc");
    expect(ask).toHaveBeenCalledTimes(2); // one for each subscription
  });

  it("does the same for passed-through requests, and keeps the names and schemas of a listing", async () => {
    const { pass, src } = await rig({ redact });
    src.spec.types[0] = { name: "incident.created", description: "an incident sk-xyz", inputSchema: { type: "object", properties: { kind: { enum: ["incident"] } } } };
    const [type] = (await pass("events/list")).result.events;
    expect(type).toMatchObject({ name: "incident.created", description: "an [REDACTED] [REDACTED]", inputSchema: { properties: { kind: { enum: ["incident"] } } } });
    src.emit("incident.created", { key: "sk-abc" });
    const { result } = await pass("events/poll", { name: "incident.created", cursor: "c0" });
    expect(result).toMatchObject({ cursor: "c1", events: [{ eventId: "evt_1", name: "incident.created", data: { key: "[REDACTED]" } }] });
  });
});

describe("rateLimit.eventsPerMinute", () => {
  it("slows the gate's own polling down and keeps it live; close and drain do not wait for the turn", async () => {
    const { gate, open, src } = await rig({ rateLimit: { eventsPerMinute: 3 } });
    const sub = open("incident.created");
    const other = open("deploy.done");
    await until(() => src.polls.filter((p) => p.name === "incident.created").length === 3 && src.polls.filter((p) => p.name === "deploy.done").length === 3, "both allowances");
    await new Promise((r) => setTimeout(r, 60));
    expect(src.polls.length).toBe(6);
    expect(sub.getSnapshot().status).toBe("live");
    const t0 = Date.now();
    other.close();
    await gate.client.drain();
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(sub.getSnapshot().status).toBe("closed");
  });

  it("refuses a passed-through request at once, with what a client needs to retry", async () => {
    const { pass } = await rig({ rateLimit: { eventsPerMinute: 2 } });
    for (let i = 0; i < 2; i++) expect((await pass("events/poll", { name: "deploy.done" })).error).toBeUndefined();
    expect((await pass("events/poll", { name: "deploy.done" })).error).toMatchObject({ code: -32025, data: { limit: "eventsPerMinute", max: 2, retryAfterMs: expect.any(Number) } });
    expect((await pass("events/poll", { name: "deploy.done", arguments: { other: true } })).error).toBeUndefined();
    expect((await pass("events/list")).error).toBeUndefined();
  });

  it("counts any 60 seconds, for each tenant, and lets waiters of a removed upstream go", async () => {
    let t = 0;
    const rl = eventRateLimit(2, () => t);
    const run = (over: Partial<Operation> = {}) => rl.interceptor({ kind: "extension", peer: "ops", target: "events/poll", args: { name: "e" }, state: {}, ...over } as Operation, async () => "ok");
    await run();
    t = 30_000;
    await run();
    t = 59_999;
    await expect(run()).rejects.toMatchObject({ code: -32025, data: { retryAfterMs: 1 } });
    await expect(run({ context: { partition: "b" } })).resolves.toBe("ok");
    t = 60_000;
    await expect(run()).resolves.toBe("ok");
    await expect(run()).rejects.toMatchObject({ data: { retryAfterMs: 30_000 } });
    const own = { kind: "event", target: "e", method: "events/poll", args: {} } as Partial<Operation>;
    const waiting = run(own);
    rl.dropServer("ops");
    await expect(waiting).resolves.toBe("ok");
  });

  /** A passed-through poll for `e` with these arguments; false when it was refused. */
  const limiter = (perMinute: number, now: () => number) => {
    const rl = eventRateLimit(perMinute, now);
    const poll = (n: unknown, context?: object, peer = "ops") =>
      rl.interceptor({ kind: "extension", peer, target: "events/poll", args: { name: "e", arguments: { n } }, context, state: {} } as Operation, async () => true).catch(() => false) as Promise<boolean>;
    const fill = async (count: number, context?: object) => (await Promise.all(Array.from({ length: count }, (_, i) => poll(`x${i}`, context)))).filter(Boolean).length;
    return { rl, poll, fill };
  };

  it("inventing arguments brings a consumer no more than 1000 allowances, and costs nobody else theirs", async () => {
    let t = 0;
    const { poll, fill } = limiter(2, () => t);
    expect(await poll("mine", { partition: "attacker" })).toBe(true);
    expect(await fill(1100, { partition: "attacker" })).toBe(999 + 2); // one each, then one shared allowance
    expect(await poll("mine", { partition: "attacker" })).toBe(true); // who has an allowance keeps it
    expect(await poll("new", { partition: "b" })).toBe(true);
    t = 60_001; // all idle: cleaned up, and there is room again
    expect(await fill(1000, { partition: "attacker" })).toBe(1000);
  }, 60_000);

  it("with 10,000 subscriptions in all, new ones of an upstream share an allowance; dropServer makes room", async () => {
    const { rl, poll, fill } = limiter(2, () => 0);
    for (let c = 0; c < 10; c++) expect(await fill(1000, { partition: `p${c}` })).toBe(1000);
    expect([await poll(1, { partition: "late" }), await poll(2, { partition: "later" }), await poll(3, { partition: "last" })]).toEqual([true, true, false]);
    expect(await poll(1, { partition: "late" }, "other")).toBe(true); // another upstream's share
    expect(await poll("x0", { partition: "p3" })).toBe(true);
    rl.dropServer("ops");
    expect(await fill(3, { partition: "last" })).toBe(3);
  }, 60_000);

  it("forgets idle subscriptions after a minute, and keeps digests, not arguments", async () => {
    let t = 0;
    const set = vi.spyOn(Map.prototype, "set");
    const { poll } = limiter(1, () => t);
    await poll("A".repeat(100_000));
    const keys = set.mock.calls.map(([k]) => String(k));
    const made = set.mock.contexts.find((m, i) => typeof (set.mock.calls[i]![1] as { times?: unknown } | null)?.times === "object") as Map<string, unknown>;
    set.mockRestore();
    expect(Math.max(...keys.map((k) => k.length))).toBeLessThan(200);
    expect(made.size).toBe(1);
    t = 60_001;
    await poll("other");
    expect(made.size).toBe(1);
  });

  it.skipIf(!hasSdk)("holds a pushed stream back without losing events, and the other rules reach pushed events", async () => {
    const handler = vi.fn(() => "allow" as const);
    const { open, src } = await rig({ eventsSdk, rateLimit: { eventsPerMinute: 3 }, redact: [{ pattern: "sk-\\w+" }], policy: { events: { approve: ["ops.*"] } }, approval: { handler } });
    const sub = open("incident.created", { mode: "stream" });
    await live(sub);
    for (let n = 1; n <= 4; n++) src.emit("incident.created", { n, key: "sk-abc" });
    await until(() => sub.getSnapshot().delivered === 2, "the two events the minute has room for"); // the opening took one
    await new Promise((r) => setTimeout(r, 50));
    expect(sub.getSnapshot()).toMatchObject({ delivered: 2, status: "live", cursor: "c2" }); // events 3 and 4 wait, behind the cursor
    expect(sub.getSnapshot().events[0]!.data).toEqual({ n: 1, key: "[REDACTED]" });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
