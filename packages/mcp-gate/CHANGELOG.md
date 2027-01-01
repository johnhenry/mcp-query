# @johnhenry/mcp-gate

## 0.15.0

### Minor Changes

- 6928026: mcp-gate can pass a server's request for a file upload on to its consumer (experimental files extension).

  With `experimental.files: { upload: true, allowUploadHosts: [...] }`, a consumer that speaks 2026-07-28 and declares `upload` gets the upload targets, sends the bytes straight to those hosts and repeats the call; the gate hands the repeat to the same upstream. Until now the gate refused such a request even with that setting. Without it only the error changes that is named under "Also with uploads off".

  - Every target must be an `https` URL on an allowed host. A target with a `path`, or one that needs the gate's credential, is refused.
  - The repeat works once, only for the same caller, tool and arguments, and within `uploadTimeoutMs` (default one hour).
  - The `mcp-gate` command also speaks 2026-07-28 over stdio when `upload` is on, and `gate.serveStdio()` does so in your own code.
  - mcp-query: `createGateway` and `createGatewayHandler` take `uploads`.
  - With `upload: true` and `interactions: "forward"`, the repeats of question rounds must reach the same gate process too, if the consumer declares `upload`. The gate keeps the upstream's `requestState` in memory and gives the consumer a token.
  - At most 100 rounds are open per caller and 1000 in all; the oldest makes room for a new one. On a gate that several callers share, use `inboundAuth`.
  - Fixed: with `rateLimit: { concurrency: 1 }`, an upload by the gate's own client waited forever.

  Also with uploads off:

  - An upstream that asks for an upload nobody offered now gives the consumer `-32003` instead of `-32603`, and the audit entry says `denied`.

  With uploads on, an upstream `requestState` that itself starts with `gwup1.` is refused on the repeated call: the gate takes it for one of its own tokens.

### Patch Changes

- Updated dependencies [de3f583]
- Updated dependencies [6928026]
  - @johnhenry/mcp-query@0.13.0

## 0.14.0

### Minor Changes

- 3de5a81: `versions` works on `{ command }` and `{ url }` upstreams too, for example `versions: ["2026-07-28"]`. Without it they speak the 2025 protocol, as before. Such an upstream can then send file downloads, and for `{ url }` also `path` targets and targets that need the upstream's credential.

  - The gate warns at start when `experimental.files` expects files from an upstream whose protocol has none.
  - An empty `versions` list, or an entry that is not a date like `2026-07-28`, is now refused when the config is loaded, for every kind of upstream. A `{ transport }` upstream with such an entry could connect before, for example `["latest", "2025-11-25"]`; remove the entry.

### Patch Changes

- 0ffc142: `close()` and `removeServer()` now end a connection for good. If the last connect had failed, or a (re)connect was still under way, the connection came back after the close, for example with a new child process for a stdio server.
- 06c8dfa: README: says which logins were tested only against mock servers, and how to try them with an account of your own.
- Updated dependencies [0ffc142]
  - @johnhenry/mcp-query@0.12.1

## 0.13.0

### Minor Changes

- 8047da0: Events extension: `policy.events` (`allow` / `deny` / `approve` globs on `server.<event name>`) for subscriptions of the gate's client and for passed-through `events/*` requests; approval is asked once for a subscription, not at each poll; denied types are hidden from `events/list`; `rateLimit.eventsPerMinute` limits each subscription; `eventsSdk` enables push and webhook subscriptions on `gate.client`.

  Changed: `redact` no longer rewrites what routes an event (`eventId`, `name`, `timestamp`, cursors, names and schemas in a listing), which broke resuming and dedupe. A `policy.deny` glob that names an event (`ops.incident.*`) now also denies passed-through requests for it. With a general `allow` list, the gate's own listing (`gate.client.listEvents`) returns the allowed types instead of being denied, so a subscription of `gate.client` to a type outside the list now ends with -32023 (no such event) instead of -32003. A passed-through `events/*` request whose `name` is not a string is refused, and events that carry another name than the one asked for are left out.

