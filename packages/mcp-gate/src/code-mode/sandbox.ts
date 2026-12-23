// The parent side of the code-mode sandbox: starts one locked-down child process per run, hands it the program, answers
// its tool calls through `onCall`, and enforces the limits that need a clock (wall time, compute time) or a body count (calls) from
// OUTSIDE the child, so a program that defeats an in-engine limit still gets killed.
//
// Layers, outermost first:
//  1. A child process started with `--permission` (no fs outside its own script and the QuickJS packages, no network,
//     no child process, no worker, no addon), an EMPTY environment and a V8 heap cap. The parent SIGKILLs it at the
//     wall-clock limit, on cancel, or on any protocol violation.
//  2. QuickJS compiled to WebAssembly inside it, with a memory limit, a stack limit and a compute (interrupt) budget,
//     and no host bindings except the three functions in ./sandbox-child.ts.
//  3. Here: the child is treated as hostile. Its messages are validated, its call count is enforced again, and what it
//     returns is only ever parsed as JSON, never evaluated.
//
// Node only. `node:child_process` and friends are imported lazily, and nothing in the browser entry reaches this file.

import type { ChildProcess, ForkOptions } from "node:child_process";
import type { ResolvedLimits } from "./config.js";

/** What a tool call from the program came back as. `json` is the value's JSON text; the sandbox parses it itself. */
export type HostCallReply = { ok: true; json: string } | { ok: false; code: string; message: string };

export interface SandboxRun {
  source: string;
  /** server -> tool names the program may call. Anything else is refused here, whatever the child asks. */
  manifest: Record<string, string[]>;
  limits: ResolvedLimits;
  /** Run one tool call (`seq` counts from 1). `argsJson` is the program's argument object as JSON text, size-checked. */
  onCall(server: string, tool: string, argsJson: string, seq: number): Promise<HostCallReply>;
  /** A call the program made that is not in the manifest (refused here, never run): so it can still be audited. */
  onRefused?(server: string, tool: string, seq: number): void;
  /** Cancels the run (the child is killed). */
  signal?: AbortSignal;
}

export interface SandboxOutcome {
  ok: boolean;
  /** JSON text of the program's result ("" when it returned undefined). */
  result?: string;
  /** The result was longer than `maxResultBytes` and has been cut. */
  truncated: boolean;
  logs: string;
  logsTruncated: boolean;
  error?: { code: string; message: string };
  calls: number;
  ms: number;
}

const HERE = import.meta.url;
const CHILD_EXT = HERE.endsWith(".ts") ? "ts" : "js";
const READY_TIMEOUT_MS = 15_000;
const MAX_ARGS_BYTES = 1_000_000;
/** How far past `cpuMs` (in total, over a run) the parent lets the child compute before it kills it: room for the child's own (exact) check to report first. */
export const CPU_GRACE_MS = 500;

/** Is the optional dependency installed? Returns the entry file it resolves to, or why not. */
export async function locateQuickJs(): Promise<{ ok: true; entry: string; linked: string } | { ok: false; reason: string }> {
  try {
    const { createRequire } = await import("node:module");
    const { realpathSync } = await import("node:fs");
    const resolved = createRequire(HERE).resolve("quickjs-emscripten");
    return { ok: true, entry: realpathSync(resolved), linked: await unresolvedEntry(resolved) };
  } catch {
    return { ok: false, reason: "the optional dependency `quickjs-emscripten` is not installed (npm install quickjs-emscripten)" };
  }
}

/** The packages QuickJS is made of: `quickjs-emscripten`, `quickjs-emscripten-core` and the `@jitl/quickjs-*` variants (they hold the .wasm files). */
const QUICKJS_PACKAGE = /^(quickjs-emscripten|quickjs-emscripten-core)$/;
const QUICKJS_SCOPED = /^quickjs-[a-z0-9-]+$/;

/**
 * Where the module resolver walks to reach `quickjs-emscripten` from this file, WITHOUT following links: `require.resolve` returns the real
 * path, but under pnpm `node_modules/quickjs-emscripten` is a link and the permission check is made on the path as walked.
 */
