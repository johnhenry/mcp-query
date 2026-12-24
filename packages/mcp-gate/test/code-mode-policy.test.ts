// Code mode: `policy`, approval, `rateLimit` and `limits.maxRunsPerPrincipal` for gate_execute and gate_search_api
// THEMSELVES (#138). How the calls made inside a program are judged is in code-mode.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { CallAuditEntry } from "@johnhenry/mcp-query";
import type { AuthzRequest } from "@johnhenry/mcp-query/server";
import { createGate, validateGateConfig, type GateConfig, type GatePolicyRules } from "../src/index.js";
import { resolveCodeMode } from "../src/code-mode/config.js";
import { codeModePolicy } from "../src/code-mode/index.js";
import { rawUpstream, text, type RawTool } from "./helpers/rawUpstream.js";

vi.setConfig({ testTimeout: 60_000 });
const until = (f: () => void) => vi.waitFor(f, { timeout: 20_000, interval: 25 });

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => {});
});

const EXEC = "gate_execute";
const SEARCH = "gate_search_api";
type Payload = { ok: boolean; result?: unknown; error?: { code: string; message: string } };

/** A gate with one upstream: `t` answers at once, `wait` when `release()` is called. */
async function rig(config: Partial<GateConfig> = {}) {
  const audit: CallAuditEntry[] = [];
  const waiting: Array<() => void> = [];
  const tools: RawTool[] = [
    { name: "t", handler: () => text("hi") },
    { name: "wait", handler: async () => (await new Promise<void>((r) => waiting.push(r)), text("done")) },
  ];
  const up = rawUpstream(tools);
  const gate = await createGate({ audit: (e) => audit.push(e), codeMode: true, upstreams: { up: { transport: up.transport } }, ...config });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await gate.server.connect(st);
  const consumer = new Client({ name: "c", version: "1" }, { capabilities: {} });
  await consumer.connect(ct);
  closers.push(async () => {
    for (const w of waiting) w();
    await consumer.close();
    await gate.close();
    await up.close();
  });
  const call = async (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>, signal?: AbortSignal) =>
    ((await consumer.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }, signal ? { signal } : undefined)) as { content: Array<{ text: string }> }).content[0]!.text;
  return {
    gate,
    audit,
    up,
    waiting,
    release: () => {
      for (const w of waiting.splice(0)) w();
    },
    direct: (meta?: Record<string, unknown>) => call("up.t", {}, meta),
    search: (meta?: Record<string, unknown>) => call(SEARCH, {}, meta),
    run: async (code: string, meta?: Record<string, unknown>, signal?: AbortSignal) => JSON.parse(await call(EXEC, { code }, meta, signal)) as Payload,
    entries: (target: string) => audit.filter((e) => e.server === "gate" && e.target === target),
  };
}
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: { message: string; code?: number }) => ({ message: e.message, code: e.code }));

/** Start `n` runs that wait on the upstream; resolves once they all do. */
const hold = async (r: Awaited<ReturnType<typeof rig>>, n: number, meta?: Record<string, unknown>) => {
  const target = r.waiting.length + n;
  const runs = Array.from({ length: n }, () => r.run("return await gate.up.wait({})", meta));
  for (const run of runs) run.catch(() => {}); // a test may end while they are still held
  await until(() => expect(r.waiting).toHaveLength(target));
  return runs;
};

