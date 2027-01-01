---
"@johnhenry/mcp-gate": minor
---

Experimental files extension: `{ url }` upstreams tell the gate's client their address and credential, so file targets given as a `path` or with `credentials: "include"` work on `gate.client`. A `path` target is judged by the upstream's own host. A target without a readable host is no longer let through by a `"*"` in `allowDownloadHosts`.