async function unresolvedEntry(real: string): Promise<string> {
  const { existsSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const path = await import("node:path");
  for (let dir = path.dirname(fileURLToPath(HERE)); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", "quickjs-emscripten");
    if (existsSync(candidate)) return path.join(candidate, "x"); // a file-shaped path inside it, so `readRoots` finds the node_modules above it
    if (path.dirname(dir) === dir) return real;
  }
}

/** The directories the child may read: its own script, and the QuickJS packages (not the rest of the nearest node_modules). */
async function readRoots(entries: string[]): Promise<string[]> {
  const { fileURLToPath } = await import("node:url");
  const { readdirSync, realpathSync, statSync } = await import("node:fs");
  const path = await import("node:path");
  const roots = new Set<string>([fileURLToPath(new URL(`./sandbox-child.${CHILD_EXT}`, HERE))]);
  const marker = `${path.sep}node_modules${path.sep}`;
  const nmOf = (p: string): string | undefined => {
    const at = p.lastIndexOf(marker);
    return at >= 0 ? p.slice(0, at + marker.length - 1) : undefined;
  };
  const seen = new Set<string>();
  // The QuickJS packages in one node_modules. A package found there may keep ITS dependencies in another node_modules
  // (pnpm's `.pnpm/<name>/node_modules`), so each one's own node_modules is searched too, and nothing else is.
  const scan = (nm: string): void => {
    if (seen.has(nm)) return;
    seen.add(nm);
    const add = (d: string): void => {
      try {
        if (!statSync(d).isDirectory()) return;
        roots.add(d); // the path the resolver walks (a link under pnpm: the permission check sees it as written)
        const real = realpathSync(d);
        roots.add(real); // and what it resolves to
        const next = nmOf(real);
        if (next) scan(next);
      } catch {
        /* a dangling link, or not there */
      }
    };
    let names: string[] = [];
    try {
      names = readdirSync(nm);
    } catch {
      return;
    }
    for (const name of names) {
      if (QUICKJS_PACKAGE.test(name)) add(path.join(nm, name));
      else if (name === "@jitl") for (const n of readdirSync(path.join(nm, name))) if (QUICKJS_SCOPED.test(n)) add(path.join(nm, name, n));
    }
  };
  // The real location AND the path the module resolver walks (they differ under pnpm).
  for (const entry of new Set(entries)) {
    const nm = nmOf(entry);
    if (nm) scan(nm);
  }
  return [...roots];
}

/** The flags the child is started with. Exported so a test can start a probe under exactly the same restrictions. */
export async function sandboxExecArgv(heapMb = 128): Promise<{ script: string; execArgv: string[] }> {
  const found = await locateQuickJs();
  if (!found.ok) throw new SandboxUnavailableError(found.reason);
  const { fileURLToPath } = await import("node:url");
  const roots = await readRoots([found.entry, found.linked]);
  return {
    script: fileURLToPath(new URL(`./sandbox-child.${CHILD_EXT}`, HERE)),
    execArgv: ["--permission", ...roots.map((r) => `--allow-fs-read=${r}`), `--max-old-space-size=${heapMb}`, "--disallow-code-generation-from-strings"],
  };
}

/** How the child is started (besides the flags): nothing from the gate's environment, no stdio but the IPC channel. */
export const SANDBOX_FORK_OPTIONS = {
  env: {}, // nothing from the gate's environment (tokens, keys) is visible to the program or to a breakout
  stdio: ["ignore", "ignore", "ignore", "ipc"],
  serialization: "json",
  cwd: "/",
} as const satisfies Pick<ForkOptions, "env" | "stdio" | "serialization" | "cwd">;

// What the permission flag must deny for the sandbox's outer wall to mean what the docs say. Run once per process, under the
// SAME flags (minus the script and QuickJS roots) as the real child, because Node's permission model has grown over versions:
// `--permission` does not exist before Node 22.13 (a bad option: the child could never start), and Node 22 and 24 accept it
// but do not restrict the network or DNS at all (that arrived with Node 25). A flag that is accepted but weaker than
// documented must not run programs, so this checks the behaviour, not a version number.
const SELF_TEST = `
const out = {};
const t = (k, f) => { try { f(); out[k] = "ALLOWED"; } catch (e) { out[k] = e && e.code; } };
t("fs", () => require("node:fs").readFileSync("/etc/passwd"));
t("spawn", () => require("node:child_process").execFileSync("true"));
t("worker", () => new (require("node:worker_threads").Worker)("1", { eval: true }));
const s = require("node:net").connect(9, "127.0.0.1");
s.on("error", (e) => { out.net = e && e.code; s.destroy(); require("node:dns").lookup("localhost", (err) => { out.dns = err && err.code; process.stdout.write(JSON.stringify(out)); process.exit(0); }); });
s.on("connect", () => { out.net = "ALLOWED"; process.stdout.write(JSON.stringify(out)); process.exit(0); });
`;
let verified: Promise<void> | undefined;

/** Throws `SandboxUnavailableError` unless this Node enforces the restrictions the sandbox relies on. Cached once it passes. */
export function verifySandboxSupport(): Promise<void> {
  if (!verified) {
    verified = checkSupport().catch((e: unknown) => {
      verified = undefined; // a failure is not cached: a later attempt tries again
      throw e;
    });
  }
  return verified;
}

async function checkSupport(): Promise<void> {
  const { execFile } = await import("node:child_process");
  const unavailable = (why: string) => new SandboxUnavailableError(`code mode needs Node 26 or newer, whose permission model denies files, processes, workers, network and DNS to the sandbox process (this is Node ${process.versions.node}): ${why}`);
  const out = await new Promise<string>((resolve, reject) =>
    execFile(process.execPath, ["--permission", "-e", SELF_TEST], { env: {}, cwd: "/", timeout: 15_000, maxBuffer: 65_536 }, (err, stdout, stderr) =>
      err ? reject(unavailable(`the self-test could not run (${String(stderr || err.message).trim().split("\n")[0]?.slice(0, 200)})`)) : resolve(stdout),
    ),
  );
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(out) as Record<string, unknown>;
  } catch {
    throw unavailable("the self-test gave no answer");
  }
  const open = ["fs", "spawn", "worker", "net", "dns"].filter((k) => r[k] !== "ERR_ACCESS_DENIED");
  if (open.length) throw unavailable(`it does not deny: ${open.join(", ")}`);
}

