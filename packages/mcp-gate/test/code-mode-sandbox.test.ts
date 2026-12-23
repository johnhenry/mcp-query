// The code-mode sandbox on its own: a locked-down child process running QuickJS. These tests start real children.
import { afterAll, describe, expect, it, vi } from "vitest";
import { fork } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE_MODE_DEFAULTS, type ResolvedLimits } from "../src/code-mode/config.js";
import { runInSandbox, sandboxExecArgv, SANDBOX_FORK_OPTIONS, type HostCallReply, type SandboxOutcome } from "../src/code-mode/sandbox.js";

vi.setConfig({ testTimeout: 60_000 });

const manifest = { srv: ["echo", "slow", "boom"], "my-server": ["list-items"] };
async function run(source: string, limits: Partial<ResolvedLimits> = {}, onCall?: (s: string, t: string, a: string, seq: number) => Promise<HostCallReply>, signal?: AbortSignal): Promise<SandboxOutcome> {
  return runInSandbox({
    source,
    manifest,
    limits: { ...CODE_MODE_DEFAULTS, ...limits },
    signal,
    onCall: onCall ?? (async (_s, t, a) => (t === "boom" ? { ok: false, code: "tool_error", message: "it broke" } : { ok: true, json: JSON.stringify({ tool: t, args: JSON.parse(a) }) })),
  });
}
const result = (o: SandboxOutcome) => (o.result === undefined ? undefined : o.result === "" ? undefined : JSON.parse(o.result));

describe("results", () => {
  it("returns the value of `return`, as JSON", async () => {
    const o = await run("return { a: 1 + 1, b: [1, 2] }");
    expect(o.ok).toBe(true);
    expect(result(o)).toEqual({ a: 2, b: [1, 2] });
  });
  it("a single expression is returned too, and `await` works in it", async () => {
    expect(result(await run("(await gate.srv.echo({ x: 1 })).args.x"))).toBe(1);
    expect(result(await run("2 * 21"))).toBe(42);
  });
  it("returning nothing is ok with no result", async () => {
    const o = await run("const x = 1;");
    expect(o.ok).toBe(true);
    expect(o.result).toBe("");
  });
  it("captures console.log (any argument shapes) and returns it", async () => {
    const o = await run('console.log("a", 1, { b: 2 }); console.warn("w"); return 1');
    expect(o.logs).toBe('a 1 {"b":2}\nw');
  });
  it("caps the result and flags it", async () => {
    const o = await run('return "x".repeat(5000)', { maxResultBytes: 200 });
    expect(o.ok).toBe(true);
    expect(o.truncated).toBe(true);
    expect(o.result!.length).toBeLessThanOrEqual(200);
  });
  it("caps the log", async () => {
    const o = await run('for (let i = 0; i < 100; i++) console.log("line " + i); return 1', { maxLogBytes: 50 });
    expect(o.logs.length).toBeLessThanOrEqual(50);
    expect(o.logsTruncated).toBe(true);
  });
  it("a BigInt or a cycle in the result is an error, not a crash", async () => {
    expect((await run("return 10n")).error?.message).toMatch(/BigInt/);
    expect((await run("const a = {}; a.a = a; return a")).ok).toBe(false);
  });
});

