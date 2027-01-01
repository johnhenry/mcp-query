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
    a.dropServer("ops");
    await poll();
    expect(ask).toHaveBeenCalledTimes(5);
  });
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