export class SandboxUnavailableError extends Error {
  readonly code = "sandbox_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

/** `s` cut to at most `max` BYTES of UTF-8 (the limits are in bytes; a string's `.length` counts UTF-16 units and can be a quarter of that). */
const cutBytes = (s: string, max: number): string => {
  if (max <= 0) return "";
  if (Buffer.byteLength(s) <= max) return s;
  return Buffer.from(s).subarray(0, max).toString("utf8").replace(/\uFFFD+$/, "");
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Run one program. Never throws for anything the program does; resolves with an outcome that says what happened. */
export async function runInSandbox(run: SandboxRun): Promise<SandboxOutcome> {
  const { fork } = await import("node:child_process");
  await verifySandboxSupport();
  const { script, execArgv } = await sandboxExecArgv();
  const { limits } = run;
  const t0 = Date.now();

  const child: ChildProcess = fork(script, [], { ...SANDBOX_FORK_OPTIONS, stdio: [...SANDBOX_FORK_OPTIONS.stdio], execArgv });

  return new Promise<SandboxOutcome>((resolve) => {
    let calls = 0;
    let logs = "";
    let logsTruncated = false;
    let settled = false;
    let started = false;
    let timer: NodeJS.Timeout | undefined;
    // The compute budget, kept here as well as in the child: the engine cannot interrupt a long native operation, and a
    // child stuck in one cannot report anything, so the parent times each stretch of computing and kills it (#137).
    let cpuUsedMs = 0;
    let busySince: number | undefined;
    let cpuTimer: NodeJS.Timeout | undefined;
    const ready = setTimeout(() => end({ code: "sandbox_unavailable", message: "the sandbox process did not start in time" }), READY_TIMEOUT_MS);

    const finish = (o: Omit<SandboxOutcome, "calls" | "ms" | "logs" | "logsTruncated" | "truncated"> & Partial<SandboxOutcome>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(ready);
      if (timer) clearTimeout(timer);
      if (cpuTimer) clearTimeout(cpuTimer);
      run.signal?.removeEventListener("abort", onAbort);
      child.removeAllListeners();
      child.on("error", () => {}); // killing a process that already left must not become an unhandled error
      child.kill("SIGKILL");
      resolve({ truncated: false, logs, logsTruncated, calls, ms: Date.now() - t0, ...o });
    };
    const end = (error: { code: string; message: string }, extra: Partial<SandboxOutcome> = {}): void => finish({ ok: false, error, ...extra });
    const overCpu = (): void => end({ code: "limit_cpu", message: `the program computed for more than ${limits.cpuMs} ms (waiting on tool calls does not count)` });
    const onAbort = (): void => end({ code: "cancelled", message: "the request was cancelled; the program was stopped" });
    if (run.signal?.aborted) {
      onAbort();
      return;
    }
    run.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (e) => end({ code: "sandbox_unavailable", message: `the sandbox process failed: ${e.message}` }));
    child.on("exit", (code, signal) =>
      end(
        started
          ? { code: "sandbox_crashed", message: `the sandbox process ended unexpectedly (${signal ?? `exit ${code}`}); the program may have used more memory than the sandbox allows` }
          : { code: "sandbox_unavailable", message: `the sandbox process could not start (${signal ?? `exit ${code}`}): check that quickjs-emscripten is installed next to the gate and readable, and that this Node supports \`--permission\`` },
      ),
    );

    child.on("message", (raw: unknown) => {
      if (settled || !isRecord(raw)) return;
      if (raw.t === "ready" && !started) {
        started = true;
        clearTimeout(ready);
        timer = setTimeout(() => end({ code: "timeout", message: `the program ran for more than ${limits.timeoutMs} ms (waiting on tool calls and approvals counts)` }), limits.timeoutMs);
        child.send({
          t: "run",
          source: run.source,
          manifest: run.manifest,
          limits: {
            memoryBytes: limits.memoryBytes,
            cpuMs: limits.cpuMs,
            maxStackBytes: 512 * 1024,
            maxLogBytes: limits.maxLogBytes,
            maxResultBytes: limits.maxResultBytes,
            maxCalls: limits.maxCalls,
            maxCallResultBytes: limits.maxCallResultBytes,
          },
        });
        return;
      }
      if (!started) return;
      if (raw.t === "call") {
        const { id, server, tool, args } = raw;
        if (typeof id !== "number" || typeof server !== "string" || typeof tool !== "string" || typeof args !== "string") return end({ code: "sandbox_crashed", message: "the sandbox sent a malformed call" });
        if (++calls > limits.maxCalls) return end({ code: "limit_calls", message: `a run may make at most ${limits.maxCalls} tool calls` });
        const reply = (r: HostCallReply): void => {
          if (!settled) child.send({ t: "reply", id, ...r });
        };
        if (!Object.hasOwn(run.manifest, server) || !run.manifest[server]!.includes(tool)) {
          try {
            run.onRefused?.(server.slice(0, 200), tool.slice(0, 200), calls);
          } catch {
            /* an audit sink's failure is not the sandbox's */
          }
          return reply({ ok: false, code: "unknown_tool", message: `${server}.${tool} is not available to this program` });
        }
        if (args.length > MAX_ARGS_BYTES) return reply({ ok: false, code: "too_large", message: `the arguments of ${server}.${tool} are larger than ${MAX_ARGS_BYTES} bytes` });
        run
          .onCall(server, tool, args, calls)
          .then(reply, (e: unknown) => reply({ ok: false, code: "error", message: e instanceof Error ? e.message : String(e) }));
        return;
      }
      if (raw.t === "busy") {
        if (busySince !== undefined) return;
        const since = (busySince = Date.now());
        // When the timer fires, messages that are already waiting are read first (setImmediate runs after them): if this
        // process was the slow one, the child's `idle` or `done` is in that queue and the run is not killed for it.
        cpuTimer = setTimeout(() => setImmediate(() => busySince === since && overCpu()), Math.max(0, limits.cpuMs + CPU_GRACE_MS - cpuUsedMs));
        return;
      }
      if (raw.t === "idle") {
        if (busySince === undefined) return;
        const elapsed = Date.now() - busySince;
        busySince = undefined;
        if (cpuTimer) clearTimeout(cpuTimer);
        cpuTimer = undefined;
        // The child's own measurement leaves out the time the messages took to get here; it is used only to lower the figure.
        cpuUsedMs += typeof raw.ms === "number" && raw.ms >= 0 && raw.ms < elapsed ? raw.ms : elapsed;
        if (cpuUsedMs >= limits.cpuMs + CPU_GRACE_MS) overCpu(); // many short stretches the child's own check let through
        return;
      }
      if (raw.t === "log") {
        if (typeof raw.line !== "string") return;
        if (raw.cut === true) logsTruncated = true;
        const used = Buffer.byteLength(logs);
        if (used >= limits.maxLogBytes) logsTruncated = true;
        else {
          const room = limits.maxLogBytes - used - (logs ? 1 : 0);
          const kept = cutBytes(raw.line, room);
          logs += (logs ? "\n" : "") + kept;
          if (kept.length < raw.line.length) logsTruncated = true;
        }
        return;
      }
      if (raw.t === "done") {
        if (raw.ok === true && typeof raw.result === "string") {
          const cut = Buffer.byteLength(raw.result) > limits.maxResultBytes;
          return finish({ ok: true, result: cut ? cutBytes(raw.result, limits.maxResultBytes) : raw.result, truncated: cut || raw.truncated === true });
        }
        const e = isRecord(raw.error) ? raw.error : {};
        return end({ code: typeof e.code === "string" ? e.code.slice(0, 40) : "error", message: typeof e.message === "string" ? e.message.slice(0, 2000) : "the program failed" });
      }
    });
  });
}
