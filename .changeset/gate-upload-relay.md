---
"@johnhenry/mcp-gate": minor
"@johnhenry/mcp-query": minor
---

mcp-gate can pass a server's request for a file upload on to its consumer (experimental files extension).

With `experimental.files: { upload: true, allowUploadHosts: [...] }`, a consumer that speaks 2026-07-28 and declares `upload` gets the upload targets, sends the bytes straight to those hosts and repeats the call; the gate hands the repeat to the same upstream. Until now the gate refused such a request even with that setting. Without it nothing changes.

- Every target must be an `https` URL on an allowed host. A target with a `path`, or one that needs the gate's credential, is refused.
- The repeat works once, only for the same caller, tool and arguments, and within `uploadTimeoutMs` (default one hour).
- The `mcp-gate` command also speaks 2026-07-28 over stdio when `upload` is on, and `gate.serveStdio()` does so in your own code.
- mcp-query: `createGateway` and `createGatewayHandler` take `uploads`.
- Fixed: with `rateLimit: { concurrency: 1 }`, an upload by the gate's own client waited forever.