describe("tool calls", () => {
  it("calls go through onCall with the server, tool, JSON arguments and a sequence number", async () => {
    const seen: unknown[] = [];
    const o = await run('const r = await gate.srv.echo({ q: "hi" }); const s = await gate["my-server"]["list-items"]({}); return [r, s]', {}, async (s, t, a, seq) => {
      seen.push([s, t, a, seq]);
      return { ok: true, json: JSON.stringify({ n: seq }) };
    });
    expect(result(o)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(seen).toEqual([["srv", "echo", '{"q":"hi"}', 1], ["my-server", "list-items", "{}", 2]]);
    expect(o.calls).toBe(2);
  });
  it("a failed call throws an Error with a .code the program can catch", async () => {
    const o = await run('try { await gate.srv.boom({}); } catch (e) { return { code: e.code, message: e.message, isError: e instanceof Error }; }');
    expect(result(o)).toEqual({ code: "tool_error", message: "it broke", isError: true });
  });
  it("calls can run in parallel", async () => {
    const o = await run("return (await Promise.all([1, 2, 3].map((i) => gate.srv.echo({ i })))).map((r) => r.args.i)");
    expect(result(o)).toEqual([1, 2, 3]);
  });
  it("arguments must be an object, and JSON", async () => {
    expect((await run('try { await gate.srv.echo("x") } catch (e) { return e.code }')).result).toBe('"invalid"');
    expect((await run("const a = {}; a.a = a; try { await gate.srv.echo(a) } catch (e) { return e.code }")).result).toBe('"invalid"');
  });
  it("a tool that is not in the manifest does not exist for the program", async () => {
    const o = await run("return await gate.srv.nope({})");
    expect(o.ok).toBe(false); // reading a tool that does not exist throws, naming what does exist
    expect(o.error?.code).toBe("unknown_tool");
    expect(o.error?.message).toMatch(/^gate\.srv\.nope is not available: it does not exist, or the gate does not offer it to you\. Tools on srv: echo, slow, boom \(gate_search_api shows signatures\)\. \(line 1, column \d+\)$/);
    expect(result(await run('return ["nope" in gate.srv, "other" in gate, Object.keys(gate), Object.keys(gate.srv)]'))).toEqual([false, false, ["srv", "my-server"], ["echo", "slow", "boom"]]);
    expect((await run("return gate.other.x({})")).error?.message).toMatch(/^gate\.other is not available\. Servers: srv, my-server\. \(line 1, column \d+\)$/);
  });
  it("the host refuses a call the manifest does not allow, whatever the child sends", async () => {
    let called = false;
    const o = await runInSandbox({
      source: "return 1",
      manifest: { srv: ["echo"] },
      limits: CODE_MODE_DEFAULTS,
      onCall: async () => ((called = true), { ok: true, json: "1" }),
    });
    expect(o.ok).toBe(true);
    expect(called).toBe(false);
  });
  it("at most maxCalls calls: the run is stopped and reported, even if the program catches the error", async () => {
    const o = await run('for (let i = 0; i < 20; i++) { try { await gate.srv.echo({ i }); } catch (e) {} } return "done"', { maxCalls: 5 });
    expect(o.ok).toBe(false);
    expect(o.error?.code).toBe("limit_calls");
  });
  it("a result is data: a string that looks like code is just a string", async () => {
    const o = await run("const r = await gate.srv.echo({}); return typeof r.tool", {}, async () => ({ ok: true, json: JSON.stringify({ tool: "(() => { globalThis.pwned = 1 })()" }) }));
    expect(result(o)).toBe("string");
    const p = await run('const r = await gate.srv.echo({}); return [typeof globalThis.pwned, r.tool]', {}, async () => ({ ok: true, json: JSON.stringify({ tool: "globalThis.pwned = 1; eval" }) }));
    expect(result(p)).toEqual(["undefined", "globalThis.pwned = 1; eval"]);
  });
});

describe("errors", () => {
  it("a thrown Error comes back as a message with a line, no stack and no host path", async () => {
    const o = await run('const x = 1;\nthrow new TypeError("nope");');
    expect(o.ok).toBe(false);
    expect(o.error?.message).toBe("TypeError: nope (line 2, column 20)");
    expect(JSON.stringify(o)).not.toMatch(/node_modules|\/home\/|file:|\.ts\b|\.mjs/);
  });
  it("a thrown string and a thrown object are reported too", async () => {
    expect((await run('throw "plain"')).error?.message).toContain("plain");
    expect((await run("throw { a: 1 }")).ok).toBe(false);
  });
  it("a syntax error is its own code", async () => {
    const o = await run("return (1 +");
    expect(o.error?.code).toBe("syntax");
    expect(o.error?.message).toMatch(/SyntaxError/);
  });
  it("unbalanced braces cannot break out of the program's function", async () => {
    const o = await run("} ; globalThis.x = 1; (async () => {");
    expect(o.ok).toBe(false);
    expect(o.error?.code).toBe("syntax");
  });
  it("a program that waits for something that can never happen is reported, not hung", async () => {
    const o = await run("await new Promise(() => {})");
    expect(o.error?.code).toBe("stalled");
  });
  it("runaway recursion is an error in the program, not a crash", async () => {
    const o = await run("const f = () => f(); f()");
    expect(o.ok).toBe(false);
    expect(o.error?.message).toMatch(/stack|recursion/i);
  });
});

describe("limits: the gateway process is never at risk", () => {
  it("an endless loop is stopped by the compute budget", async () => {
    const t0 = Date.now();
    const o = await run("while (true) {}", { cpuMs: 300 });
    expect(o.error?.code).toBe("limit_cpu");
    expect(Date.now() - t0).toBeLessThan(8000);
  });
  it("an endless loop that catches everything is still stopped", async () => {
    const o = await run("for (;;) { try { while (true) {} } catch (e) {} }", { cpuMs: 300 });
    expect(o.error?.code).toBe("limit_cpu");
  });
  it("waiting on tool calls does not use the compute budget", async () => {
    const o = await run("await gate.srv.slow({}); return 1", { cpuMs: 200 }, async () => {
      await new Promise((r) => setTimeout(r, 700));
      return { ok: true, json: "1" };
    });
    expect(o.ok).toBe(true);
  });
  it("the wall clock kills a run that waits too long (here: a tool that never answers)", async () => {
    const t0 = Date.now();
    const o = await run("await gate.srv.slow({})", { timeoutMs: 800 }, () => new Promise(() => {}));
    expect(o.error?.code).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(6000);
  });
  it("the wall clock kills a loop the compute budget would allow for longer", async () => {
    const o = await run("while (true) {}", { timeoutMs: 600, cpuMs: 60_000 });
    expect(o.error?.code).toBe("timeout");
  });
  it("a memory bomb hits the memory limit", async () => {
    const o = await run('const a = []; for (;;) a.push({ i: a.length, s: "xxxxxxxxxxxxxxxx" })', { memoryBytes: 8 * 1024 * 1024 });
    expect(o.error?.code).toBe("limit_memory");
  });
  it("a single huge allocation is refused", async () => {
    const o = await run('const s = "x".repeat(2 ** 28); return s.length', { memoryBytes: 8 * 1024 * 1024 });
    expect(o.ok).toBe(false);
  });
  it("the gateway keeps working after all of these (a fresh run still succeeds)", async () => {
    expect(result(await run("return 7"))).toBe(7);
  });
  it("cancelling the request kills the run", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const o = await run("await gate.srv.slow({})", { timeoutMs: 30_000 }, () => new Promise(() => {}), ac.signal);
    expect(o.error?.code).toBe("cancelled");
  });
  it("an already-aborted signal never starts a process", async () => {
    const ac = new AbortController();
    ac.abort();
    expect((await run("return 1", {}, undefined, ac.signal)).error?.code).toBe("cancelled");
  });
});