- 9af9928: Experimental files extension: `{ url }` upstreams tell the gate's client their address and credential, so file targets given as a `path` or with `credentials: "include"` work on `gate.client`. A `path` target is judged by the upstream's own host. A target without a readable host is no longer let through by a `"*"` in `allowDownloadHosts`.
- 32cca06: `redact` covers every field of a task snapshot and of an `input_required` round except what routes it: a `taskId` and, in a round, a `requestState` that are strings, known `status` and `resultType` values, and timestamps.

  `redact` applies before `gate.client` caches an answer or an error. The cache, the React hooks and `callToolTask` handles hold redacted text, and so do polled and pushed task snapshots. Each rule is applied once, and policies, approvals, limits and audit see no additional operations.

  In library mode, `providesTags` and `invalidates` functions now get the redacted result. If yours build tags from text that a rule matches, those tags change. The input requests of a task reach their handler redacted, too.

### Patch Changes

- 99a899f: README and skill: the `npx` examples and the MCP host configurations name the package, such as `npx @johnhenry/mcp-contract`. The short name works only where the package is installed.
- Updated dependencies [54f07c8]
- Updated dependencies [a415c90]
- Updated dependencies [5de5e75]
- Updated dependencies [8047da0]
- Updated dependencies [53239bc]
- Updated dependencies [9af9928]
  - @johnhenry/mcp-query@0.12.0

## 0.12.1

### Patch Changes

- Updated dependencies [3e0cf9c]
  - @johnhenry/mcp-query@0.11.0

## 0.12.0

### Minor Changes

- 15e5c02: **Breaking (code mode only):** `policy` and `rateLimit` now apply to `gate_execute` and `gate_search_api` themselves, before a run or a search starts, and one caller can no longer take every run slot. Gates without `codeMode` are unchanged.

  - `policy` gets a request with `kind: "call"`, `server: "gate"` and `target: "gate_execute"` or `"gate_search_api"`. A function policy that denies calls it does not know, or destructive ones (`gate_execute` is marked destructive), now refuses them; to keep the old behaviour return `"allow"` when `req.server === "gate"`. `deny` and `approve` globs that match `gate.gate_execute` / `gate.gate_search_api` (`*` included) apply. An `allow` list that names neither tool keeps allowing both, and `denyDestructive` still judges only the calls a program makes.
  - `rateLimit` applies with the same concurrency and key (`gate` and the tenant, or your `keyFn`), in buckets separate from the upstreams'. Runs are counted per key and caller, and one over the limit is refused with `busy`, not queued; searches have buckets of their own, so a run never holds one up. A `keyFn` now also sees these two operations.
  - New `codeMode.limits.maxRunsPerPrincipal`: most runs one caller may have at once, counted by `_meta.principal`, else the partition. Default half of `maxConcurrentRuns`, rounded up (2 with the default 4); more are refused with `busy`. Set it to the value of `maxConcurrentRuns` for the old behaviour. Callers with neither a principal nor a partition are limited only by `maxConcurrentRuns` (and `rateLimit`, if set).
  - Runs refused with `busy`, and refused runs and searches, are now in the audit trail.

- b0e4db4: The gate can publish an AI Catalog: `createGateCatalogHandler(config)` serves `/.well-known/ai-catalog.json` with one entry pointing at the gate's own Server Card, so `mcp-query add --from-domain <gate host>` finds it. `gateAiCatalog(config)` returns the document. Nothing is served unless you mount the handler. The catalog format is pre-1.0 and may change: the document says `specVersion: "0.9"`, which `{ specVersion }` overrides.

### Patch Changes

