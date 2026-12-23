---
"@johnhenry/mcp-query": minor
---

Gateway: add the `localTools` option (`GatewayLocalTools`), tools the gateway serves itself, listed first under the names given, optionally hiding the upstreams' tools (`upstream: "hide"`). A local tool's `call` gets a context with the tools this caller may see (`listTools()`, after `filter`/`annotate`) and `callTool(server, tool, args, { run })`, which makes an upstream call exactly as a direct `tools/call` would (same `_meta` hand-over, routing facts and interceptor chain). Also add `CallContext.run` and `CallAuditEntry.run` (`CallRunInfo`: `kind`, `id`, `seq`) to mark a call as one step of a run started on the caller's behalf; interceptors and policies can read it, the audit entry carries it, and it is never sent upstream. Both are inert when unused. Used by `@johnhenry/mcp-gate`'s code mode.