describe("no ambient authority", () => {
  const probe = (expr: string) => run(`return ${expr}`).then(result);
  it("has none of Node's or a browser's globals", async () => {
    expect(await probe('["require", "process", "module", "Buffer", "fetch", "XMLHttpRequest", "WebSocket", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "importScripts", "WebAssembly", "global", "window", "document", "navigator", "__dirname"].filter((n) => typeof globalThis[n] !== "undefined")')).toEqual([]);
  });
  it("dynamic import and import.meta are not available", async () => {
    const o = await run('return await import("node:fs")');
    expect(o.ok).toBe(false);
  });
  it("climbing to the Function constructor only reaches the sandbox's own globals", async () => {
    expect(await probe('(function () { return this; }).constructor("return typeof process + typeof require")()')).toBe("undefinedundefined");
    expect(await probe('await Object.getPrototypeOf(async function () {}).constructor("return typeof process")()')).toBe("undefined");
  });
  it("eval exists but is the sandbox's own", async () => {
    expect(await probe('eval("typeof process")')).toBe("undefined");
  });
  it("`gate` is deeply frozen and cannot be replaced", async () => {
    const o = await run(`
      "use strict";
      const out = {};
      for (const f of [() => { gate.x = 1; }, () => { gate.srv.evil = 1; }, () => { gate.srv.echo = null; }, () => { delete gate.srv; }, () => { globalThis.gate = {}; }, () => { console.log = null; }]) {
        try { f(); out[out.length] = "changed"; } catch (e) { out[Object.keys(out).length] = e.name; }
      }
      return [Object.isFrozen(gate), Object.isFrozen(gate.srv), Object.isFrozen(gate.srv.echo), out];`);
    const r = result(o) as [boolean, boolean, boolean, Record<string, string>];
    expect(r.slice(0, 3)).toEqual([true, true, true]);
    expect(Object.values(r[3])).toEqual(["TypeError", "TypeError", "TypeError", "TypeError", "TypeError", "TypeError"]);
  });
  it("overwriting JSON, Object or Promise does not break the call plumbing", async () => {
    const o = await run('JSON.parse = () => 1; JSON.stringify = () => "x"; Object.freeze = null; Promise.prototype.then = null; return typeof (await gate.srv.echo({ a: 1 }))');
    expect(o.ok).toBe(true);
  });
});

