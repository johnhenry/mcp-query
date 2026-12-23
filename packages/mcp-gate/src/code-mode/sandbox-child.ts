// The code-mode sandbox's process. Started by ./sandbox.ts as `node --permission ...` with an empty environment, so it
// can read only this file and the QuickJS packages, and can use no network, child process, worker, addon or WASI. It
// runs the model's program inside QuickJS (a JavaScript engine compiled to WebAssembly) that has NO host bindings
// except three functions the host gives it: tool call, log and nothing else. This file is run directly by Node (type
// stripping), so it must stay self-contained: no relative imports, and only syntax that type stripping erases.
//
// Everything the parent sends is trusted; everything the program does is not. The only things that cross from the
// program to this process are strings (JSON text, log text), never code.

import { getQuickJS } from "quickjs-emscripten";

// The same limit the parent applies (./sandbox.ts, MAX_ARGS_BYTES). It is checked here first, so arguments over it are
// never serialized onto the IPC channel and the gateway never has to receive and parse them.
const MAX_ARGS_BYTES = 1_000_000;
// Longest server or tool name sent to the parent. Longer ones can only be names that do not exist (a program may read
// any property of `gate`); the bootstrap cuts them to this before reporting, and hostCall refuses anything longer.
const MAX_NAME_CHARS = 200;
const MAX_REPORTED_NAME_CHARS = MAX_NAME_CHARS + 40; // room for the "... (N characters)" the bootstrap appends

interface Limits {
  memoryBytes: number;
  cpuMs: number;
  maxStackBytes: number;
  maxLogBytes: number;
  maxResultBytes: number;
  maxCalls: number;
  maxCallResultBytes: number;
}
type Send = (m: Record<string, unknown>) => void;

const send: Send = (m) => {
  if (process.send) process.send(m);
};