describe("policy for the two tools themselves", () => {
  it("a policy that denies everything denies a run and a search, like a direct call, and nothing starts", async () => {
    const r = await rig({ policy: (req) => (req.kind === "list" ? "allow" : "deny") });
    expect(await failure(r.direct())).toEqual({ message: "denied: call up.t", code: -32003 });
    // The program of the issue's reproduction, which used to return { ok: true, result: 499999500000 }.
    expect(await failure(r.run("let n=0; for (let i=0;i<1e6;i++) n+=i; return n"))).toEqual({ message: "denied: call gate.gate_execute", code: -32003 });
    expect(await failure(r.search())).toEqual({ message: "denied: call gate.gate_search_api", code: -32003 });
    expect(r.entries(EXEC)).toMatchObject([{ kind: "call", outcome: "denied", error: "denied: call gate.gate_execute" }]);
    expect(r.entries(SEARCH)).toMatchObject([{ outcome: "denied" }]);
  });

  it("a function policy sees the tool, its arguments, the caller and the tenant", async () => {
    const seen: AuthzRequest[] = [];
    const r = await rig({ policy: (req) => (seen.push(req), req.context?.meta?.principal === "bob" ? "deny" : "allow") });
    expect((await r.run("return await gate.up.t({})", { principal: "alice", partition: "acme" })).result).toBe("hi");
    const outer = seen.find((q) => q.target === EXEC)!;
    expect(outer).toMatchObject({
      kind: "call",
      server: "gate",
      args: { code: "return await gate.up.t({})" },
      destructive: true,
      readOnly: false,
      context: { partition: "acme", meta: { principal: "alice" }, routing: { method: "tools/call", name: EXEC } },
    });
    expect(outer.context?.run).toBeUndefined();
    await r.search({ principal: "alice" });
    expect(seen.find((q) => q.target === SEARCH)).toMatchObject({ kind: "call", server: "gate", destructive: false, readOnly: true });
    expect((await failure(r.run("return 1", { principal: "bob" })))?.message).toBe("denied: call gate.gate_execute");
    expect(r.entries(EXEC).at(-1)).toMatchObject({ outcome: "denied", principal: "bob" });
  });

  it("a deny glob stops one tool or both", async () => {
    const one = await rig({ policy: { deny: ["gate.gate_execute"] } });
    expect((await failure(one.run("return 1")))?.message).toBe("denied: call gate.gate_execute");
    expect(await one.search()).toContain("up");
    const both = await rig({ policy: { deny: ["gate.*"] } });
    expect((await failure(both.run("return 1")))?.code).toBe(-32003);
    expect((await failure(both.search()))?.code).toBe(-32003);
    expect(await both.direct()).toBe("hi");
  });

  it("an existing allow list that names neither tool keeps allowing both, and still judges the calls inside", async () => {
    const r = await rig({ policy: { allow: ["up.t"] } });
    expect((await r.run("return await gate.up.t({})")).result).toBe("hi");
    expect((await r.run("return Object.keys(gate.up)")).result).toEqual(["t"]);
    expect(await r.search()).toContain("up");
  });

  it("denyDestructive keeps judging the calls a program makes, not the program", async () => {
    const r = await rig({ policy: { denyDestructive: true } });
    expect((await r.run("return await gate.up.t({})")).result).toBe("hi");
  });

  it("the declarative rules, one by one", async () => {
    const verdict = async (rules: GatePolicyRules, target: string) => codeModePolicy(rules)({ kind: "call", server: "gate", target, destructive: target === EXEC, readOnly: target === SEARCH });
    const both = async (rules: GatePolicyRules) => [await verdict(rules, EXEC), await verdict(rules, SEARCH)];
    expect(await both({})).toEqual(["allow", "allow"]);
    expect(await both({ allow: [] })).toEqual(["allow", "allow"]);
    expect(await both({ allow: ["github.*"], denyDestructive: true })).toEqual(["allow", "allow"]);
    // An allow list that names either tool is about code mode, so it decides for both.
    expect(await both({ allow: ["github.*", "gate.gate_search_api"] })).toEqual(["deny", "allow"]);
    expect(await both({ allow: ["*"] })).toEqual(["allow", "allow"]);
    expect(await both({ allow: ["github.*"], deny: ["*_execute"] })).toEqual(["deny", "allow"]);
    expect(await both({ approve: ["gate.gate_execute"] })).toEqual(["approve", "allow"]);
    expect(await both({ approve: ["github.*"] })).toEqual(["allow", "allow"]);
  });

  it("an approve glob holds the run for a person; a refusal is audited as denied and nothing runs", async () => {
    const r = await rig({ policy: { approve: ["gate.gate_execute"] }, approval: {} });
    const first = r.run("return await gate.up.t({})");
    await until(() => expect(r.gate.approvals!.list()).toHaveLength(1));
    const item = r.gate.approvals!.list()[0]!;
    expect((item.payload as { request: { target: string; args: unknown } }).request).toMatchObject({ target: EXEC, args: { code: "return await gate.up.t({})" } });
    expect(r.up.calls).toHaveLength(0);
    r.gate.approvals!.resolve(item.id, { action: "approve" });
    expect((await first).result).toBe("hi");
    const second = failure(r.run("return 1"));
    await until(() => expect(r.gate.approvals!.list()).toHaveLength(1));
    r.gate.approvals!.resolve(r.gate.approvals!.list()[0]!.id, { action: "deny", reason: "not now" });
    expect((await second)?.message).toBe("denied: call gate.gate_execute not approved (not now)");
    expect(r.entries(EXEC).map((e) => e.outcome)).toEqual(["ok", "denied"]);
  });

  it("without a policy nothing is judged and each call has one audit entry, as before", async () => {
    const r = await rig();
    expect((await r.run("return 1")).result).toBe(1);
    await r.search();
    expect(r.entries(EXEC).map((e) => [e.kind, e.outcome])).toEqual([["call", "ok"]]);
    expect(r.entries(SEARCH).map((e) => [e.kind, e.outcome])).toEqual([["list", "ok"]]);
  });
});

