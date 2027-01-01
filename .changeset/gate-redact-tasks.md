---
"@johnhenry/mcp-gate": minor
---

`redact` covers every field of a task snapshot and of an `input_required` round except what routes it: a `taskId` and, in a round, a `requestState` that are strings, known `status` and `resultType` values, and timestamps. Snapshots that a 2025-era upstream pushes to `gate.client` (`notifications/tasks`) are covered too.