- fe4b07e: Experimental files extension: when the gate refuses an upload request whose hosts are all allowlisted, the message now points at `experimental.files.upload` for the current draft's shape (which the gate's own client can perform) and no longer for the removed `upload_required` shape. The files rules (upload refusal, download hosts) now also apply to the result of a finished task, as they do to a direct result.
- e2ac4dc: Experimental files extension: the gate's upload rule also applies to the current draft's upload request (an `input_required` result with upload targets under `_meta["io.modelcontextprotocol/files"].uploads`), not only to the older `upload_required` result type. It is refused the same way, and the audit entry records the hosts.
- 31eeeef: `mcp-gate --help` (or `-h`) prints usage and exits 0 instead of reporting an unknown flag.
- 909e7f8: `redact` now also rewrites the message and `data` of an error an upstream call fails with (a JSON-RPC error, not only an `isError` result). The error keeps its class and code. A direct caller, a code-mode program and the audit entry's `error` all get the redacted text.

  Code mode: the sandbox process checks the size of a call's arguments (1 MB) and cuts over-long unknown server or tool names before anything is sent to the gateway, so the gateway no longer receives and parses them first.

  Code mode: `codeMode.limits.cpuMs` is now also enforced by the gateway. It kills the sandbox process with `limit_cpu` once a run has computed for `cpuMs` plus 500 ms, which stops programs whose time goes into long native operations; before, only the wall clock stopped those.

- c4c2dbb: Gateway and gate: a request for input (`input_required`) inside the result of a finished task now follows `interactions` like one that answers a call directly. `"deny"` and the default `"answer"` refuse it with -32003 and audit the refusal; `"forward"` lets elicitation through only, and the gate's `urlElicitation` host rules apply to it. `forward` to a 2025-era upstream refuses it when the gateway resolved the task itself.

  The mode now also covers a resource that is not in the gateway's list (hidden by policy, or routed by `schemeMap`), and `tasks/*` and passed-through extension requests that are answered with a request for input: outside `"answer"` those are refused and the gateway client's own handlers are not used. A read of such a resource now carries the caller's `_meta` (principal, partition) and the consumer's declared capabilities to policy, audit and the upstream, like any other read. New: `MCPClient.resourceServer(uri)` and the `forward` option `allowInputRequired`.

  The same goes for the requests the gateway makes itself: `skills/list`, `skills/get`, a skill file's `resources/read`, the `events/list` behind a passed-through events request, and an upstream call made by a gateway-local tool. New: the `refuseInput` option of `listSkills`, `getSkill`, `readSkillFile`, `readSkillDirectory` and `listEvents`.

- Updated dependencies [3852200]
- Updated dependencies [333eedb]
- Updated dependencies [fe4b07e]
- Updated dependencies [070c709]
- Updated dependencies [c4c2dbb]
  - @johnhenry/mcp-query@0.10.0

## 0.11.0

### Minor Changes

- 834f047: Add opt-in **code mode** (`codeMode: true | "both" | "only" | { mode, limits }`, default off), after Cloudflare's Code Mode. The gate serves two tools, `gate_search_api` (find upstream tools and read TypeScript signatures for only the matching ones) and `gate_execute` (run a short JavaScript program with a frozen `gate.<server>.<tool>(args)` API), so (with `codeMode: "only"`) the tool list is two tools whatever the upstream has, and intermediate results never pass through the model: only the program's result comes back. With 156 tools of typical size (about 500 bytes each, from the schemas this repo already uses) the plain tool list is about 78 KB; the two tools are about 1.9 KB. The default `true` / `"both"` keeps every upstream tool listed too, so it saves no list space, only the chained-call round trips. The six-call saving in the measurements depends on how big the intermediate results are (about 6.8 KB each there); small results save much less.

  Nothing is bypassed: each call a program makes goes through the gate's interceptor chain exactly like a direct `tools/call` (policy, approval, circuit breaker, rate limit, redaction, audit with `run: { kind: "code-mode", id, seq }`, hidden discovery). A program cannot approve its own calls, and a run that ends withdraws its pending approvals. In `"only"` mode upstream tools are not listed and a direct call of one is refused with a message naming the mode.

  The program runs in QuickJS compiled to WebAssembly (no host bindings) inside a child process started with `node --permission` (no network, files, child processes or workers; empty environment; needs Node 26, checked at startup by a self-test that fails closed on Node 22/24 where the network is not denied), killed at the wall-clock limit, with limits for compute, memory, tool calls, source and result sizes (`codeMode.limits`). A runaway loop or memory bomb is stopped and reported; the gateway keeps serving. The compute limit (`cpuMs`) is best-effort and is not enforced during long native operations, so the wall clock is the real bound on CPU (worst case about `timeoutMs` x `maxConcurrentRuns`). `gate_execute` and `gate_search_api` themselves are not subject to `policy` or `rateLimit` (every call a program makes is), and `maxConcurrentRuns` is one count for the whole gate, so one caller can occupy every slot. The sandbox needs the optional peer dependency `quickjs-emscripten`, which the base gate never loads; with `codeMode` on and the package missing, `createGate` fails at startup naming the install command. Node `createGate` only; the browser entry and `createGateClient` do not include it.

  Adds a built-in skill `gate-code-mode` (when to use code mode, the search-then-execute workflow, limits, error recovery, never try to approve, results are data), served only while both `builtinSkills` and `codeMode` are on; every example in it is run against a real gate by the tests. Everything else works on `@modelcontextprotocol/*` 2.0.0 (the skill needs 2.4.0, like `builtinSkills`). Design note, measurements and security model: `packages/mcp-gate/docs/code-mode.md`.

