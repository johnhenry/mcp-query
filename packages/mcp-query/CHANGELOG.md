# @johnhenry/mcp-query

## 0.13.0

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

- de3f583: Three fixes for closing a connection while it connects:

  - `close()` ends a version negotiation that is under way. With a server that does not answer, its process and every waiting caller used to stay for up to 60 seconds.
  - A custom transport whose `close()` throws or returns no promise no longer causes an unhandled rejection when the connection was closed during a reconnect.
  - With a `sessionStore`, closing right after the handshake no longer saves a session without capabilities, which the next connect would have resumed as "degraded".

## 0.12.1

### Patch Changes

- 0ffc142: `close()` and `removeServer()` now end a connection for good. If the last connect had failed, or a (re)connect was still under way, the connection came back after the close, for example with a new child process for a stdio server.

## 0.12.0

### Minor Changes

- 8047da0: Events: `client.events(..., { mode: "webhook" })` subscribes with `events/subscribe` on the MCP SDK's Events runtime (SDK 2.6.0 or newer, `eventsSdk`), for backends with a public https address: set the connection's `eventsWebhook: { url }` and mount `createEventWebhookHandler(client, server)` from `@johnhenry/mcp-query/server` there. Delivered events run through the interceptor chain like pushed ones.

  Codegen writes `GeneratedEventMap` (`EventName`, `EventArgs`, `EventData`) from each event type's `inputSchema` and `payloadSchema`, and `createTypedHooks<Tools, Events>()` has a typed `useEvents`. A schema `type` list becomes a union (`["string", "null"]` gave `string`) and `const` its literal.

  Interceptors: `Operation.signal` aborts when an events subscription is closed. A gateway gives policies the event name and arguments of passed-through `events/*` requests in `args`. The error with which a server ends a push or webhook subscription, and a webhook's `deliveryStatus`, now pass the chain too (`notifications/events/terminated`, `notifications/events/delivery_status`). `useEventTypes` shows the listing as the interceptor chain let it through; it showed denied types. `rateLimit().dropServer` lets waiting operations go on; they never settled.

- 9af9928: Experimental files extension (`experimental.files`), the remaining client rules of the draft:

  - `path` targets and `credentials: "include"` work once the connection names its address and credential: `ConnectionConfig.experimental.files: { mcpAddress, authorization, canonicalUri }`. `include` sends the MCP `Authorization` value, only to the server's own origin. On stdio both are refused.
  - **Breaking, experimental only:** the option `credentialHosts` is gone. It sent cookies to hosts of your choice, which the draft does not allow. Remove it: for the server's own origin set `mcpAddress` and `authorization` (above); credentials for other hosts are no longer possible.
  - When the call that follows an upload gets no answer, a page that is no MCP answer, or `-32602`, the error says that the tool may have run (`data.files: "outcome-unknown"`).
  - The devtools log no longer holds the `requestState` and inline file bytes of a call, nor the secrets of download targets in `notifications/tasks`.
  - `persistCache` leaves out results with download targets; their signed URLs were saved with the cache.
  - File ids are unique within a call, an empty file never carries `data`, and a server that advertises an unknown `revision` is treated as one without the extension.
  - A gateway leaves `path` and `include` download targets out of results for its consumers, which cannot fetch them.

  Removed, as announced in 0.10.0: `isUploadRequiredResult` (use `isUploadRequest`), `UploadRequiredShape` (use `UploadRequestShape`) and the mock server's `repeatUploadRequired` (use `repeatUploadRequest`).

### Patch Changes

- 54f07c8: A client can carry an internal function (`answerFilter`, for `@johnhenry/mcp-gate`) that sees each answer and error before it is cached or handed out. Without it nothing changes.
- a415c90: Event subscriptions: when a callback or listener closes the subscription, `onCursor` is called only if everything that cursor covers was reported.

  - A `subscribe` listener that closes on a batch without events no longer gets `onCursor` while `onGap` is skipped, so an app that saves the cursor learns of the gap when it resumes.
  - Closing in the last event's `onEvent` still gives the cursor (0.11.0's notes left that exception out), and now also calls `onRejected` for the malformed entries of that batch.

