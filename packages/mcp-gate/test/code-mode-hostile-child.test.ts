// The parent side of the sandbox against a HOSTILE child: a fake process that sends whatever it likes. (The real child
// cannot be made to misbehave from inside QuickJS, so this is the only way to test that the parent does not rely on it.)
import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const state: { child?: EventEmitter & { sent: any[]; killed: string[] } } = {};
vi.mock("node:child_process", async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    fork: () => {
      const c: any = new EventEmitter();
      c.sent = [];
      c.killed = [];
      c.send = (m: unknown) => c.sent.push(m);
      c.kill = (s: string) => c.killed.push(s);
      state.child = c;
      return c;
    },
  };
});
import { CPU_GRACE_MS, runInSandbox, type SandboxRun } from "../src/code-mode/sandbox.js";
import { resolveCodeMode } from "../src/code-mode/config.js";

const limits = resolveCodeMode(true)!.limits;
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function start(over: Partial<SandboxRun> = {}) {
  state.child = undefined;
  const onCall = vi.fn(async () => ({ ok: true as const, json: "1" }));
  const onRefused = vi.fn();
  const p = runInSandbox({ source: "x", manifest: { up: ["echo"] }, limits: { ...limits, timeoutMs: 1500 }, onCall, onRefused, ...over });
  await vi.waitFor(() => expect(state.child).toBeDefined(), { timeout: 10_000 });
  await tick();
  const c = state.child!;
  c.emit("message", { t: "ready" });
  await tick();
  return { c, p, onCall, onRefused };
}