describe("rateLimit for the two tools themselves", () => {
  /** Fails instead of hanging when the gate queues the call. */
  const soon = <T,>(p: Promise<T>): Promise<T> => Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error("still waiting")), 10_000).unref())]);

  it("callers of one tenant do not hold each other's slots: one at its limit leaves runs and searches to the other", async () => {
    const r = await rig({ rateLimit: { concurrency: 2 } });
    const alice = { partition: "acme", principal: "alice" };
    const bob = { partition: "acme", principal: "bob" };
    const held = await hold(r, 2, alice);
    expect((await soon(r.run("return 1", alice))).error?.code).toBe("busy");
    expect((await soon(r.run("return 2", bob))).result).toBe(2);
    expect(await soon(r.search(bob))).toContain("up");
    expect(await soon(r.search(alice))).toContain("up");
    r.release();
    for (const p of await Promise.all(held)) expect(p.ok).toBe(true);
  });

  it("a run over the limit is refused at once and audited, not queued; another tenant's gets in", async () => {
    const r = await rig({ rateLimit: { concurrency: 1 } });
    const held = await hold(r, 1, { partition: "a" });
    for (let i = 0; i < 3; i++) {
      expect((await soon(r.run("return 2", { partition: "a" }))).error).toEqual({ code: "busy", message: "1 programs are already running for this caller (the gate's rate limit is 1); try again shortly" });
    }
    expect((await soon(r.run("return 3", { partition: "b" }))).result).toBe(3);
    expect(r.entries(EXEC).filter((e) => e.outcome === "error").map((e) => e.error)).toEqual(Array(3).fill(expect.stringMatching(/^busy: 1 programs/)));
    r.release();
    expect((await held[0]!).result).toBe("done");
    expect((await soon(r.run("return 2", { partition: "a" }))).result).toBe(2); // the refusals took no slot
  });

  it("callers with neither a principal nor a partition share one bucket", async () => {
    const r = await rig({ rateLimit: { concurrency: 2 } });
    await hold(r, 2);
    expect((await soon(r.run("return 1"))).error?.code).toBe("busy");
    expect((await soon(r.run("return 1", { principal: "alice" }))).result).toBe(1);
  });

  it("a run that throws or is cancelled gives its slot back", async () => {
    const r = await rig({ rateLimit: { concurrency: 1 }, codeMode: { limits: { maxConcurrentRuns: 1 } } });
    const alice = { principal: "alice" };
    expect((await soon(r.run("throw new Error('no')", alice))).ok).toBe(false);
    expect((await soon(r.run("return 1", alice))).result).toBe(1);
    const stop = new AbortController();
    const cancelled = failure(r.run("return await gate.up.wait({})", alice, stop.signal));
    await until(() => expect(r.waiting).toHaveLength(1));
    stop.abort();
    expect(await cancelled).toBeDefined();
    await until(() => expect(r.entries(EXEC).at(-1)?.error).toMatch(/^cancelled/));
    expect((await soon(r.run("return 2", alice))).result).toBe(2);
  });

  it("a keyFn that throws refuses the run and the search, audited, and takes no slot", async () => {
    let broken = true;
    const r = await rig({ codeMode: { limits: { maxConcurrentRuns: 1 } }, rateLimit: { concurrency: 1, keyFn: () => { if (broken) throw new Error("no key"); return "k"; } } });
    expect((await failure(r.run("return 1")))?.message).toMatch(/no key/);
    expect((await failure(r.search()))?.message).toMatch(/no key/);
    expect(r.entries(EXEC)).toMatchObject([{ outcome: "error", error: "no key" }]);
    expect(r.entries(SEARCH)).toMatchObject([{ outcome: "error", error: "no key" }]);
    broken = false;
    expect((await r.run("return 1")).result).toBe(1);
    expect(await r.search()).toContain("up");
  });

  it("uses the configured keyFn, and a key that ignores the server does not deadlock a run against its own calls", async () => {
    const keys: string[] = [];
    const r = await rig({ rateLimit: { concurrency: 1, keyFn: (op) => (keys.push(`${op.peer}.${op.context?.routing?.name}`), "everything") } });
    expect((await r.run("return await gate.up.t({})")).result).toBe("hi");
    expect(keys).toEqual(["gate.gate_execute", "up.up.t"]);
  });
});