- 5de5e75: An event subscription (`client.events`, `useEvents`; polling and push) that is opened while the connection is reconnecting waits for the connection, with `status: "reconnecting"`. It ended with `status: "error"`, "Not connected".
- 53239bc: File targets: host names with a final dot and the remaining special-purpose IPv6 ranges are recognised as not public.

## 0.11.0

### Minor Changes

- 3e0cf9c: Event subscriptions hold up against malformed or misbehaving servers:

  - One malformed event no longer fails its whole poll, which was then retried from the same cursor for good. It is skipped and reported through the new `onRejected` option, `snapshot.rejected` / `snapshot.rejections` and `useEvents().rejections`, without its content.
  - `onCursor` is called after `onEvent` for the events it covers (it was before), so a saved cursor covers only events that were handed to `onEvent`. An event whose `onEvent` throws counts as handed out. Closing the subscription in a callback stops the rest of the batch, and its cursor is then not passed to `onCursor`.
  - With `mode: "stream"` the cursor follows the server's heartbeats while nothing matches.
  - `Unsupported` with `reason: "schema_changed"` re-reads the event type and resubscribes instead of ending the subscription.
  - `snapshot.gaps` is capped to the newest 100. `truncated` from an event type without replay is ignored, as the spec says.
  - A `nextPollMs` beyond the timer range and an endless `hasMore` no longer make a tight loop.
  - An ended subscription no longer stays referenced by the `signal` it was given.
  - `EventType` has the spec's optional `title`.

## 0.10.0

### Minor Changes

- 333eedb: Push delivery for the Events extension: `client.events(server, name, input, { mode: "stream" })` (and `useEvents` with `mode: "stream"`) consumes `events/stream` through the MCP SDK's own `EventsClientExtension`. Opt-in: pass `eventsSdk: () => import("@modelcontextprotocol/client/ext/events")` in the client config (SDK >= 2.6.0). Without it nothing changes on the wire, `mode: "stream"` still throws, and polling keeps its own driver on every SDK version. Cursor resume, dedupe, gaps, terminal errors and the interceptor chain work as they do for polling. `MockMCPServer`'s events fixture serves `events/stream` for types that list `push`. New exports: `EVENTS_STREAM_MIN_SDK` and the types `EventsSdk`, `EventsSdkLoader`, `SdkEventsExtension`, `SdkEventSubscription`.
- fe4b07e: **Breaking (experimental files extension only):** the client follows the current draft of `io.modelcontextprotocol/files` (2026-12-18). An upload request is an `input_required` result with the targets under `_meta["io.modelcontextprotocol/files"].uploads`; `resultType: "upload_required"`, which the draft removed on 2026-12-14, is no longer recognised. The out-of-band upload now completes on every supported SDK version (2.0.0 and newer); with the old shape it could not complete on any. There is no switch back to the old shape: a server that still sends it gets the SDK's "Unsupported result type" error, so pin the previous version or send the file inline. Nothing changes unless `experimental.files` is set, and `upload` is still off by default.

  New exports `isUploadRequest` and the type `UploadRequestShape`. `isUploadRequiredResult` and `UploadRequiredShape` stay for one release as deprecated aliases and now describe the current shape. An upload request also fails the call, before any byte is sent, when it carries `inputRequests`, when `upload` is not enabled, or when the file was given as metadata only; `queryTool` and `callToolTask` refuse one, also as the result of a finished task. `MockMCPServer` issues the current shape; its `repeatUploadRequired` option is now `repeatUploadRequest` (the old name still works).

### Patch Changes

