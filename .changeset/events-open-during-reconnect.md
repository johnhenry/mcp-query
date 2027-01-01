---
"@johnhenry/mcp-query": patch
---

An event subscription (`client.events`, `useEvents`; polling and push) that is opened while the connection is reconnecting waits for the connection, with `status: "reconnecting"`. It ended with `status: "error"`, "Not connected".