describe("limits.maxRunsPerPrincipal", () => {
  it("one principal cannot take every slot: with the defaults its third run is refused and another caller still gets in", async () => {
    const r = await rig();
    const held = await hold(r, 2, { principal: "alice" });
    const third = await r.run("return 1", { principal: "alice" });
    expect(third.error).toEqual({ code: "busy", message: "you already have 2 programs running (the limit per caller is 2); try again shortly" });
    expect((await r.run("return 1", { principal: "bob" })).result).toBe(1);
    expect(r.entries(EXEC).find((e) => e.outcome === "error")).toMatchObject({ principal: "alice", error: expect.stringMatching(/^busy: you already have 2 programs/) });
    r.release();
    for (const p of await Promise.all(held)) expect(p.ok).toBe(true);
    expect((await r.run("return 1", { principal: "alice" })).result).toBe(1); // the slots came back
  });

  it("falls back to the partition; the principal wins when both are there", async () => {
    const r = await rig({ codeMode: { limits: { maxRunsPerPrincipal: 1 } } });
    await hold(r, 1, { partition: "acme" });
    expect((await r.run("return 1", { partition: "acme" })).error?.code).toBe("busy");
    expect((await r.run("return 1", { partition: "other" })).result).toBe(1);
    expect((await r.run("return 1", { partition: "acme", principal: "alice" })).result).toBe(1);
    expect((await r.run("return 1", { principal: "acme" })).result).toBe(1); // a principal is not a partition of the same name
  });

  it("a caller with neither is limited only by maxConcurrentRuns (4), and that refusal is audited too", async () => {
    const r = await rig();
    await hold(r, 4);
    expect((await r.run("return 1")).error).toEqual({ code: "busy", message: "4 programs are already running (the limit is 4); try again shortly" });
    expect(r.entries(EXEC)).toMatchObject([{ outcome: "error", error: expect.stringMatching(/^busy: 4 programs/) }]);
  });

  it("set to maxConcurrentRuns, one principal may use every slot, as before", async () => {
    const r = await rig({ codeMode: { limits: { maxConcurrentRuns: 3, maxRunsPerPrincipal: 3 } } });
    const held = await hold(r, 3, { principal: "alice" });
    r.release();
    for (const p of await Promise.all(held)) expect(p.ok).toBe(true);
  });

  it("defaults to half of maxConcurrentRuns, rounded up, and is validated like the other limits", () => {
    const of = (limits?: object) => resolveCodeMode({ limits })!.limits.maxRunsPerPrincipal;
    expect(of()).toBe(2);
    expect([1, 2, 3, 5, 64].map((maxConcurrentRuns) => of({ maxConcurrentRuns }))).toEqual([1, 1, 2, 3, 32]);
    expect(of({ maxConcurrentRuns: 2, maxRunsPerPrincipal: 2 })).toBe(2);
    const check = (maxRunsPerPrincipal: unknown) => () => validateGateConfig({ upstreams: {}, codeMode: { limits: { maxRunsPerPrincipal } } });
    expect(check(3)).not.toThrow();
    expect(check(0)).toThrow(/"maxRunsPerPrincipal" in codeMode\.limits must be an integer from 1 to 64/);
  });
});
