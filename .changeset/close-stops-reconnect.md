---
"@johnhenry/mcp-query": patch
"@johnhenry/mcp-gate": patch
---

`close()` and `removeServer()` now end a connection for good. If the last connect had failed, or a (re)connect was still under way, the connection came back after the close, for example with a new child process for a stdio server.
