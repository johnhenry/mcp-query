---
"@johnhenry/mcp-gate": minor
"@johnhenry/mcp-query": minor
---

mcp-gate can pass a server's request for a file upload on to its consumer (experimental files extension).

With `experimental.files: { upload: true, allowUploadHosts: [...] }`, a consumer that speaks 2026-07-28 and declares `upload` gets the upload targets, sends the bytes straight to those hosts and repeats the call; the gate hands the repeat to the same upstream. Until now the gate refused such a request even with that setting. Without it only the error changes that is named under "Also with uploads off".

- Every target must be an `https` URL on an allowed host. A target with a `path`, or one that needs the gate's credential, is refused.
- The repeat works once, only for the same caller, tool and arguments, and within `uploadTimeoutMs` (default one hour).
- The `mcp-gate` command also speaks 2026-07-28 over stdio when `upload` is on, and `gate.serveStdio()` does so in your own code.
- mcp-query: `createGateway` and `createGatewayHandler` take `uploads`.
- With `upload: true` and `interactions: "forward"`, the repeats of question rounds must reach the same gate process too, if the consumer declares `upload`. The gate keeps the upstream's `requestState` in memory and gives the consumer a token.
- At most 100 rounds are open per caller and 1000 in all; the oldest makes room for a new one. On a gate that several callers share, use `inboundAuth`.
- Fixed: with `rateLimit: { concurrency: 1 }`, an upload by the gate's own client waited forever.

Also with uploads off:

- An upstream that asks for an upload nobody offered now gives the consumer `-32003` instead of `-32603`, and the audit entry says `denied`.

With uploads on, an upstream `requestState` that itself starts with `gwup1.` is refused on the repeated call: the gate takes it for one of its own tokens.