- 3852200: Depend on `@johnhenry/agent-query-core` with a caret range (`^0.3.0`) instead of the exact pin `0.1.0-rc.4`. With the exact pin npm installed a private second copy next to packages built on a newer core, and TypeScript rejected an `InteractionBroker` shared between them. Sharing with `a2a-query` or `acp-query` also needs their releases to use a compatible core.
- 070c709: README fixes: the usage examples now type-check (no `mcp-query` variable name; transports imported from `@johnhenry/mcp-query/transports` rather than the v1 MCP SDK).
- c4c2dbb: Gateway and gate: a request for input (`input_required`) inside the result of a finished task now follows `interactions` like one that answers a call directly. `"deny"` and the default `"answer"` refuse it with -32003 and audit the refusal; `"forward"` lets elicitation through only, and the gate's `urlElicitation` host rules apply to it. `forward` to a 2025-era upstream refuses it when the gateway resolved the task itself.

  The mode now also covers a resource that is not in the gateway's list (hidden by policy, or routed by `schemeMap`), and `tasks/*` and passed-through extension requests that are answered with a request for input: outside `"answer"` those are refused and the gateway client's own handlers are not used. A read of such a resource now carries the caller's `_meta` (principal, partition) and the consumer's declared capabilities to policy, audit and the upstream, like any other read. New: `MCPClient.resourceServer(uri)` and the `forward` option `allowInputRequired`.

  The same goes for the requests the gateway makes itself: `skills/list`, `skills/get`, a skill file's `resources/read`, the `events/list` behind a passed-through events request, and an upstream call made by a gateway-local tool. New: the `refuseInput` option of `listSkills`, `getSkill`, `readSkillFile`, `readSkillDirectory` and `listEvents`.

## 0.9.0

### Minor Changes

- 834f047: Gateway: add the `localTools` option (`GatewayLocalTools`), tools the gateway serves itself, listed first under the names given, optionally hiding the upstreams' tools (`upstream: "hide"`). A local tool's `call` gets a context with the tools this caller may see (`listTools()`, after `filter`/`annotate`) and `callTool(server, tool, args, { run })`, which makes an upstream call exactly as a direct `tools/call` would (same `_meta` hand-over, routing facts and interceptor chain). Also add `CallContext.run` and `CallAuditEntry.run` (`CallRunInfo`: `kind`, `id`, `seq`) to mark a call as one step of a run started on the caller's behalf; interceptors and policies can read it, the audit entry carries it, and it is never sent upstream. Both are inert when unused. Used by `@johnhenry/mcp-gate`'s code mode.

## 0.8.0

### Minor Changes

