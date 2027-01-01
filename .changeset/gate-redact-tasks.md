---
"@johnhenry/mcp-gate": patch
---

`redact` covers every field of a task snapshot and of an `input_required` round except what routes it (`taskId`, `status`, `resultType`, timestamps, `requestState`).
