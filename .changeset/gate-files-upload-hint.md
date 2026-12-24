---
"@johnhenry/mcp-gate": patch
---

Experimental files extension: when the gate refuses an upload request whose hosts are all allowlisted, the message now points at `experimental.files.upload` for the current draft's shape (which the gate's own client can perform) and no longer for the removed `upload_required` shape. The files rules (upload refusal, download hosts) now also apply to the result of a finished task, as they do to a direct result.
