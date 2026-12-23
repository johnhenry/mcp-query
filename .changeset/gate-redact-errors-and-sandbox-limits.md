---
"@johnhenry/mcp-gate": patch
---

`redact` now also rewrites the message and `data` of an error an upstream call fails with (a JSON-RPC error, not only an `isError` result). The error keeps its class and code. A direct caller, a code-mode program and the audit entry's `error` all get the redacted text.

Code mode: the sandbox process checks the size of a call's arguments (1 MB) and cuts over-long unknown server or tool names before anything is sent to the gateway, so the gateway no longer receives and parses them first.

Code mode: `codeMode.limits.cpuMs` is now also enforced by the gateway. It kills the sandbox process with `limit_cpu` once a run has computed for `cpuMs` plus 500 ms, which stops programs whose time goes into long native operations; before, only the wall clock stopped those.
