---
"@johnhenry/mcp-gate": minor
---

`redact` covers every field of a task snapshot and of an `input_required` round except what routes it: a `taskId` and, in a round, a `requestState` that are strings, known `status` and `resultType` values, and timestamps.

`redact` applies before `gate.client` caches an answer or an error. The cache, the React hooks and `callToolTask` handles hold redacted text, and so do polled and pushed task snapshots. Each rule is applied once, and policies, approvals, limits and audit see no additional operations.