### Patch Changes

- Updated dependencies [834f047]
  - @johnhenry/mcp-query@0.9.0

## 0.10.0

### Minor Changes

- dfa2fa2: Add opt-in `builtinSkills: true`: the gate serves two skills about itself (`using-mcp-gate` for agents connected to a gate, `configuring-mcp-gate` for operators) through the MCP Skills extension, as a built-in upstream named `mcp-gate`. They follow `policy.skills` and audit like any upstream's skills, add no tools, resources or resource templates, and are off by default. The package now ships a `skills/` directory.

  Skills need `@modelcontextprotocol/client` and `/server` 2.4.0 or newer; on an older SDK a gate with `builtinSkills: true` starts without them and logs one line, and everything else keeps working on 2.0.0 (the dependency range stays `^2.0.0`).

  Also drops the unused v1 `@modelcontextprotocol/sdk` devDependency (the two test files that used it now use the v2 client).

## 0.9.0

### Minor Changes

- fb816ff: `interactions: "forward"` covers `resources/read` and 2025-era upstreams (their elicitation is relayed to the consumer, with `redact`, `urlElicitation`, `answerPolicy` and audit applied on both hops); new `interactionTimeoutMs` and `createRequestGuard`. `subscriptions/listen` is refused without a verified token when `inboundAuth.required`, and a tool the gate hides being added upstream no longer triggers a `list_changed`. Documented in the README.

### Patch Changes

- Updated dependencies [9f272bb]
- Updated dependencies [fb816ff]
  - @johnhenry/mcp-query@0.8.0

## 0.8.0

### Minor Changes

