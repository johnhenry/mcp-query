---
"@johnhenry/mcp-gate": patch
---

Experimental files extension: the gate's upload rule also applies to the current draft's upload request (an `input_required` result with upload targets under `_meta["io.modelcontextprotocol/files"].uploads`), not only to the older `upload_required` result type. It is refused the same way, and the audit entry records the hosts.
