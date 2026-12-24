---
"@johnhenry/mcp-query": minor
---

**Breaking (experimental files extension only):** the client follows the current draft of `io.modelcontextprotocol/files` (2026-12-18). An upload request is an `input_required` result with the targets under `_meta["io.modelcontextprotocol/files"].uploads`; `resultType: "upload_required"`, which the draft removed on 2026-12-14, is no longer recognised. The out-of-band upload now completes on every supported SDK version (2.0.0 and newer); with the old shape it could not complete on any. There is no switch back to the old shape: a server that still sends it gets the SDK's "Unsupported result type" error, so pin the previous version or send the file inline. Nothing changes unless `experimental.files` is set, and `upload` is still off by default.

New exports `isUploadRequest` and the type `UploadRequestShape`. `isUploadRequiredResult` and `UploadRequiredShape` stay for one release as deprecated aliases and now describe the current shape. An upload request also fails the call, before any byte is sent, when it carries `inputRequests`, when `upload` is not enabled, or when the file was given as metadata only; `queryTool` and `callToolTask` refuse one, also as the result of a finished task. `MockMCPServer` issues the current shape; its `repeatUploadRequired` option is now `repeatUploadRequest` (the old name still works).