// The program is the body of an async function (or a single expression). `gate` is a deeply frozen object of async
// functions; `console` has log/info/debug/warn/error and nothing else. The helpers it needs are captured in the
// closure, so a program that overwrites JSON or Object cannot break the call plumbing.
const BOOTSTRAP = `(function (manifestJson, hostCall, hostLog, hostDone) {
  "use strict";
  const MAX_NAME = ${MAX_NAME_CHARS};
  const JSONparse = JSON.parse, JSONstringify = JSON.stringify, defineProperty = Object.defineProperty, freeze = Object.freeze, keys = Object.keys, isArray = Array.isArray, mapOf = Function.prototype.call.bind(Array.prototype.map), joinOf = Function.prototype.call.bind(Array.prototype.join), sliceOf = Function.prototype.call.bind(String.prototype.slice);
  const manifest = JSONparse(manifestJson);
  const fail = (code, message) => { const e = new Error(message); e.code = code; return e; };
  const call = async (server, tool, args) => {
    let payload;
    try { payload = JSONstringify(args === undefined ? {} : args); } catch (e) { throw fail("invalid", "the arguments are not JSON-serializable: " + (e && e.message)); }
    if (typeof payload !== "string" || payload.charAt(0) !== "{") throw fail("invalid", "the arguments of " + server + "." + tool + " must be an object");
    const reply = JSONparse(await hostCall(server, tool, payload));
    if (reply.e) throw fail(reply.e.code, reply.e.message);
    return reply.v;
  };
  const names = (o) => { const all = keys(o); return all.slice(0, 20).join(", ") + (all.length > 20 ? ", ... (" + all.length + " in all)" : ""); };
  // Reading a name that is not there is an error that says what is: a typo, or a tool the gate hides, looks the same.
  // The attempt is also reported to the host (as a call it refuses, which counts toward the call limit), so the gate can audit it.
  // A name that is not there is cut before it is reported or quoted: a program can read any property name, however long.
  const short = (k) => k.length > MAX_NAME ? sliceOf(k, 0, MAX_NAME) + "... (" + k.length + " characters)" : k;
  const guarded = (target, describeMissing, report) => new Proxy(target, {
    get(t, k, receiver) {
      if (typeof k === "symbol" || k === "then" || k === "toJSON" || k in t) return Reflect.get(t, k, receiver);
      const name = short(k);
      // (a cut name that happens to be a real one is not reported: a report is a call the host refuses, and that one it would run)
      try { if (name === k || !(name in t)) report(name); } catch (e) { /* the report is best effort */ }
      throw fail("unknown_tool", describeMissing(name));
    },
  });
  const gate = {};
  for (const server of keys(manifest)) {
    const api = {};
    for (const tool of manifest[server]) {
      const fn = function (args) { return call(server, tool, args); };
      defineProperty(fn, "name", { value: tool });
      defineProperty(api, tool, { value: freeze(fn), enumerable: true });
    }
    freeze(api);
    defineProperty(gate, server, { value: guarded(api, (k) => "gate." + server + "." + k + " is not available: it does not exist, or the gate does not offer it to you. Tools on " + server + ": " + names(api) + " (gate_search_api shows signatures).", (k) => { hostCall(server, k, "{}"); }), enumerable: true });
  }
  freeze(gate);
  defineProperty(globalThis, "gate", { value: guarded(gate, (k) => "gate." + k + " is not available. Servers: " + names(gate) + ".", (k) => { hostCall(k, "", "{}"); }), enumerable: true });
  const show = (v) => { if (typeof v === "string") return v; try { const s = JSONstringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); } };
  const log = function () { hostLog(joinOf(mapOf(arguments, show), " ")); };
  defineProperty(globalThis, "console", { value: freeze({ log, info: log, debug: log, warn: log, error: log }), enumerable: false });
  const describe = (e) => {
    const object = e !== null && (typeof e === "object" || typeof e === "function");
    const name = object && typeof e.name === "string" ? e.name : "Error";
    let message;
    try { message = object ? (typeof e.message === "string" ? e.message : show(e)) : String(e); } catch (x) { message = "unprintable error"; }
    return JSONstringify({ name, message, code: object && typeof e.code === "string" ? e.code : undefined, stack: object && typeof e.stack === "string" ? e.stack : undefined });
  };
  // The program's outcome reaches the host through hostDone, as strings: nothing here depends on Promise methods the program could replace.
  return function start(program) {
    (async () => {
      try {
        const value = await program();
        const text = value === undefined ? "" : JSONstringify(value);
        hostDone(0, text === undefined ? "" : text);
      } catch (e) {
        let info;
        try { info = describe(e); } catch (x) { info = '{"name":"Error","message":"unprintable error"}'; }
        hostDone(1, info);
      }
    })();
  };
})`;

interface ErrorInfo {
  code: string;
  message: string;
}

const describe = (dumped: unknown, limits: Limits): ErrorInfo => {
  const d = dumped as { name?: unknown; message?: unknown; stack?: unknown; code?: unknown } | string | null | undefined;
  const name = d && typeof d === "object" && typeof d.name === "string" ? d.name : "Error";
  const message = d && typeof d === "object" ? String(d.message ?? "") : String(d);
  const code = d && typeof d === "object" && typeof d.code === "string" ? d.code : undefined;
  if (name === "InternalError" && message === "interrupted") return { code: "limit_cpu", message: `the program computed for more than ${limits.cpuMs} ms (waiting on tool calls does not count)` };
  if (name === "InternalError" && /out of memory/i.test(message)) return { code: "limit_memory", message: `the program used more than ${Math.round(limits.memoryBytes / 1048576)} MiB of memory` };
  const at = d && typeof d === "object" && typeof d.stack === "string" ? /program\.js:(\d+):(\d+)/.exec(d.stack) : null;
  const where = at ? ` (line ${at[1]}, column ${at[2]})` : "";
  // An error a tool call raised (denied, tool_error, limit_calls, ...) carries a code; its message already says everything.
  if (code !== undefined && /^[a-z_]{1,32}$/.test(code)) return { code, message: `${message}${where}`.slice(0, 2000) };
  return { code: "error", message: `${name}: ${message}${where}`.slice(0, 2000) };
};

