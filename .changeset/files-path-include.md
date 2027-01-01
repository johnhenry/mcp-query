---
"@johnhenry/mcp-query": minor
---

Experimental files extension (`experimental.files`), the remaining client rules of the draft:

- `path` targets and `credentials: "include"` work once the connection names its address and credential: `ConnectionConfig.experimental.files: { mcpAddress, authorization, canonicalUri }`. `include` sends the MCP `Authorization` value, only to the server's own origin. On stdio both are refused.
- **Breaking, experimental only:** the option `credentialHosts` is gone. It sent cookies to hosts of your choice, which the draft does not allow. Remove it: for the server's own origin set `mcpAddress` and `authorization` (above); credentials for other hosts are no longer possible.
- When the call that follows an upload gets no answer, a page that is no MCP answer, or `-32602`, the error says that the tool may have run (`data.files: "outcome-unknown"`).
- The devtools log no longer holds the `requestState` and inline file bytes of a call, nor the secrets of download targets in `notifications/tasks`.
- `persistCache` leaves out results with download targets; their signed URLs were saved with the cache.
- File ids are unique within a call, an empty file never carries `data`, and a server that advertises an unknown `revision` is treated as one without the extension.
- A gateway leaves `path` and `include` download targets out of results for its consumers, which cannot fetch them.

Removed, as announced in 0.10.0: `isUploadRequiredResult` (use `isUploadRequest`), `UploadRequiredShape` (use `UploadRequestShape`) and the mock server's `repeatUploadRequired` (use `repeatUploadRequest`).
