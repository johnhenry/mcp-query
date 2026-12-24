# Code mode: design note and reference

Status: opt-in, off by default (`codeMode` in the gate config). This note records what was decided, why, and the measurements behind it.
The README has the short version; the security model is in [Security model](#security-model-and-what-it-does-not-cover).

## The idea, and the part we change

[Cloudflare's "Code Mode"](https://blog.cloudflare.com/code-mode) turns an MCP server's tools into a TypeScript API, has the model write a
program against it, runs that program in a sandbox with no ambient authority (its only door is the generated API, whose calls the host
performs with credentials the program never sees), and returns only the program's result. Intermediate results never pass through the
model's context. We keep all of that. The weakness the post admits is that it loads the entire generated API into context, so a large
upstream costs a large prompt before any work starts.

We expose exactly two tools, whatever the upstream has:

| Tool | Input | What it does |
| --- | --- | --- |
| `gate_search_api` | `query?`, `server?`, `limit?` (1-25), `offset?`, `detail?` (`full` or `brief`) | Ranks the visible upstream tools and answers with TypeScript declarations for the best few only, built from each tool's `inputSchema`/`outputSchema` and description. No arguments: the list of servers. `server` alone: one line per tool. |
| `gate_execute` | `code`, `timeoutMs?` | Runs a short JavaScript program (the body of an async function) in the sandbox with a frozen `gate.<server>.<tool>(args)` object, `console.log` and the language's own built-ins. Returns `{ ok, result?, error?, logs?, calls, ms, runId, truncated?, untrusted: true }`. |

The model pays for the part of the API it uses (one search answer, a few hundred tokens), not for the whole catalog.

## Measurements

`npx tsx test/measure-code-mode.ts` (in `packages/mcp-gate`) builds both gates against a mock upstream shaped like a hosted-VCS server (156 tools:
real tool names, synthetic schemas and descriptions, an `outputSchema` on a third of them) and prints this. Sizes are bytes of JSON; tokens
are bytes / 4, the usual rough estimate (no tokenizer was used, and real schemas differ from the synthetic ones, so read the ratios, not the
absolute numbers).

What a model is sent every turn:

| | bytes | tokens (bytes/4) |
|---|---:|---:|
| plain `tools/list` (156 tools) | 78,663 | ~19,666 |
| code mode `tools/list` (2 tools) | 1,865 | ~466 |
| one typical `gate_search_api` answer (`change diff review`) | 2,132 | ~533 |
| code mode, list plus one search | 3,997 | ~999 |

That is 94.9% less at the start. The two-tool list is byte-identical for 1 or 156 upstream tools (tested).

A chain of six dependent calls (list changes, get one, get its diff, list its checks, get review health, post a comment), payloads of the
size such a server returns (an upstream of 50 changes, a 14 KB diff, ...):

| | model writes | model reads | through the model | tokens |
|---|---:|---:|---:|---:|
| six plain tool calls | 533 | 40,787 | 41,320 | ~10,330 |
| one `gate_execute` | 807 | 164 | 971 | ~243 |

The program made the same six upstream calls; the model saw 164 bytes of the answer instead of 40,787 bytes of intermediate data. Cost of
the sandbox: a run takes about 200 ms to start a process and load the engine, plus the tool calls themselves.

## Which tools stay visible

`codeMode: true | "both"`: the two tools are listed first and every upstream tool stays listed and callable. `codeMode: "only"`: only the
two tools are listed, and a direct `tools/call` of an upstream tool is refused with a message that says what the gate offers and why.
`{ mode: "both" | "only", limits }` sets either, with limits.

This follows `containerization-platform-web`'s modes (`CPW_MCP_MODE`: `tools`, `code`, `both`; read from `server/lib/mcp.mjs` and
`docs/MCP.md`): their `tools` is our `codeMode: false`, `both` is `"both"`, `code` is `"only"`. We copied three of their decisions:

- The refusal for a classic tool name in code-only mode names the mode, what is offered and how an operator changes it, instead of
  being an anonymous "unknown tool".
- A failed call inside a program throws an `Error` with a `.code`; the code vocabulary is theirs where it fits (`invalid`, `too_large`,
  `unknown_tool`, `timeout`, `cancelled`, `sandbox_unavailable`, `error`) plus gate-specific ones (`denied`, `tool_error`, `circuit_open`,
  `limit_calls`, `limit_cpu`, `limit_memory`, `stalled`, `syntax`, `busy`).
- The answer carries `untrusted: true`, and the tool descriptions say tool results are data.

We differ where the gate is not an app server: they approve `execute` once per call, and say so as a caveat. A gate's approvals are
per inner call (see below), so one `gate_execute` is not one approval of everything its program does.

`"only"` is the choice when you want the small surface; `"both"` is the safer first step (nothing a client relied on disappears, and a
model can still call a single tool directly). Resources and prompts are not touched by either mode.

## Where it lives: a hook in the gateway, not another upstream

The gate's built-in skills ride along as one more upstream. We considered the same for code mode and rejected it, for four reasons:

1. Upstream tools are namespaced (`gate.search`), the surface wanted is two fixed names.
2. Policy would judge `gate.execute` like any tool: an `allow` list without it would silently switch code mode off.
3. The program's calls need the caller's `_meta` (principal, partition) and a run marker; a tool handler behind an in-memory upstream sees neither.
4. Hiding the upstream tools in `"only"` needs the gateway's own list, not a second server's.

So `@johnhenry/mcp-query` got one small, generic, additive option on the gateway, `localTools` (tools the gateway serves itself, with a context
that can list what this caller may see and make a call exactly as a direct `tools/call` would), and a `CallContext.run` / `CallAuditEntry.run`
marker. Both are inert when unused; with `codeMode` off the gate's `tools/list`, `tools/call`, capabilities and everything else are
byte-identical to before (`test/code-mode.test.ts`, "codeMode off", against the same baseline fixture the built-in skills use).

## The sandbox: choice and justification

Requirements: no filesystem, network, process, environment, import, require or eval reaching the host; a wall-clock limit, a memory limit,
a call cap, output caps; a runaway loop or memory bomb must be killed and reported without taking the gateway down; the dependency must be optional.

| Option | Isolation | Kill a loop / memory bomb | Cost | Verdict |
| --- | --- | --- | --- | --- |
| `node:vm` | None. The context shares the isolate and its intrinsics; `this.constructor.constructor("return process")()` is the classic escape. Node's own docs say it is not a security mechanism. | A synchronous loop cannot be interrupted except by `timeout` on `runInContext`, and a memory bomb takes the whole process down. | free | Not acceptable, alone or as a layer we rely on. |
| A child process with `node --permission` running the program as JavaScript | The permission model blocks fs/net/child/worker/addons outside what is allowed, and an empty environment hides secrets, but the program still runs in V8 inside a process with a real `process` object. One V8 or `vm` escape is one bug from that process's remaining powers (IPC to the gateway, CPU, memory). | SIGKILL, heap cap. | ~50 ms per run | Strong outer wall, weak inner one. |
| **QuickJS compiled to WebAssembly (`quickjs-emscripten`)** | A separate JavaScript engine in a WebAssembly sandbox with no host imports besides the three functions we hand it (tool call, log, result). There is no `process` to reach, no `require`, no `import()` (we give it no module loader), no `fetch`, no timers; `eval` and `Function` exist but are the engine's own and only reach its own globals. An escape needs a memory-safety bug in QuickJS **and** in the WebAssembly sandbox. | In-engine limits: memory limit, stack limit, an interrupt handler for a compute budget (uncatchable by the program). | ~150 ms to load the engine | Chosen, as the inner layer. |

We run QuickJS **inside** a locked-down child process, so the three layers are independent (`src/code-mode/sandbox.ts`):

1. A child started with `node --permission`, allowed to read only its own script and the QuickJS packages (`quickjs-emscripten`,
   `quickjs-emscripten-core`, `@jitl/quickjs-*`; not the rest of `node_modules`), with no network, no child process,
   no worker, no addon, an empty environment, a V8 heap cap, and `--disallow-code-generation-from-strings`. It is SIGKILLed at the wall-clock
   limit, on cancellation, and on any protocol violation. The gateway process never runs the program, so a loop or a memory bomb runs in the child,
   not in the gateway. The gateway does read every message the child sends, so the child keeps them small: the arguments of a call are size-checked
   (1 MB) inside the child, from the engine's own string length, before they are copied out of the engine or sent, and a server or tool name that
   does not exist is cut to 200 characters before it is reported. The gateway checks the size again when a call arrives.
2. QuickJS inside it with a memory limit, a stack limit, and a compute budget that counts only time spent running the program (a program
   waiting on a tool call or an approval is not computing). The engine itself stops tight loops only, so the parent keeps the same clock and kills the child when the budget is spent; see `cpuMs` below.
3. The parent treats the child as hostile: it validates every message, enforces the call count and size limits again, only lets through
   calls to tools in the program's manifest, and only ever `JSON.parse`s what comes back. Nothing from the sandbox is evaluated.

Tests start real children and check each layer (`test/code-mode-sandbox.test.ts`): an endless loop (also one that swallows exceptions), a memory
bomb, a huge allocation, runaway recursion, a stalled program, cancellation, the frozen API, no globals, the permission probe (a child under the same
flags cannot read `/etc/passwd`, connect to a live local server, spawn a process or a worker, or see an environment variable).

**This needs Node 26** (the package's `engines`; npm only warns). Node's permission model denies the network and DNS only from Node 25; Node 22 and 24
accept `--permission` but leave the network open, and Node 20 has no such flag. A flag that is accepted but weaker than this document says must not run
programs, so `createGate` (at startup) and the first run start a throwaway process under the same flags and check that files, child processes, workers,
the network and DNS are all refused. If any is not, code mode refuses to start (`sandbox_unavailable`, naming what is open). It fails closed; nothing falls
back to an unrestricted child. (Checked by hand on Node 20, 22, 24, 25 and 26 in review.)

Why not Workers or a pool: a worker thread shares the process's permissions and heap, so it is not a boundary; a warm pool of children would cut the 200 ms
but keeps a program's state next to the next one's, which we do not want. Cost accepted.

The dependency is an optional peer (`quickjs-emscripten`, MIT). The base gate never imports it; a gate with `codeMode` on fails at startup,
with the install command, if it is missing. The browser entry never reaches any of this (a test checks it).

## How every call stays governed

A program's call is `ctx.callTool(server, tool, args, { run })` in the gateway: the same `_meta` hand-over and routing facts as a direct
`tools/call`, then `client.callTool`, i.e. the interceptor chain. Nothing in `src/code-mode` decides anything.

| Interceptor / rule | What happens to a program's call | Test (`test/code-mode.test.ts` unless noted) |
| --- | --- | --- |
| Policy: deny | A tool denied by name is not in the program's API at all (a read of it throws `unknown_tool`); one a function policy denies at call time throws `denied: call up.rm`, never reaches the upstream, and is audited `denied` with the run id | "a tool the policy denies at call time...", "a denied-by-name tool is not in the program's API", "denyDestructive and allow lists apply" |
| Policy sees the run | `req.context.run` = `{ kind: "code-mode", id, seq }`, so a function policy can treat programs differently; `_meta.principal` is passed | "a function policy can tell a program's call...", "the caller's principal reaches the policy" |
| Approval | The program waits at that call for the person (broker or handler). The request says it comes from a run. A refusal throws `denied: call up.write not approved (reason)`, the text a direct call gets. The sandbox has no way to answer; nothing auto-approves | the "approval: held for a person, never granted by code" block (7 tests) |
| Approval when the run ends | Wall-clock timeout or cancellation withdraws the run's pending approvals; a late "approve" runs nothing | "when the run ends, its pending approval is withdrawn" |
| Hidden discovery | `gate_search_api` and the program's API are built from the list `tools/list` would show: name-denied and `approval.discovery: "hidden"` tools are in neither | "a tool the gateway hides from discovery is not searchable", "approval.discovery: hidden keeps the tool out of the program's API" |
| Redaction | Tool results (content, structured content, the text of an `isError` result) are redacted by the chain before the program sees them; the final result, the logs and error messages are redacted again with the gate's own rules. The message and `data` of an error an upstream raises as a protocol error are redacted by the chain too, for a direct caller, a program and the audit entry | "redaction" (7 tests) |
| Rate limit | A program's parallel calls queue behind `rateLimit.concurrency`. `gate_execute` and `gate_search_api` themselves are limited too, in buckets of their own (see below) | "the rate limiter bounds a program's parallel calls" |
| Circuit breaker | After the threshold, calls throw `circuit_open` without touching the upstream | "the circuit breaker opens..." |
| Parallel calls | At most 8 of a run's calls are in the gate at once (the rest wait), so a parallel flood on an approval-gated tool asks a person 8 questions at a time, not 200 | "at most 8 of one run's calls..." |
| Audit | Every inner call has its own entry (`run: { kind, id, seq }`, principal), plus one entry for the run (`server: "gate"`, `target: "gate_execute"`, `seq: 0`) and one per search. A program's attempt to call something it was never offered (a typo, a name-denied or hidden tool) is audited too, as `denied` with the run id (it counts toward `maxCalls`) | "audit" (3 tests) |
| Name resolution | Server and tool names are those of the upstream (`gate.a.x`, brackets for names that are not identifiers), with `namespace: false` too | "tool names resolve as they do for a direct call", "names that are not identifiers" |
| Limits | maxCalls, wall clock, compute, memory, result/log/source/call-result size, concurrent runs | "limits, through the gate" |

Not done, on purpose: an upstream that answers `input_required` (MRTR) or returns a task handle cannot be completed from inside a program, so the
call throws `error`; `interactions: "forward"` is a consumer round-trip and has no counterpart in a program.

## Policy and rate limit for the two tools themselves

Tests: `test/code-mode-policy.test.ts`.

| Rule | `gate.gate_execute`, `gate.gate_search_api` |
| --- | --- |
| Function policy | asked once per run or search, with the arguments and caller; `gate_execute` is `destructive: true`, `gate_search_api` `readOnly: true` |
| `deny`, `approve` globs | apply; a refusal is error -32003 (`denied: call gate.gate_execute`), audited `denied`, and nothing starts |
| `allow` list | names neither tool: both stay allowed. Names either: it decides for both |
| `denyDestructive` | does not apply (it judges each call the program makes) |
| `rateLimit`, runs | at most `concurrency` runs at once per key (`gate` and the tenant, or `keyFn`) **and caller** (`_meta.principal`, else the partition; callers with neither share one bucket). A run over it is refused with `busy` and audited, not queued. So the runs of a whole tenant are bounded by `maxConcurrentRuns`, not by `concurrency` |
| `rateLimit`, searches | same `concurrency` and key, in buckets that runs do not use, so a run never holds up a search |

The calls a program makes use the upstreams' buckets, shared with every other call of that tenant: there they wait their turn, whoever made them.
The order is policy, approval, then all run limits in one step (`maxConcurrentRuns`, `maxRunsPerPrincipal`, `rateLimit`): a run takes every slot it
needs or none, and gives them back when it ends, however it ends.

## Limits (defaults, all configurable under `codeMode.limits`)

| Key | Default | Ceiling | |
| --- | ---: | ---: | --- |
| `timeoutMs` | 30000 | 600000 | wall clock per run, waits on tools and approvals included; `gate_execute`'s `timeoutMs` can only lower it |
| `cpuMs` | 5000 | 60000 | time the program itself computes (waits on tools do not count); checked by the engine and again by the gate, which kills the child at `cpuMs` + 500 ms |
| `memoryBytes` | 64 MiB | 512 MiB | sandbox heap |
| `maxCalls` | 200 | 5000 | tool calls per run (enforced in the child and again in the parent) |
| `maxSourceBytes` | 20000 | 200000 | program length |
| `maxResultBytes` | 16000 | 1000000 | returned result; longer is cut and flagged `truncated` |
| `maxLogBytes` | 8000 | 200000 | `console.log` capture |
| `maxCallResultBytes` | 1000000 | 10000000 | one tool result handed to the program; bigger throws `too_large` |
| `maxConcurrentRuns` | 4 | 64 | beyond it a run is refused with `busy`, not queued; one count for the whole gate |
| `maxRunsPerPrincipal` | half of `maxConcurrentRuns`, rounded up (2) | 64 | runs of one caller (`_meta.principal`, else the partition) at once; beyond it `busy`. A caller with neither is limited only by `maxConcurrentRuns`. A lower `rateLimit.concurrency` applies as well. With `maxConcurrentRuns: 1` there is one slot, so whoever runs has it |
| `maxSearchChars` | 8000 | 100000 | one `gate_search_api` answer |
| `maxSearchResults` | 8 | 25 | declarations per search (the caller may ask for fewer or more, up to 25) |

## Security model, and what it does not cover

What code mode adds is a way to run model-written code next to your credentials, so the credentials are never in reach: the program can not read
the gate's environment, files, upstream tokens or headers (they live in the gate process, which never runs the program), and its only effect on the
world is calls the gate's own chain allows. Code mode does not widen what a caller is allowed to do; every rule applies per call.

What it does **not** protect against:

- **A model can still misuse allowed tools.** If policy allows `delete_*`, a program can call it 200 times in a loop. Code mode makes that faster, not
  newly possible. Use `approve` for anything that should have a person in the loop, `denyDestructive`, `rateLimit` and a low `maxCalls`.
- **One approval of `gate_execute` in your client is not an approval of each call.** If your MCP client asks "allow this tool?" for `gate_execute`,
  that answer covers a program you may not have read. The gate's own approvals (`policy.approve`) are per inner call and are the control to rely on.
- **Sandbox escapes are bugs.** The design makes them hard (WebAssembly, no host bindings, a permission-restricted process), not impossible. Report them
  as security issues. The outer layer, Node's permission model, is Node's: its documentation cautions that it is no guarantee against malicious code that has already escaped the engine, which is why it sits behind the WebAssembly engine instead of being the only wall.
- **`cpuMs` is kept in two places, and it measures time, not CPU cycles.** The engine checks the budget only periodically as the program's own code
  runs (at loop iterations and function calls), never inside a native operation, so on its own it stops a tight loop (`while (true) {}`, a
  catastrophic regular expression, a large sort) but not a program whose time goes into a few long native calls
  (`for (;;) JSON.parse(JSON.stringify(aBigArray))`). The gate therefore keeps the same clock from outside: the child says when the program starts
  and stops computing, and the gate kills the child once the total passes `cpuMs` plus 500 ms, with the same `limit_cpu` error. What is counted is
  wall time while the program is computing, as the child reports it; a busy machine makes a run reach the budget sooner. So the worst case is one
  CPU core per run for `cpuMs` plus the grace, `maxConcurrentRuns` at a time (about 5.5 s x 4 by default), and the wall clock still bounds the
  waits. The memory limit counts the engine's own heap, not the child process's baseline (the child is 125 to 185 MB of RSS).
- **An `allow` list does not switch code mode off.** `policy` and `rateLimit` judge `gate_execute` and `gate_search_api` themselves before a run or
  a search starts (`kind: "call"`, `server: "gate"`), but an `allow` list that names neither tool still allows both, and `denyDestructive` skips
  them. A caller that may call nothing can then still start a program, which uses CPU until a limit stops it. To limit who has code mode, deny
  `gate.gate_execute`, name the two tools in `allow`, or use a function policy that looks at the principal.
- **Callers that say nothing about themselves share the slots.** `maxRunsPerPrincipal` counts by `_meta.principal`, else by partition. Without either,
  one caller can occupy every one of the `maxConcurrentRuns` slots, and until its runs end (at most the wall clock) others are refused with `busy`.
  The principal is only as trustworthy as whoever sets it: use `inboundAuth` so it comes from a verified token.
- **Redaction patterns do not see through transformations.** Tool results are redacted before the program sees them, but a program that rebuilds a
  secret from its own literals or encodes a value it was shown is outside what a pattern can catch. Redaction is applied again to what leaves, not
  made stronger.
- **Errors raised by the gate's own rules are not rewritten.** `redact` rewrites results and the message and `data` of an error the upstream call
  fails with (a protocol error, not only an `isError` result), so a direct caller, a program and the audit entry all get the redacted text. A
  denial, a rate-limit refusal or an open circuit is the gate's own text and is passed on as it is.
- **Tool results are untrusted.** Text in a result can try to steer the model; the sandbox only keeps it from being executed. It is returned as data,
  flagged `untrusted: true`.
- **Do not bundle the gate** if you use code mode: the sandbox child is a file next to the module and must be readable on disk.
- Verified on Linux with the npm layout (hoisted `node_modules`, installed from the packed tarballs and run from an unrelated directory) and the pnpm 9 layout (links into `.pnpm`; the child is allowed the link paths and their targets, and each QuickJS package's own dependencies, nothing else). Windows and Yarn PnP are untested.

## Compatibility

Everything works on `@modelcontextprotocol/{client,server}` 2.0.0 and newer (tested on 2.0.0, the lockfile's 2.5.0 and 2.6.0). The one
SDK-dependent piece is the `gate-code-mode` skill (below), served through the skills extension, which needs 2.4.0, exactly like `builtinSkills`;
on an older SDK the skill's serving tests are skipped and the gate starts without skills, as before.

The `gate-code-mode` skill is part of the built-in skills but is served only when both `builtinSkills: true` and code mode are on. Every program and
output in it is run by `test/code-mode-skill.test.ts` against a real gate with a mock upstream and must produce exactly what the skill shows.