async function run(source: string, manifest: Record<string, string[]>, limits: Limits): Promise<void> {
  const QuickJS = await getQuickJS();
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(limits.memoryBytes);
  rt.setMaxStackSize(limits.maxStackBytes);

  // CPU budget: only time spent inside the VM counts (a program waiting on a tool call is not computing).
  // The engine asks the interrupt handler only between bytecodes, so one long native operation (a big JSON.parse, an
  // Array.prototype.fill) is never interrupted. The parent therefore keeps the same clock: it is told when a slice
  // starts and ends, and kills this process if a slice takes the run over the budget (#137). The `busy` message is
  // written to the IPC channel before the VM is entered, so it arrives even though this thread then stops answering.
  let busy = 0;
  let sliceStart = 0;
  let inSlice = false;
  rt.setInterruptHandler(() => busy + (inSlice ? Date.now() - sliceStart : 0) > limits.cpuMs);
  const slice = <T>(f: () => T): T => {
    inSlice = true;
    sliceStart = Date.now();
    send({ t: "busy" });
    try {
      return f();
    } finally {
      const ms = Date.now() - sliceStart;
      busy += ms;
      inSlice = false;
      send({ t: "idle", ms });
    }
  };

  const vm = rt.newContext();
  let calls = 0;
  let exceededCalls = false;
  let nextId = 0;
  const pending = new Map<number, ReturnType<typeof vm.newPromise>>();
  let finished = false;
  let mainDone = false;
  let started = false;

  const finish = (m: Record<string, unknown>): void => {
    if (finished) return;
    finished = true;
    send({ t: "done", calls, ...m });
  };

  // Log lines go to the parent as they happen (so a run that is killed still shows what it printed); the parent keeps the cap.
  let loggedBytes = 0;
  let logCut = false;
  const hostLog = vm.newFunction("hostLog", (text) => {
    if (logCut) return;
    const whole = vm.getString(text);
    const line = whole.slice(0, Math.max(0, limits.maxLogBytes - loggedBytes));
    loggedBytes += line.length + 1;
    if (line.length < whole.length || loggedBytes >= limits.maxLogBytes) logCut = true;
    send({ t: "log", line, ...(logCut ? { cut: true } : {}) });
  });

  // No name the parent could accept is longer than this: the longest real one, or a cut unknown one.
  const longestName = Math.max(MAX_REPORTED_NAME_CHARS, ...Object.entries(manifest).flatMap(([server, tools]) => [server.length, ...tools.map((t) => t.length)]));

  // A string's length, read from its handle: the string itself is not copied out of the VM.
  const lengthOf = (h: Parameters<typeof vm.getString>[0]): number => {
    const l = vm.getProp(h, "length");
    const n = vm.getNumber(l);
    l.dispose();
    return n;
  };

  const hostCall = vm.newFunction("hostCall", (serverH, toolH, argsH) => {
    const d = vm.newPromise();
    const refuse = (code: string, message: string) => {
      const h = vm.newString(JSON.stringify({ e: { code, message } }));
      d.resolve(h);
      h.dispose();
      return d.handle;
    };
    calls++;
    if (calls > limits.maxCalls) {
      exceededCalls = true;
      return refuse("limit_calls", `a run may make at most ${limits.maxCalls} tool calls`);
    }
    // Sizes first, from the handles: nothing over a limit is copied out of the VM or sent to the parent.
    if (lengthOf(serverH) > longestName || lengthOf(toolH) > longestName) return refuse("unknown_tool", "that tool is not available to this program");
    const server = vm.getString(serverH);
    const tool = vm.getString(toolH);
    if (lengthOf(argsH) > MAX_ARGS_BYTES) return refuse("too_large", `the arguments of ${server}.${tool} are larger than ${MAX_ARGS_BYTES} bytes`);
    const args = vm.getString(argsH);
    const id = ++nextId;
    pending.set(id, d);
    send({ t: "call", id, server, tool, args });
    return d.handle;
  });

  // The program finished (the bootstrap's own wrapper calls this, so it does not rely on Promise methods the program could replace).
  const hostDone = vm.newFunction("hostDone", (okH, textH) => {
    mainDone = true;
    const text = vm.getString(textH);
    if (finished) return;
    if (vm.getNumber(okH) !== 0) {
      let info: unknown;
      try {
        info = JSON.parse(text);
      } catch {
        info = undefined;
      }
      finish({ ok: false, error: describe(info, limits) });
    } else if (exceededCalls) {
      finish({ ok: false, error: { code: "limit_calls", message: `a run may make at most ${limits.maxCalls} tool calls` } });
    } else {
      const cut = Buffer.byteLength(text) > limits.maxResultBytes;
      finish({ ok: true, result: cut ? text.slice(0, limits.maxResultBytes) : text, truncated: cut });
    }
  });

  const settle = (id: number, text: string): void => {
    const d = pending.get(id);
    if (!d) return;
    pending.delete(id);
    const h = vm.newString(text);
    d.resolve(h);
    h.dispose();
  };

  // A reply from the parent: one tool call's outcome, handed to the program as a JSON string it parses itself.
  process.on("message", (m: { t?: string; id?: number; ok?: boolean; json?: string; code?: string; message?: string }) => {
    if (finished || m.t !== "reply" || typeof m.id !== "number") return;
    settle(m.id, m.ok ? `{"v":${m.json}}` : JSON.stringify({ e: { code: m.code ?? "error", message: m.message ?? "" } }));
    pump();
  });

  const pump = (): void => {
    if (finished) return;
    const r = slice(() => rt.executePendingJobs());
    if (r.error) {
      const info = describe(vm.dump(r.error), limits);
      r.error.dispose();
      finish({ ok: false, error: info });
      return;
    }
    // The program is waiting and nothing can ever wake it (the sandbox has no timers). Checked after the host's
    // own promise callbacks have run, so a program that has just finished is not mistaken for a stalled one.
    setImmediate(() => {
      if (finished || mainDone || !started || pending.size > 0 || rt.hasPendingJob()) return;
      finish({ ok: false, error: { code: "stalled", message: "the program is waiting for something that can never happen: there are no timers or events in the sandbox, only tool calls" } });
    });
  };

  const programFor = (src: string) => {
    // The program is the body of an async function. A single expression works too (`await gate.a.b({})`).
    const asExpression = vm.evalCode(`(async()=>(${src}\n))`, "program.js");
    if (!asExpression.error) return asExpression;
    asExpression.error.dispose();
    return vm.evalCode(`(async()=>{${src}\n})`, "program.js");
  };

  try {
    const boot = vm.evalCode(BOOTSTRAP, "gate-bootstrap.js");
    if (boot.error) {
      finish({ ok: false, error: describe(vm.dump(boot.error), limits) });
      return;
    }
    const manifestH = vm.newString(JSON.stringify(manifest));
    const runner = vm.callFunction(boot.value, vm.undefined, manifestH, hostCall, hostLog, hostDone);
    manifestH.dispose();
    if (runner.error) {
      finish({ ok: false, error: describe(vm.dump(runner.error), limits) });
      return;
    }

    const program = slice(() => programFor(source));
    if (program.error) {
      const info = describe(vm.dump(program.error), limits);
      finish({ ok: false, error: { code: info.code === "error" ? "syntax" : info.code, message: info.message } });
      return;
    }
    const begun = slice(() => vm.callFunction(runner.value, vm.undefined, program.value));
    if (begun.error) {
      finish({ ok: false, error: describe(vm.dump(begun.error), limits) });
      return;
    }
    started = true;
    pump();
  } catch (e) {
    finish({ ok: false, error: { code: "error", message: e instanceof Error ? e.message : String(e) } });
  }
}

process.on("message", (m: { t?: string; source?: string; manifest?: Record<string, string[]>; limits?: Limits }) => {
  if (m.t !== "run" || typeof m.source !== "string" || !m.manifest || !m.limits) return;
  run(m.source, m.manifest, m.limits).catch((e) => send({ t: "done", ok: false, calls: 0, error: { code: "error", message: e instanceof Error ? e.message : String(e) } }));
});
send({ t: "ready" });