describe("the child process's own permissions (what a breakout of the engine would still face)", () => {
  // The real path: on macOS the temp directory is a link (/var -> /private/var), and `--allow-fs-read` is checked against the path as resolved.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "gate-sandbox-probe-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function probeChild(body: string): Promise<Record<string, unknown>> {
    const { execArgv } = await sandboxExecArgv();
    const file = join(dir, "probe.mjs");
    writeFileSync(file, body);
    process.env.GATE_TEST_SECRET = "TOP_SECRET_VALUE"; // the parent has a secret; the child must not
    try {
      return await new Promise((resolve, reject) => {
        const c = fork(file, [], { ...SANDBOX_FORK_OPTIONS, stdio: [...SANDBOX_FORK_OPTIONS.stdio], execArgv: [...execArgv, `--allow-fs-read=${file}`] });
        c.once("message", (m) => resolve(m as Record<string, unknown>));
        c.once("error", reject);
        c.once("exit", (code) => reject(new Error(`probe exited ${code}`)));
      });
    } finally {
      delete process.env.GATE_TEST_SECRET;
    }
  }

  it("cannot read files, reach the network, start processes or workers, or see the environment", async () => {
    const server = createServer((s) => s.end("hi")).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    try {
      const out = await probeChild(`
        import fs from "node:fs";
        import net from "node:net";
        import cp from "node:child_process";
        import { Worker } from "node:worker_threads";
        const r = {};
        const tryIt = async (k, f) => { try { await f(); r[k] = "ALLOWED"; } catch (e) { r[k] = e.code ?? e.message; } };
        await tryIt("readEtc", () => fs.readFileSync("/etc/passwd"));
        await tryIt("readHome", () => fs.readdirSync(process.env.HOME ?? "/root"));
        await tryIt("write", () => fs.writeFileSync("/tmp/gate-probe-write", "x"));
        await tryIt("spawn", () => cp.execFileSync("true"));
        await tryIt("worker", () => new Worker("1", { eval: true }));
        await tryIt("net", () => new Promise((res, rej) => { const s = net.connect(${port}, "127.0.0.1", () => res()); s.on("error", rej); }));
        await tryIt("fetch", () => fetch("http://127.0.0.1:${port}/"));
        r.envKeys = Object.keys(process.env).filter((k) => k.includes("SECRET"));
        process.send(r);`);
      for (const k of ["readEtc", "readHome", "write", "spawn", "worker", "net", "fetch"]) expect(out[k], k).not.toBe("ALLOWED");
      expect(out.readEtc).toBe("ERR_ACCESS_DENIED");
      expect(out.spawn).toBe("ERR_ACCESS_DENIED");
      expect(out.net).toBe("ERR_ACCESS_DENIED");
      expect(out.envKeys).toEqual([]);
    } finally {
      server.close();
    }
  });
});

describe("what the child may read, and where it may run", () => {
  it("is allowed the QuickJS packages and its own script only, never a whole node_modules", async () => {
    const { execArgv } = await sandboxExecArgv();
    const roots = execArgv.filter((a) => a.startsWith("--allow-fs-read=")).map((a) => a.slice("--allow-fs-read=".length));
    expect(roots.length).toBeGreaterThan(1);
    for (const r of roots) expect(r, r).toMatch(/sandbox-child\.(ts|js)$|[/\\](quickjs-emscripten|quickjs-emscripten-core|quickjs-[a-z0-9-]+)$/);
    expect(execArgv).toContain("--permission");
    expect(execArgv.some((a) => a.startsWith("--allow-net") || a.startsWith("--allow-child") || a.startsWith("--allow-worker") || a.startsWith("--allow-addons") || a.startsWith("--allow-wasi") || a.startsWith("--allow-fs-write"))).toBe(false);
  });

  it("this Node enforces the permission model the sandbox relies on (the gate refuses to run programs on one that does not)", async () => {
    const { verifySandboxSupport } = await import("../src/code-mode/sandbox.js");
    await expect(verifySandboxSupport()).resolves.toBeUndefined();
  });
});