describe("a hostile child cannot widen what the parent does", () => {
  it("a call to anything outside the manifest is refused before onCall, whatever the name (prototype names included), and reported", async () => {
    const { c, p, onCall, onRefused } = await start();
    for (const [i, [server, tool]] of [["up", "secret"], ["__proto__", "push"], ["constructor", "x"], ["up", "toString"], ["up", "__proto__"], ["other", "echo"]].entries())
      c.emit("message", { t: "call", id: i + 1, server, tool, args: "{}" });
    await tick();
    expect(onCall).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledTimes(6);
    expect(c.sent.slice(1).map((m) => m.code)).toEqual(Array(6).fill("unknown_tool"));
    c.emit("message", { t: "done", ok: true, result: "1" });
    expect((await p).ok).toBe(true);
  });

  it("a call inside the manifest does reach onCall, with the parent's own sequence number", async () => {
    const { c, p, onCall } = await start();
    c.emit("message", { t: "call", id: 99, server: "up", tool: "echo", args: '{"a":1}' });
    await tick();
    expect(onCall).toHaveBeenCalledWith("up", "echo", '{"a":1}', 1);
    c.emit("message", { t: "done", ok: true, result: "1" });
    await p;
  });

  it("more calls than maxCalls ends the run and kills the child, however many the child claims it made", async () => {
    const { c, p, onCall } = await start({ limits: { ...limits, maxCalls: 3, timeoutMs: 1500 } });
    for (let i = 1; i <= 10; i++) c.emit("message", { t: "call", id: i, server: "up", tool: "echo", args: "{}" });
    const o = await p;
    expect(o.error?.code).toBe("limit_calls");
    expect(onCall.mock.calls.length).toBeLessThanOrEqual(3);
    expect(c.killed).toContain("SIGKILL");
  });

  it("forged or malformed messages (a reply, an approval, junk, a call with a bad id) neither answer anything nor run anything", async () => {
    const { c, p, onCall } = await start();
    for (const m of [{ t: "reply", id: 1, ok: true, json: "1" }, { t: "approval", approve: true }, "string", null, [1], { t: "call", id: 1, server: "up", tool: "echo" }, { t: "ready" }]) c.emit("message", m);
    await tick();
    expect(onCall).not.toHaveBeenCalled();
    c.emit("message", { t: "call", id: "x", server: "up", tool: "echo", args: "{}" });
    const o = await p;
    expect(o.ok).toBe(false);
    expect(c.killed).toContain("SIGKILL");
  });

  it("a flood of multi-byte logs and an oversized result are cut to the limits in BYTES", async () => {
    const { c, p } = await start();
    for (let i = 0; i < 1000; i++) c.emit("message", { t: "log", line: "é".repeat(5000) });
    c.emit("message", { t: "done", ok: true, result: "é".repeat(100_000) });
    const o = await p;
    expect(Buffer.byteLength(o.logs)).toBeLessThanOrEqual(limits.maxLogBytes);
    expect(o.logsTruncated).toBe(true);
    expect(Buffer.byteLength(o.result!)).toBeLessThanOrEqual(limits.maxResultBytes);
    expect(o.truncated).toBe(true);
  });

  it("a child that exits early, or stays silent, ends the run with an error and is killed", async () => {
    const early = await start();
    early.c.emit("exit", 0, null);
    expect((await early.p).error?.code).toBe("sandbox_crashed");
    const silent = await start({ limits: { ...limits, timeoutMs: 300 } });
    const o = await silent.p;
    expect(o.error?.code).toBe("timeout");
    expect(silent.c.killed).toContain("SIGKILL");
  });

  it("an answer from onCall that arrives after the run has ended is not sent to the (dead) child", async () => {
    let release!: (v: { ok: true; json: string }) => void;
    const onCall = vi.fn(() => new Promise<{ ok: true; json: string }>((r) => (release = r)));
    const { c, p } = await start({ onCall: onCall as never, limits: { ...limits, timeoutMs: 300 } });
    c.emit("message", { t: "call", id: 1, server: "up", tool: "echo", args: "{}" });
    await p;
    release({ ok: true, json: "1" });
    await tick();
    expect(c.sent.filter((m) => m.t === "reply")).toHaveLength(0);
  });

  // #137: the parent's own compute clock. (The real child reports `busy` before it enters the engine and `idle` after.)
  describe("the compute budget is kept by the parent too", () => {
    const cpu = { ...limits, cpuMs: 200, timeoutMs: 20_000 };
    it("a child that says it is computing and then goes quiet is killed with limit_cpu, well before the wall clock", async () => {
      const { c, p } = await start({ limits: cpu });
      const t0 = Date.now();
      c.emit("message", { t: "busy" });
      const o = await p;
      expect(o.error).toEqual({ code: "limit_cpu", message: "the program computed for more than 200 ms (waiting on tool calls does not count)" });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(200);
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(c.killed).toContain("SIGKILL");
    });
    it("stretches of computing add up; the waits between them do not count", async () => {
      const { c, p } = await start({ limits: { ...cpu, cpuMs: 300 } });
      let over = false;
      void p.then(() => (over = true));
      // 150 ms stretches of computing with 400 ms waits. The budget (300 ms, plus the grace) covers three of them and
      // 1.2 s of waiting, which is free; the run ends in the fourth.
      for (let i = 0; i < 3; i++) {
        c.emit("message", { t: "busy" });
        await tick(150);
        c.emit("message", { t: "idle", ms: 150 });
        await tick(400);
        expect(over).toBe(false);
      }
      const t0 = Date.now();
      c.emit("message", { t: "busy" });
      const o = await p;
      expect(o.error?.code).toBe("limit_cpu");
      expect(Date.now() - t0).toBeLessThan(CPU_GRACE_MS + 300); // not a fresh allowance: only what was left
    });
    it("short stretches that the child keeps reporting cannot run past the budget either", async () => {
      const { c, p } = await start({ limits: cpu });
      for (let i = 0; i < 40; i++) {
        c.emit("message", { t: "busy" });
        await tick(40);
        c.emit("message", { t: "idle" }); // no figure: the parent's own measurement is used
      }
      expect((await p).error?.code).toBe("limit_cpu");
    });
    it("a child cannot buy time by under-reporting forever: only the stretch it is in is on its word", async () => {
      // `idle` with a tiny figure lowers what is counted, but a stretch that never ends is still timed here.
      const { c, p } = await start({ limits: cpu });
      c.emit("message", { t: "busy" });
      await tick(50);
      c.emit("message", { t: "idle", ms: 0 });
      c.emit("message", { t: "idle", ms: -5 }); // ignored: not computing
      c.emit("message", { t: "busy" });
      c.emit("message", { t: "busy" }); // ignored: already computing
      expect((await p).error?.code).toBe("limit_cpu");
    });
    it("a run that finishes inside the budget is not affected, and the timer does not outlive it", async () => {
      const { c, p } = await start({ limits: cpu });
      c.emit("message", { t: "busy" });
      c.emit("message", { t: "done", ok: true, result: "1" });
      expect((await p).ok).toBe(true);
      await tick(cpu.cpuMs + CPU_GRACE_MS + 200); // past the budget and the grace: nothing fires on the finished run
      expect(c.killed).toEqual(["SIGKILL"]);
    });
  });
});