- fb816ff: Gateway: `interactions: "forward"` now covers `resources/read` (same guarantees as tool calls and prompts: `requestState` byte-for-byte, redaction, answer guard, never cached, audited on both hops), and works for 2025-era upstreams: their server-initiated `elicitation/create` is relayed to the consumer in its own era's form (an `input_required` round for a modern consumer; the SDK's server-initiated `elicitation/create` for a 2025-era consumer that declared the capability) through the new `InteractionRelay` (install it as the client's `interactions`). Calls to a relayed upstream run one at a time, answers are bound to the verified principal, partition and call by a one-use `requestState`, and an unanswered request is declined after a timeout. New `guardInputRequests` option; `ReadResourceOpts.interaction`; the answer guard gains `kind: "resource"`. `subscriptions/listen` now honours `inboundAuth.required` (it bypassed the request-handler wrapper), and `list_changed` is only sent when the visible catalog changed.

### Patch Changes

- 9f272bb: Fix `mcp-query-inspect` and `mcp-query-codegen` doing nothing when run from an install. Both checked whether they were the entry script by comparing `import.meta.url` with `process.argv[1]` as strings; an installed bin is a symlink, so the check never matched and the command exited 0 with no output. They now compare real paths, as the `mcp-gate`, `mcp-contract` and `mcp-record` CLIs already do.

## 0.7.0

### Minor Changes

- 3363512: OAuth debugging and inbound auth. `instrumentAuthProvider` now records which registration mechanism produced the client (`cimd` or `dcr`), what discovery offered (CIMD support, DCR availability, `iss` support, DPoP algorithms), an `issuerCheck` step once the code-exchange leg starts, and the DPoP key thumbprint only (never the key); `authNote()` lets a host add its own steps. `@johnhenry/mcp-query/server` gains `inboundAuth` on `createGateway` / `createGatewayHandler` plus `applyInboundAuth`: a host-verified bearer token (`requireBearerAuth` / `verifyBearerToken`) is mapped into the call `_meta` (`principal`, `partition`, `authScopes`, `authClientId`) at one choke point covering every registered handler (tasks, skills and extension pass-through included), and caller-supplied values for those keys are dropped.
- e3f8f5c: Opt-in connection preflight from a Server Card: `ConnectionConfig.cardPreflight: { cardUrl, serverUrl?, fetch?, allowInsecureLocalhost?, timeoutMs? }` fetches the server's card (hardened discovery fetch, 3s default budget) before a fresh connect and uses the protocol versions it lists as the connection's `versions`, so a modern-only or legacy-only server is reached without a failed probe. It is advisory only: a card that cannot be fetched or parsed is ignored, a connect that fails with the card's versions retries once with the connection's normal configuration, explicit `versions` / `versionNegotiation` win (the card is not fetched), and everything after connecting comes from the live server. Also exports `cardProtocolVersions(options)` from `@johnhenry/mcp-query/discovery`.
- 3cc0f6e: Deprecation notes for the features MCP 2026-07-28 deprecates. `@deprecated` JSDoc now points at SEP-2577 and the twelve-month minimum window (SEP-2596) on the sampling and roots handler options and on the logging options (`defaultLogLevel`, `CallContext.logLevel`, `setLogLevel`), and on the `SSEClientTransport` re-export from `@johnhenry/mcp-query/transports` (HTTP+SSE is reclassified Deprecated by SEP-2596). In development, a modern-era server that asks for sampling or roots now triggers a one-time `console.warn`; silence it with `silenceDeprecationWarnings()` or `MCP_QUERY_SILENCE_DEPRECATIONS=1`. It never fires in production or under test runners. The optional `_meta` the draft revision restores on sampling, elicitation and roots types now passes through the handlers and the `InteractionBroker` in both directions: a `roots` handler receives the request's `_meta` and may return `{ roots, _meta }` (a plain array still works), and an elicitation `InteractionDecision` can carry `_meta` onto the result.
- 7f4791b: Client support for the MCP Events extension (`io.modelcontextprotocol/events`, SEP-3415, Beta, protocol 2026-07-28+): `connection.supports("events")`, `client.listEvents(server?)` (cached under the SEP-2549 helpers, invalidated by `notifications/events/list_changed`), and `client.events(server, name, input, opts)` returning a subscribable (`subscribe` / `getSnapshot` / `close` / `refresh`) that polls `events/poll`, honours `nextPollMs` and `hasMore`, resumes from its last cursor across failures and reconnects, dedupes on `eventId`, and reports `truncated: true` as an explicit gap. Poll delivery only: `mode: "stream"` rejects with a clear `MCPError`, and webhook subscription is not driven. Built on mcp-query-defined schemas over the SDK's raw `request()` with a runtime probe for whether the installed SDK era-gates `events/*`, so it works on SDK 2.0.0. Every list and poll runs through the interceptor chain as a new `event` operation kind (`OperationKind` and `CallAuditEntry.kind` gain `"event"`; an interceptor that passes unknown kinds to `next` is unaffected, and a policy that denies unknown kinds will now deny events). New: `useEventTypes` / `useEvents` in `/react`; `verifyEventWebhook` / `generateWebhookSecret` in `/server` (Standard Webhooks receiver-side check); `MockMCPServer({ events })` with a controllable source in `/testing`.
- 1a9f81b: EXPERIMENTAL, may change: opt-in prototype of the MCP file uploads/downloads extension (`io.modelcontextprotocol/files`, a working-group draft with no SEP and no SDK support). Enable with `new MCPClient({ experimental: { files: true } })`; nothing changes for anyone who does not. `callTool` accepts `Blob` / `File` / `{ name, mimeType, data }` for `x-mcp-file` params (inline within the server's `maxInlineBytes`, `accept` / `maxSize` checked first), handles `resultType: "upload_required"` as a retry round next to `input_required` (each upload is its own audited `extension` operation, `files/upload`, through the interceptor chain; HTTPS only, no redirects, private addresses refused, `credentials: "include"` only for allowlisted hosts, `expiresAt` and the call's `signal` respected, injectable `fetch`), and `client.fetchDownload()` fetches a result's download target (size and digest checked, never written to disk). Interim results and calls that carried files are never cached; results carrying download URLs get a staleTime capped at their expiry. `MockMCPServer({ files })` and `MockUploadSink` are test fixtures. Limit, probed on `@modelcontextprotocol/client` 2.0.0: on the 2026-07-28 wire the SDK rejects `upload_required` before mcp-query sees it, so the out-of-band upload flow cannot complete there (reported as a clear `MCPError`; `upload` is therefore not declared by default). Inline transfer and downloads work. See `docs/files-extension.md`.
- a1dfc17: Gateway: extension negotiation and pass-through (#82 items 3, 4, 5). `createGateway` / `createGatewayHandler` take an `extensions` option and compute `capabilities.extensions` from what upstreams advertise and policy allows, offering an extension only to a consumer that declared it, and telling the upstream exactly what the consumer declared (per-request client capabilities on modern connections). MCP Apps (`io.modelcontextprotocol/ui`) now negotiates through the gate: `_meta.ui` and `ui://` resources pass through to declaring consumers only. Tasks (`io.modelcontextprotocol/tasks`): task handles are forwarded to declaring consumers with namespaced, HMAC-signed `taskId`s bound to the partition and principal (no server-side state; `extensions.tasksSecret` shares them across instances), `tasks/get|update|cancel` route to the owning upstream through the interceptor chain, and a consumer that did not declare tasks still gets the final result. Skills (`io.modelcontextprotocol/skills`): `skills/list` / `skills/get` aggregate upstreams with the origin in each `skill://` URI, and file reads route back byte-for-byte (never rewritten). New opt-in `extensions.passthrough` re-serves allowlisted unknown extension methods. New `MCPClient.forward()` sends a raw request through the interceptor chain; `Operation.kind` / `CallAuditEntry.kind` gain `"task"` and `"extension"`; `AuthzRequest.method`; new gateway options `partitionFrom`, `skillFilter`, `audit`; `AnswerGuardRequest.kind` gains `"task"`.
- fc9a255: Gateway stateless-era details and routing headers (#82 items 6 and 7). `createGatewayHandler` rejects a request whose `Mcp-Method` / `Mcp-Name` / `Mcp-Param-*` headers disagree with the body with HTTP 400 and `HeaderMismatch` (-32020), including the `Mcp-Param-*` check the SDK's low-level server does not do and the `tasks/*` and `events/*` names. `CallContext.routing` / `CallAuditEntry.routing` carry the body-verified method, name and `x-mcp-header` values for policy, rate limits and audit. The consumer's `clientInfo`, `logLevel` and `traceparent` / `tracestate` / `baggage` now traverse the gate; aggregated lists carry the minimum upstream `ttlMs` and `cacheScope: "public"` only when every upstream said so and the list was not filtered (including `resources/templates/list`, which had no hint); lists are returned in a deterministic order. The client sends `Mcp-Param-*` headers on the task-augmented `tools/call`, on `events/*` (re-listing and retrying once on HeaderMismatch) and on `forward()` with an `inputSchema`, and records each upstream list's `cacheScope` in its cache entry.
- d1839fe: Skills over MCP, the rest of the client side. `client.readSkillDirectory(uri, server)` (also on `scope()`) reads a skill directory over `resources/directory/read` when the server advertises `directoryRead` (a clear `MCPError` otherwise), cached under the server's ttl and run through the interceptor chain as a `skill` operation. `CallContext.meta` now travels as `_meta` on `skills/list`, `skills/get`, directory reads and the `resources/read` behind `readSkillFile`: the SDK's `SkillsClient` takes no `_meta`, so it is given a view of the SDK `Client` that injects it. New opt-in `MCPClientConfig.skillApproval` (default off, needs `interactions`) routes the first read of a skill through the `InteractionBroker` (`gate("confirm", ...)`, payload `{ action: "skill-load", ... }`), bound to the manifest's digest set so a changed manifest asks again; a denial is an `MCPError` and nothing is cached. Verified skill files also use the configured `cacheStore` (digest-keyed, re-hashed against the manifest on read-back, `cacheScope` respected). Adds `skillFileCacheKey`, the `SkillDirectory` / `SkillApprovalConfig` types, and `MockMCPServer` `skillsDirectoryRead` + `skillMetaLog`.

## 0.6.0

### Minor Changes

- a3ab7bb: Add a `@johnhenry/mcp-query/browser-bundle` export: one self-contained, minified ESM file (`dist/browser/mcp-query.browser.js`) with the MCP SDK client, zod and agent-query-core inlined, plus the browser-safe parts of `@johnhenry/mcp-gate` (`createGateClient`, policy and redaction helpers). One import in a browser makes no further requests, so hosts can pin and vendor it. React hooks stay out of the bundle. Existing export paths are unchanged. The README has a size table (`npm run size-table`).
- 8596e26: Forwarded interaction rounds (`interactions: "forward"`) now guard the consumer's answers on their way upstream. mcp-gate applies its `redact` rules to `inputResponses` (never to `requestState`, which stays byte-for-byte), and a new `answerPolicy` config (rules or a function receiving an `AuthzRequest` with `kind: "answer"`) gives allow / deny / approve a say per answer: a denied answer becomes `{ action: "decline" }`. With no `answerPolicy`, answers are allowed as before. The answer hop's audit entry records `redactedFields` and `declined` (names only). mcp-query adds the `guardAnswers` gateway option and its types, `AuthzRequest.kind: "answer"`, and the audit fields. It also fixes the gateway's `-32004` `GatewayUpstreamCapabilityError` translation, which never fired because `MCPClient` wraps the SDK error in an `MCPError` first: consumers of an `answer`/`deny` gateway now get `-32004` instead of the upstream's raw `-32021` (forwarding gateways keep `-32021`, which names the consumer's own missing capability).
- 103acf6: Gateway MRTR pass-through (#82, slice 1). `createGateway` / `createGatewayHandler` take `interactions: "answer" | "forward" | "deny"` (or `{ default, upstreams }`): with `"forward"`, an upstream `input_required` result on a 2026-07-28 connection is returned to the gateway's consumer (`requestState` untouched) and the consumer's retry is routed back to the same upstream; the default `"answer"` is unchanged. `MCPClient.callTool` / `getPrompt` accept `interaction` (manual MRTR), an interim `input_required` result is never cached, and `CallAuditEntry` gains `interaction`. `@johnhenry/mcp-gate` adds the `interactions` config key, a fail-closed `urlElicitation` allow/deny host policy for forwarded URL-mode elicitations, and redaction that leaves `requestState` alone.
- f93f134: The interceptor chain now covers `getPrompt` (`kind: "prompt"`), the skills calls `listSkills`/`getSkill`/`readSkillFile` (`kind: "skill"`) and the catalogs behind `listTools`/`listResources`/`listResourceTemplates`/`listPrompts` (`kind: "list"`, run where the catalog is fetched or re-fetched, so the synchronous accessors return what the chain answered and a throwing interceptor hides the catalog). New: `OperationKind` gains `list | prompt | skill`, `Operation.method`, `CatalogName`, async `client.discover(catalog, server?, { context })` (also on `scope()`, plus `scope().getPrompt`), and `listFilter({ keep, annotate })` in `@johnhenry/mcp-query/server`. Interceptors written against `read | call | query` keep working if they pass other kinds to `next`. `authorize()` treats `"approve"` on a `list` as allow, `rateLimit` and `circuitBreaker` skip `list`, and a synchronous throw from an interceptor is now audited like an async one. An `authorize` policy that denies every kind it does not recognise will now also deny the new kinds.
- 739cf37: Add `@johnhenry/mcp-query/discovery`: Zod schemas for MCP Server Cards (SEP-2127) and the AI Catalog envelope, `fetchServerCard(url, opts)`, `discoverFromDomain(domain, opts)` (reads `/.well-known/ai-catalog.json`), remote URL resolution, and `compareCardToLive` to flag disagreement with a live server. Fetches are HTTPS-only (loopback http behind an explicit option), size-capped, time-limited, refuse cross-origin redirects, check the content type and accept an injectable `fetch`; results are untrusted display data and nothing is registered or connected.
- 5766b56: Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640): `connection.supports("skills")`, `client.listSkills(server?)`, `client.getSkill(uri, server)` and `client.readSkillFile(skill, ref?)` built on the SDK's `SkillsClient`, so size, digest and frontmatter verification is the SDK's and failures surface as `MCPError` with the reason preserved (`skillVerificationReason`). Listings honor SEP-2549 `ttlMs`/`cacheScope`, are keyed per server and `client.scope()` partition, go stale on `resources/list_changed`, and verified files are cached by manifest digest. Adds `useSkills` / `useSkill` and a `MockMCPServer` `skills` fixture (including tampered-digest/size/frontmatter cases). Needs `@modelcontextprotocol/client` >= 2.4.0 at call time; the peer range is unchanged and older SDKs get a clear `MCPError` naming the minimum version.
- 98c45c2: Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663) now works on 2026-07-28 connections when the installed `@modelcontextprotocol/client` is 2.3.0 or newer: `callToolTask`, `getTask`, `cancelTask` and `input_required` rounds via `tasks/update`. The unconditional modern-era gate is replaced by a runtime probe of the SDK, so SDK 2.0.x (still within the `^2.0.0` peer range) fails fast with an accurate message that names the 2.3.0 requirement. Modern-era task status is poll-only because the SDK client has no `taskIds` filter for `subscriptions/listen`.

## 0.5.0

### Minor Changes

- 999aba4: `queryTool(name, args, { signal })` lets a caller cancel its own wait: that caller's promise rejects with an `AbortError` when its signal fires (immediately, without starting a request, if it is already aborted). The underlying request, which is de-duplicated across callers, is cancelled only once every caller waiting on it has aborted; a cancelled fetch no longer marks the cache entry as errored. `MockMCPServer` tool handlers also receive the request's `signal` on their context.

## 0.4.0

### Minor Changes

- 899de5b: `webMcpToolServer` now passes `annotations` and `title` from `getTools()` descriptors through to `tools/list`, and sends `notifications/tools/list_changed` when the model context fires a `toolchange` event (the listener is removed when the transport closes).

## 0.3.2

### Patch Changes

- a3730ae: `webMcpToolServer` now works against native WebMCP and `@mcp-b/global` 5.1: it calls `executeTool(tool, inputArgumentsJson)` with the descriptor from `getTools()` and parses the JSON-string (or `null`) result, parses string `inputSchema`s, falls back to `navigator.modelContextTesting.executeTool(name, json)`, and keeps the legacy `executeTool(name, args)` shape for hosts whose tools carry `execute`. The default model context also falls back to `navigator.modelContext`, and `bridgeToWebMCP` no longer leaks an unhandled rejection from native `registerTool` returning a rejected promise (#54).

## 0.3.1

### Patch Changes

- 2faddd8: Add an opt-in `extensions` option to `MCPClientConfig` for advertising extra MCP extensions in
  `capabilities.extensions` (e.g. `io.modelcontextprotocol/ui` for an MCP Apps host); the built-in tasks
  extension is unaffected. `MockMCPServer` (`@johnhenry/mcp-query/testing`) gains `_meta` on tools/resources and a
  `clientCapabilities()` accessor.

## 0.3.0

### Minor Changes

- 25b09fd: `MCPCache.onExternalInvalidate(listener)` (reachable as `client.cache.onExternalInvalidate`): register a listener on an already-constructed cache that fires on every tag/key invalidation, protocol-driven or declared, whether or not a local entry matches. Returns an unsubscribe function; a constructor-supplied `events.onExternalInvalidate` keeps working. Exports the `ExternalInvalidateEvent` type (#24).

## 0.2.2

### Patch Changes

- 48b6dad: Widen the `@modelcontextprotocol/client` and `@modelcontextprotocol/server` ranges from the exact `2.0.0` to `^2.0.0`, so consumers on any 2.x SDK install without `ERESOLVE` peer warnings. In `@johnhenry/mcp-query` these are peer dependencies; in `@johnhenry/mcp-gate` they are regular dependencies, so the wider range lets npm dedupe to the single SDK copy the consumer already has instead of installing a second 2.0.0. The suite passes against SDK 2.0.0 (the floor) and the latest 2.x (2.3.1), and CI now runs the SDK-using packages against both (#42).
