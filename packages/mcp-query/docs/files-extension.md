# File uploads and downloads (`io.modelcontextprotocol/files`): experimental, may change

> **Experimental, may change.** The extension is a working-group draft. It is not part of the MCP
> specification (`SEP-3635` proposes it, open and in draft) and has no SDK support. Everything described here is opt-in, prefixed
> `experimental` in the API, and can break in any release. Do not build on it without pinning versions.

Tracked in [#84](https://github.com/johnhenry/mcp-query/issues/84).

## Sources this was built from

- Draft: <https://github.com/modelcontextprotocol/experimental-ext-file-uploads>
  `specification/draft/file-uploads.md`, commit `de5d3fb0e82cbc6ed3c5f2644704f6d81897106b` (2026-12-18).
  This is the source of every wire shape below.
- Announcement: <https://blog.modelcontextprotocol.io/posts/exploring-file-uploads-and-downloads-in-mcp/>.
  Where the post and the draft differ (the post shows `digest` as a bare hash, the draft makes it
  `{ algorithm: "sha-256", value }`), the draft wins.

The 2026-11-09 revision of the draft used its own result type, `upload_required`. The draft removed it on 2026-12-14
(commit `0608027`): an upload request is now a core `input_required` result. mcp-query speaks only the current shape.

## Turning it on

```ts
const client = new MCPClient({
  servers: { files: { transport, versions: ["2026-07-28"] } },
  experimental: { files: true }, // or { upload, download, maxInlineBytes, fetch, ... }: see ExperimentalFilesOptions
});

await client.callTool("save_to_folder", {
  folderId: "fld_1",
  file: new File([bytes], "Q3 report.pdf", { type: "application/pdf" }), // Blob | File | { name, mimeType, data }
});
```

Without `experimental.files` nothing changes: no capability is declared, arguments are sent as given,
`fetchDownload` throws.

| Option | Default | Meaning |
| --- | --- | --- |
| `download` | `true` | declare `download` (the client accepts download targets) |
| `upload` | `false` | declare `upload` (the out-of-band flow): file bytes go straight to URLs the server names |
| `maxInlineBytes` | server's | client-side cap on total inline bytes per request (the smaller of this and the server's) |
| `fetch` | global | injectable fetch for uploads and downloads |
| `allowInsecureLocalhost` | `false` | permit `http://` and loopback targets (tests) |
| `allowPrivateAddresses` | `false` | permit private, link-local, loopback and other non-global addresses |
| `allowedHosts` | any public host | client-side allowlist of target hosts |
| `resolveHost` | none | resolve a name to addresses so one pointing at a private address is refused (the core cannot resolve names; without it DNS rebinding is not covered) |
| `digest` | `false` | always send a SHA-256 `digest` (otherwise only when the tool's schema requires it) |

### The server's own address and credential

A target can be a `path` under the MCP address, and it can ask for the credential your MCP requests carry
(`credentials: "include"`). The transport reveals neither, so a connection has to name them; without it such targets are refused:

```ts
servers: {
  files: {
    transport: () => new StreamableHTTPClientTransport(new URL("https://mcp.example.com/mcp"), { authProvider }),
    versions: ["2026-07-28"],
    experimental: {
      files: {
        mcpAddress: "https://mcp.example.com/mcp", // after redirects, if it redirects
        authorization: async () => `Bearer ${(await authProvider.tokens())?.access_token}`, // read for each transfer
        // canonicalUri: only if authorization discovery told you one that differs from mcpAddress
      },
    },
  },
},
```

`mcp-gate` fills this in for `{ url }` upstreams. On stdio it is ignored: a stdio server has no address, and the draft allows
only `url` targets with `credentials: "omit"` there.

## What is implemented (all verified against the draft above)

- **Capability.** Declared as `capabilities.extensions["io.modelcontextprotocol/files"]` = `{ upload?: {}, download?: {} }`; the SDK
  puts it in the per-request `io.modelcontextprotocol/clientCapabilities` envelope. A server that advertises a `revision` is
  treated as one without the extension (none is known yet). The server's advertised `upload` and
  `maxInlineBytes` are read from its capabilities; a client never sends a file to a server that did not advertise the extension.
- **File arguments.** Top-level tool properties marked `x-mcp-file` (`{ accept?: string[]; maxSize?: number }`). A `Blob`, `File` or
  `{ name, mimeType, data }` becomes a `FileInput` (`id`, `name`, `mimeType`, `size`, optional `digest`, optional base64 `data`).
  `accept` and `maxSize` are checked before anything is sent. Files go inline while the running total fits `maxInlineBytes`, the
  rest go out of band. A zero-byte file is sent with no `data` and no upload. Interceptors, audit and devtools see the metadata only,
  never `data`.
- **Upload round.** An `input_required` result with `_meta["io.modelcontextprotocol/files"].uploads: UploadTarget[]`, a string
  `requestState` and no `inputRequests` (`null` counts as absent; anything else, `{}` included, fails the call). The client checks that the
  list is exactly the files sent without `data`, vets every target before sending any bytes, performs each upload as its own
  operation through the interceptor chain (`kind: "extension"`, `method: "files/upload"`, `target` = host, `args` = file id, name, size,
  mime type, digest, host, method, never bytes, the URL or a credential), then retries the same `tools/call` with `requestState` echoed unchanged
  (and no earlier `inputResponses`).
  A failed or refused upload means no retry. A second upload request in one call fails the call.
- **Targets.** HTTPS only (`http` only for loopback behind `allowInsecureLocalhost`); no userinfo; no redirects (a 3xx fails the
  transfer); never cookies; `Authorization`, `Cookie`, fetch-forbidden, `Proxy-*`/`Sec-*` headers refused; proxy-steering headers
  refused on `include` and `path`; `form` rules (POST only, no content headers, field
  name rules); `expiresAt` must be RFC 3339 with a zone and in the future, re-checked just before each transfer; non-global addresses
  refused (IPv4 and IPv6 literals, `localhost` names, optional `resolveHost`); unknown members refused at any depth; `null` members ignored.
- **`path` targets.** Appended to the path of `mcpAddress`, before its query. Only letters, digits, `-`, `_`, `~`, `.` in each segment, and
  no `.` or `..` segment. Plain http only if the MCP address is on loopback; the address itself may be private. `allowedHosts` applies.
- **`credentials: "include"`.** Accepted on a `path` target, or on a `url` with the origin of `canonicalUri` (default: `mcpAddress`). The
  `authorization` value is sent with it, and with nothing else. It never appears in an operation, the audit trail or the devtools log.
- **No automatic repeats.** Neither an upload nor the call that follows it is sent again. If that call ends without an answer, or with
  `-32602` (a server's answer to a retry it has seen before), or with a page that is no MCP answer, the tool may have run: the error says so and has `data.files: "outcome-unknown"`.
  Tell the user or model, and do not call again unasked.
  `form` targets are sent as `multipart/form-data` built by hand: fields in order, then the file, a 128-bit random boundary,
  WHATWG quoting, base name only for `filename`. Without `form`, `Content-Type` is sent exactly as the target lists it.
- **Downloads.** `result._meta["io.modelcontextprotocol/files"].downloads`. `client.fetchDownload(server, target)` vets the target,
  runs it through the chain (`method: "files/download"`), GETs with no redirects, aborts once more than `size` bytes arrive, checks the
  final length and the SHA-256 `digest`, and returns the bytes in memory. It never writes to disk.
- **Caching.** An upload request is never cached, and only `callTool` performs one: `queryTool` and `callToolTask` refuse it, the latter
  whether it is the immediate answer or the result of the finished task (`handle.result()` rejects, `getTask` and `getTaskResult` throw, and the
  cached snapshot leaves the result out). A call that carried files is never cached. A cached tool result that
  carries download URLs is cached no longer than its earliest `expiresAt` and is kept out of the shared L2 store and of `persistCache`. (`cache.dehydrate()` still contains it.) Bytes are never cached.
- **Audit.** `CallAuditEntry.files` on the upload/download step: `phase`, `fileId`, `name`, `mimeType`, `size`, `digest`, `host`, `method`.
  Never content, never the URL (it carries a secret signature). The devtools message log keeps the origin of a target's URL and the names
  of its headers and form fields; the rest, `requestState` and inline `data` are redacted, also in a task's result and in `notifications/tasks`.

## SDK versions

The out-of-band flow works on every `@modelcontextprotocol/client` this package accepts (tested on 2.0.0, the CI floor, and on
the locked version). The SDK client on its own would not get there: its multi-round-trip driver answers a result without
`inputRequests` by retrying at once, before any byte is sent, and 2.0.0 and 2.1.0 drop the `_meta` of an `input_required` result.
With `experimental.files` on, mcp-query therefore picks an upload request out at the transport and hands it to `callTool`
unchanged (`src/core/uploadRequests.ts`). Ordinary `input_required` rounds of the same call are still answered by your handlers.

- **2025 wire:** the draft applies to 2026-07-28 and later. A legacy request has no per-request capability declaration, so a
  server cannot know the client supports the extension. Not supported there.
- `upload` stays off by default: with it on, the client sends file bytes to URLs the server names.

## Gate decision (mcp-gate)

Uploads bypass the gate by design: the client sends bytes straight to a URL the server names. The owner's decision is that the gate
**denies by default**.

- An upload request that reaches a gate (or a round in the older `upload_required` shape) is refused (`-32003`, audited `denied`, the error names the hosts, never the URL)
  unless every upload URL's host matches `experimental.files.allowUploadHosts` (host globs). With the gate's own client performing the
  upload (library mode, `experimental.files.upload: true`, which requires a non-empty `allowUploadHosts`), the host is judged on the
  separate `files/upload` operation before any bytes move, and an allowed upload is audited with file name, size, digest and host.
  The result of a finished task is judged like a direct one, whether the gate polls the task for a consumer that did not declare tasks or the
  consumer polls it itself (`tasks/get`); so are its download URLs, below. In library mode the chain sees `callToolTask` start, not the
  result its handle resolves to; there the client's own refusal applies (`experimental.files` with `upload` or `download`).
  As a gateway, the gate passes an allowed request on to its consumer; see "Uploads through a gateway" below.
- Download URLs in results follow `allowDownloadHosts`: by default non-allowlisted entries are **stripped** from `_meta` (the rest of the
  result is untouched, the audit entry records the stripped hosts); `downloads: "refuse"` fails the whole call instead. Strip was chosen
  because a half-useful result is better than a failed call, and the model never sees these URLs anyway; refuse is there for strict setups.
- `x-mcp-file` arguments are limited by `maxFileSize` and `accept` (MIME allowlist).
- A `path` download target counts as the upstream's own host. A target without a readable host is never allowed, also not by `"*"`.
- A gateway hands its consumers only download targets they can fetch: `path` and `credentials: "include"` targets, which mean the address and
  the credential of the gate itself, are always left out. Fetch those with `gate.client.fetchDownload` in library mode.
- The upload refusal is always on. The download stripping and
  argument limits apply only when `experimental.files` is configured, so an unconfigured gate behaves as before.
- The gate declares nothing to upstreams by default, even with a policy; `upload` / `download` are separate opt-ins.
- The extension needs protocol 2026-07-28, and an upstream speaks 2025 by default: set `versions: ["2026-07-28"]` on it
  (`{ command }`, `{ url }` and `{ transport }` all take it). If the policy names hosts or turns on `upload` or `download`, the gate
  warns on stderr about each upstream whose protocol has no file targets.
- `path` and `credentials: "include"` targets need an `{ url }` upstream: only there does the gate know the address and the credential.

## Uploads through a gateway

With `experimental.files: { upload: true, allowUploadHosts: [...] }`, mcp-gate passes an upstream's upload request on to the
consumer, following the draft's "Gateways" section. The consumer uploads straight to the targets and repeats the call; the bytes never
pass the gate. In your own code: `createGateway` / `createGatewayHandler` with `uploads: true` on a client with `experimental.files.upload`.

- **Who gets it.** A consumer that speaks 2026-07-28 and declares `upload`. For anyone else the gate tells the upstream that nobody
  uploads; an upload request that comes anyway is refused. The gate advertises `upload` only if an upstream does.
- **stdio.** With `upload: true` the `mcp-gate` command speaks 2025 and 2026-07-28. In your own code use `gate.serveStdio()`;
  `gate.server` on a stdio transport speaks 2025 only.
- **Targets.** Each is checked like one the gate's own client would use, then judged and audited as its own `files/upload` operation.
  One bad target refuses the whole request. `path` targets and targets with `credentials: "include"` are refused: only the gate could use
  them, and it does not carry the bytes.
- **What the consumer sees.** The members the draft defines for a target, and a token in place of the upstream's `requestState`.
- **The repeated call.** The token works once, for the same caller (`principal` and tenant), tool and arguments, on the same upstream
  connection, for `uploadTimeoutMs` (default one hour). Anything else gets `-32602`. Without `inboundAuth` the caller is who it says it is.
  Policy, approval and limits apply to the repeated call as well, so a tool that needs approval is asked about twice.
- **Afterwards.** A second upload request in the same call, or a repeated call that got no answer, comes back as a result with
  `isError: true`. The gate never sends the call again.
- **`redact`.** If a rule would change a target, the request is refused, since a changed target cannot work.
- **Limits.** Open rounds are kept in memory: the repeated call must reach the same gate process, and a restart drops them. At most 1000
  are open at once, 100 per caller. A caller over its share loses its oldest round; when all 1000 are taken, the caller who holds the
  most loses its oldest. On a gate that several callers share, use `inboundAuth`, or a caller can count as many.
- **Questions too.** With `interactions: "forward"`, question rounds of a call that may upload get such a token and count as well, so their
  repeats must also reach the same gate process.
- **Not passed on:** the older `upload_required` shape, an upload request in the result of a finished task, and file arguments that are not
  top-level properties. Code mode cannot upload.

## Other pieces

- `mcp-lint` rule `x-mcp-file` (warn): every `x-mcp-file` declares `accept` and `maxSize`.
- `apps/shared` schema form (DOM builder and React `SchemaForm`): an `x-mcp-file` param is a file input honouring `accept` and `maxSize`.
- `mcp-record` never stores file bytes: an inline `data` is replaced by its SHA-256 digest and `dataOmitted: true`, in the cassette and
  in the replay match key.
- Test fixtures: `MockMCPServer` with `files: { sink, maxInlineBytes }` issues upload requests in the current shape and `MockUploadSink` is a loopback HTTP
  sink/source (`@johnhenry/mcp-query/testing`).

## Not verified / not implemented

- Staging, finalizing and consuming a `requestState` once are rules for servers. mcp-query has no server side for this extension, so none of them
  is implemented or tested here; the mock server is a fixture, not a reference.
- `x-mcp-file` inside array items or `anyOf`/`oneOf` branches is not handled by the client (top-level properties only); the lint rule and
  the gate scan more widely or not at all as noted in code.
- Uploads are read fully into memory (no streaming); there is no automatic repeat of a failed `PUT`; range requests for downloads are not used.
- The draft's open questions (finalize handles, resource support, `omit` origin binding, a failure signal, the download shape, mandatory
  digests) are open upstream and may change the wire shapes. The download shape in particular has not been reviewed by the working group.
- Uploads were tested only against the mock: no public server is known to offer them.

## Checked against a real server

Downloads were checked on 2027-01-01 with mcp-query 0.12.0 and mcp-gate 0.13.0 against
[github-mcp-server](https://github.com/github/github-mcp-server/blob/main/docs/feature-flags.md) 2.4.2, run locally over stdio with its
`files_extension` flag, for a text file and a PNG in a public repository. All of it worked:

- The client got the files byte for byte; `size` and `digest` matched. Without `experimental.files` the server sends the content inline.
- Through the gate, in library mode and as a gateway, with the host on `allowDownloadHosts`. With the host missing there, the targets
  were left out and `fetchDownload` refused.

Each target had `name`, `mimeType`, `size`, `digest`, `credentials: "omit"` and a `url` on `raw.githubusercontent.com`, without `expiresAt`
or `headers`. Not covered: `path` targets, `credentials: "include"`, expiring URLs.