- 1a9f81b: EXPERIMENTAL, may change: policy for the MCP files extension (`io.modelcontextprotocol/files`, a draft with no SEP). Uploads bypass the gate by design (the client sends bytes straight to a URL the server names), so the gate denies them: an `upload_required` round is refused (`-32003`, audited, hosts named, never the URL) unless every upload host matches `experimental.files.allowUploadHosts`; an allowed upload performed by the gate's own client is audited with file name, size, digest and host, never content. Download URLs in results follow `allowDownloadHosts` (non-allowlisted entries are stripped, or the call refused with `downloads: "refuse"`), and `maxFileSize` / `accept` limit `x-mcp-file` arguments. The upload refusal is always on; the rest applies only when `experimental.files` is set, and the gate declares nothing to upstreams unless `upload` / `download` is set. `validateGateConfig` checks the new keys. Exports `filesGuard`, `hostAllowed` and `GateFilesPolicy`.
- a1dfc17: Gate: extensions (#82 items 3, 4, 5). New `extensions` config (allow / deny / opt-in `passthrough` of unknown extension methods / `tasksSecret`). Tasks: `redact` scrubs a completed task's inlined `result`, `inputRequests`, `error` and `statusMessage` but never ids; URL-mode elicitations inside a task obey `urlElicitation` (now always enforced); `tasks/update` answers go through `answerPolicy` and `redact`; polls, answers and cancels are policy-checked and audited as `kind: "task"`. Skills: new `policy.skills` allow / deny / approve rules for whole skills (and `policySkillFilter`). **Behaviour change:** `redact` no longer scrubs skill file text (it used to, marking the file `verified: false`); a skill's digest covers its bytes, so the gate never rewrites a skill. MCP Apps: the gate declares the UI extension to upstreams unless `extensions.deny` lists it, and hands UI metadata only to consumers that declared it.
- fc9a255: Routing headers (SEP-2243) at the gate: `gate.handler()` answers HeaderMismatch (-32020) for headers that disagree with the body, and policy, rate limit and audit read the body-verified `context.routing` (method, name, `x-mcp-header` values; `entry.routing` on audit entries). New `rateLimit.keyFn` replaces the default per-(upstream, tenant) bucket key. Cache hints and per-request `_meta` forwarding follow the gateway changes in `@johnhenry/mcp-query`; see the README section "Routing headers and cache hints".
- e3f8f5c: The gate can publish a Server Card (SEP-2127) for its own endpoint: `GateConfig.card` (`url`, `name`, `version`, optional `description`/`title`/`websiteUrl`/`supportedProtocolVersions`/`listUpstreams`), `gateServerCard(config)` for the card object, and `createGateCardHandler(config)`, a web-standard `(req: Request) => Response | undefined` that serves it at `<endpoint>/server-card` (the SEP's reserved location, with the card media type, CORS and cache headers) and falls through for every other path so it composes in front of your MCP handler. The card describes only the gate (identity, its transport endpoint, supported protocol versions) and says nothing about upstreams unless `card.listUpstreams: true`, which publishes upstream names only (never URLs, commands or headers). The gate has no HTTP server of its own, so mounting is documented in the README.
- 3363512: HTTP upstreams accept `auth: { type: "client_credentials", ... }` and `auth: { type: "enterprise", ... }` next to `getToken`, with secrets by reference only (`{ env }` or `{ get }`; `validateGateConfig` rejects inline secret strings), a required `issuer` that credentials are bound to, and an expiry-aware, single-flight token cache that never reaches audit entries. Enterprise-managed authorization is built against a mock identity provider and is untested against a real one. New `inboundAuth` config and `gate.handler()` let you front the gate with the SDK's `requireBearerAuth` / `verifyBearerToken` and use the verified principal in `policy` and `partitionFrom`.

### Patch Changes

- Updated dependencies [3363512]
- Updated dependencies [e3f8f5c]
- Updated dependencies [3cc0f6e]
- Updated dependencies [7f4791b]
- Updated dependencies [1a9f81b]
- Updated dependencies [a1dfc17]
- Updated dependencies [fc9a255]
- Updated dependencies [d1839fe]
  - @johnhenry/mcp-query@0.7.0

## 0.7.0

### Minor Changes

- 8596e26: Forwarded interaction rounds (`interactions: "forward"`) now guard the consumer's answers on their way upstream. mcp-gate applies its `redact` rules to `inputResponses` (never to `requestState`, which stays byte-for-byte), and a new `answerPolicy` config (rules or a function receiving an `AuthzRequest` with `kind: "answer"`) gives allow / deny / approve a say per answer: a denied answer becomes `{ action: "decline" }`. With no `answerPolicy`, answers are allowed as before. The answer hop's audit entry records `redactedFields` and `declined` (names only). mcp-query adds the `guardAnswers` gateway option and its types, `AuthzRequest.kind: "answer"`, and the audit fields. It also fixes the gateway's `-32004` `GatewayUpstreamCapabilityError` translation, which never fired because `MCPClient` wraps the SDK error in an `MCPError` first: consumers of an `answer`/`deny` gateway now get `-32004` instead of the upstream's raw `-32021` (forwarding gateways keep `-32021`, which names the consumer's own missing capability).
- f93f134: `authorize`, `redact` and `audit` now see `prompts/get` (kind `prompt`, matched by the existing `server.prompt` globs), the skills calls (kind `skill`) and catalog views (kind `list`). Declarative policies leave `list` and `skill` allowed, so existing configs keep working; function policies receive every kind. Name-denied items are hidden from the client's own `listTools()`/`listResources()`/`listPrompts()` (library mode included) the way the gateway already hides them, and `approval.discovery: "annotated"` stamps `_meta.requiresApproval` there. `redact` scrubs prompt results and skill file text (marking the file `verified: false`) and leaves catalog names alone. Requires the `@johnhenry/mcp-query` version carrying these operation kinds.
- 103acf6: Gateway MRTR pass-through (#82, slice 1). `createGateway` / `createGatewayHandler` take `interactions: "answer" | "forward" | "deny"` (or `{ default, upstreams }`): with `"forward"`, an upstream `input_required` result on a 2026-07-28 connection is returned to the gateway's consumer (`requestState` untouched) and the consumer's retry is routed back to the same upstream; the default `"answer"` is unchanged. `MCPClient.callTool` / `getPrompt` accept `interaction` (manual MRTR), an interim `input_required` result is never cached, and `CallAuditEntry` gains `interaction`. `@johnhenry/mcp-gate` adds the `interactions` config key, a fail-closed `urlElicitation` allow/deny host policy for forwarded URL-mode elicitations, and redaction that leaves `requestState` alone.

### Patch Changes

- Updated dependencies [a3ab7bb]
- Updated dependencies [8596e26]
- Updated dependencies [103acf6]
- Updated dependencies [f93f134]
- Updated dependencies [739cf37]
- Updated dependencies [5766b56]
- Updated dependencies [98c45c2]
  - @johnhenry/mcp-query@0.6.0

## 0.6.2

### Patch Changes

- Updated dependencies [999aba4]
  - @johnhenry/mcp-query@0.5.0

## 0.6.1

### Patch Changes

- Updated dependencies [899de5b]
  - @johnhenry/mcp-query@0.4.0

## 0.6.0

### Minor Changes

- 9fc9d0a: Additive options so an embedding gate can use `./policy` and `./redact` directly (#70): `emptyAllow` (`"ignore"` treats `allow: []` as no allow list), `scope: "tool"` (globs over the bare tool name, optionally per server), `explainPolicy()` returning `{ decision, rule? }` with the list and glob that decided, redact rule `flags`, and a `defaultReplacement` option. Defaults keep the current behaviour.

## 0.5.0

### Minor Changes

- ec9fe4a: Browser-safe library mode (#65). New `createGateClient(config)` runs the whole governed interceptor stack (policy, approval, circuit breaker, rate limit, redaction, audit) around an `MCPClient` with no gateway server and no Node-only imports; upstreams are a `ConnectionConfig` or an `{ url }` spec (`resolveHttpUpstream`). The browser entry now also exports `createGateClient`, `redactValue(rules, value)` (redact any value directly), `resolveHttpUpstream` and the approval types. New subpath exports `@johnhenry/mcp-gate/policy` and `@johnhenry/mcp-gate/redact` import the policy compiler and the redactors on their own. A test bundles each browser entry for a browser platform and fails on any Node-only module.

## 0.4.2

### Patch Changes

- 25b09fd: `gate.close()` (and `removeUpstream`/`updateUpstream`) now resolve only after every spawned stdio child has actually exited. Declarative `{ command }` upstreams use a transport that, after the SDK's stdin-close / SIGTERM escalation, SIGKILLs a child that is still alive and awaits its exit, so a child that ignores SIGTERM can no longer outlive `close()` (#23).
- Updated dependencies [25b09fd]
  - @johnhenry/mcp-query@0.3.0

## 0.4.1

### Patch Changes

- 48b6dad: Widen the `@modelcontextprotocol/client` and `@modelcontextprotocol/server` ranges from the exact `2.0.0` to `^2.0.0`, so consumers on any 2.x SDK install without `ERESOLVE` peer warnings. In `@johnhenry/mcp-query` these are peer dependencies; in `@johnhenry/mcp-gate` they are regular dependencies, so the wider range lets npm dedupe to the single SDK copy the consumer already has instead of installing a second 2.0.0. The suite passes against SDK 2.0.0 (the floor) and the latest 2.x (2.3.1), and CI now runs the SDK-using packages against both (#42).
- Updated dependencies [48b6dad]
  - @johnhenry/mcp-query@0.2.2
