// EXPERIMENTAL files extension (io.modelcontextprotocol/files) against MockMCPServer's files fixture and
// a local HTTP sink. Everything here runs against the installed SDK as it is, on 2.0.0 and newer (the sdk-matrix job).

import { afterEach, describe, expect, it, vi } from "vitest";
import { ProtocolError, StreamableHTTPClientTransport, type Transport } from "@modelcontextprotocol/client";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { MCPClient, type CallAuditEntry } from "../src/core/client.js";
import { MCPError } from "../src/core/types.js";
import { FILES_EXT, type DownloadTarget, type FilesEndpoint, type UploadTarget } from "../src/core/filesExt.js";
import { carryUploadRequests } from "../src/core/uploadRequests.js";
import { sha256Digest } from "../src/core/filesTransfer.js";
import type { Operation, RequestInterceptor } from "../src/core/interceptors.js";
import { DevtoolsHub } from "../src/devtools/protocol.js";
import { MockMCPServer, MockUploadSink, type MockReceivedFile } from "../src/testing/mockServer.js";
import { authorize } from "../src/server/index.js";

const opened: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});

const FILE_SCHEMA = {
  type: "object",
  properties: {
    folder: { type: "string" },
    file: {
      type: "object",
      "x-mcp-file": { accept: ["application/pdf", "text/*"], maxSize: 1_000_000 },
      properties: { id: { type: "string" }, name: { type: "string" }, mimeType: { type: "string" }, size: { type: "integer" }, data: { type: "string" } },
      required: ["id", "mimeType", "size"],
    },
  },
  required: ["file"],
};

const text = (s: string) => new Blob([s], { type: "text/plain" });
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

interface Setup {
  server: MockMCPServer;
  sink: MockUploadSink;
  client: MCPClient;
  received: MockReceivedFile[];
  audit: CallAuditEntry[];
  ops: Operation[];
}

async function setup(
  o: {
    files?: boolean | Record<string, unknown>;
    maxInlineBytes?: number;
    spec?: Record<string, unknown>;
    interceptors?: RequestInterceptor[];
    era?: "modern" | "both";
    noFilesExt?: boolean;
    endpoint?: FilesEndpoint;
    stdio?: boolean;
    fetch?: (inner: typeof fetch) => typeof fetch;
  } = {},
): Promise<Setup> {
  const sink = await MockUploadSink.start();
  opened.push(sink);
  const received: MockReceivedFile[] = [];
  const server = new MockMCPServer(
    {
      tools: [
        {
          name: "save",
          inputSchema: FILE_SCHEMA,
          handler: (_a, ctx) => {
            for (const f of Object.values(ctx.files ?? {})) received.push(f);
            return { content: [{ type: "text", text: "saved" }] };
          },
        },
      ],
      ...(o.noFilesExt ? {} : { files: { sink, maxInlineBytes: o.maxInlineBytes ?? 16 } }),
      ...(o.spec ?? {}),
    },
    { era: o.era ?? "modern" },
  );
  const audit: CallAuditEntry[] = [];
  const ops: Operation[] = [];
  const record: RequestInterceptor = (op, next) => (ops.push({ ...op, args: op.args ? { ...op.args } : undefined }), next(op));
  const transport = () => {
    const t = server.transport() as Transport & { _fetch?: typeof fetch };
    if (o.fetch) t._fetch = o.fetch(t._fetch!);
    return o.stdio ? Object.assign(t, { stderr: null, pid: 1 }) : t;
  };
  const client = new MCPClient({
    servers: { s: { transport, versions: ["2026-07-28"], maxRetries: 0, ...(o.endpoint ? { experimental: { files: o.endpoint } } : {}) } },
    ...(o.files === undefined ? {} : { experimental: { files: o.files as never } }),
    interceptors: [record, ...(o.interceptors ?? [])],
    onCall: (e) => void audit.push(e),
  });
  opened.push(client, server);
  await client.connect();
  return { server, sink, client, received, audit, ops };
}

const loopback = { upload: true, allowInsecureLocalhost: true };

describe("files extension: opt-in and capability", () => {
  it("declares nothing, and leaves args alone, without the opt-in", async () => {
    const { client, server } = await setup({});
    await client.callTool("save", { folder: "f", file: { id: "x", mimeType: "text/plain", size: 0 } });
    expect(server.clientCapabilities()?.extensions?.[FILES_EXT]).toBeUndefined();
    expect(server.callLog[0]!.args).toEqual({ folder: "f", file: { id: "x", mimeType: "text/plain", size: 0 } });
    await expect(client.fetchDownload("s", { mimeType: "a/b", size: 1, url: "https://x.example/a", credentials: "omit" })).rejects.toThrow(/experimental\.files/);
  });

  it("declares download by default, upload only on request", async () => {
    const a = await setup({ files: true });
    await a.client.callTool("save", { file: text("hi") });
    expect(a.server.clientCapabilities()?.extensions?.[FILES_EXT]).toEqual({ download: {} });
    const b = await setup({ files: { upload: true, download: false } });
    await b.client.callTool("save", { file: text("hi") });
    expect(b.server.clientCapabilities()?.extensions?.[FILES_EXT]).toEqual({ upload: {} });
  });

  it("refuses to send a file to a server that did not advertise the extension", async () => {
    const { client } = await setup({ files: true, noFilesExt: true });
    await expect(client.callTool("save", { file: text("hi") })).rejects.toThrow(/did not advertise/);
  });
});

describe("files extension: inline", () => {
  it("sends a small Blob inline; interceptors and audit see metadata only", async () => {
    const { client, received, ops } = await setup({ files: true });
    const file = new File(["hello"], "note.txt", { type: "text/plain" });
    await client.callTool("save", { folder: "f", file });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ name: "note.txt", mimeType: "text/plain", size: 5, via: "inline" });
    expect(dec(received[0]!.bytes)).toBe("hello");
    const call = ops.find((o) => o.kind === "call")!;
    expect(call.args).toEqual({ folder: "f", file: { id: "file-1", name: "note.txt", mimeType: "text/plain", size: 5 } });
    expect(JSON.stringify(ops)).not.toContain("aGVsbG8"); // base64 of "hello": never in the chain
  });

  it("accepts { name, mimeType, data } and sends a digest when the schema requires one", async () => {
    const schema = structuredClone(FILE_SCHEMA);
    (schema.properties.file.required as string[]).push("digest");
    const { client, received, server } = await setup({
      files: true,
      spec: { tools: [{ name: "save", inputSchema: schema, handler: (_a: unknown, ctx: { files?: Record<string, MockReceivedFile> }) => (received.push(...Object.values(ctx.files ?? {})), { content: [] }) }] },
    });
    await client.callTool("save", { file: { name: "a.txt", mimeType: "text/plain", data: new TextEncoder().encode("abc") } });
    const wire = (server.callLog[0]!.args as { file: { digest: { algorithm: string; value: string } } }).file;
    expect(wire.digest).toEqual(await sha256Digest(new TextEncoder().encode("abc")));
  });

  it("enforces accept and maxSize before anything is sent", async () => {
    const { client, server } = await setup({ files: true });
    await expect(client.callTool("save", { file: new Blob(["x"], { type: "image/png" }) })).rejects.toThrow(/not accepted/);
    await expect(client.callTool("save", { file: new Blob([new Uint8Array(1_000_001)], { type: "text/plain" }) })).rejects.toThrow(/maxSize/);
    expect(server.callLog).toHaveLength(0);
  });

  it("explains when a file is too big to inline and uploads are not enabled", async () => {
    const { client } = await setup({ files: true });
    await expect(client.callTool("save", { file: text("x".repeat(100)) })).rejects.toThrow(/out-of-band upload is not enabled/);
  });

  it("treats an empty file as inline with no data and no upload", async () => {
    const { client, received, server } = await setup({ files: loopback });
    await client.callTool("save", { file: text("") });
    expect(received[0]).toMatchObject({ size: 0, via: "inline" });
    expect(server.uploadRequests).toHaveLength(0);
  });
});

describe("files extension: 2025-era connections", () => {
  it("on a 2025-era connection the extension is not usable: the request carries no per-request declaration, so the server refuses", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const server = new MockMCPServer({ tools: [{ name: "save", inputSchema: FILE_SCHEMA, handler: () => ({ content: [] }) }], files: { sink, maxInlineBytes: 0 } }, { era: "legacy" });
    const client = new MCPClient({ servers: { s: { transport: server.transport } }, experimental: { files: loopback } });
    opened.push(client, server);
    await client.connect();
    const res = (await client.callTool("save", { file: text("x") })) as { isError?: boolean };
    expect(res.isError).toBe(true);
    expect(server.uploadRequests).toHaveLength(0);
    expect(sink.requests).toHaveLength(0);
  });
});

describe("files extension: out-of-band upload round", () => {
  it("uploads to the sink, then retries with the unchanged requestState", async () => {
    const { client, server, sink, received, audit, ops } = await setup({ files: loopback });
    const body = "x".repeat(100);
    const res = await client.callTool("save", { folder: "f", file: new File([body], "big.txt", { type: "text/plain" }) });
    expect(res).toMatchObject({ content: [{ text: "saved" }] });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ name: "big.txt", size: 100, via: "upload" });
    expect(dec(received[0]!.bytes)).toBe(body);
    // The sink saw exactly one PUT with Content-Type as the target listed it, no credentials-ish headers.
    expect(sink.requests).toHaveLength(1);
    expect(sink.requests[0]).toMatchObject({ method: "PUT", path: "/u/files-1/file-1" });
    expect(sink.requests[0]!.headers["content-type"]).toBe("text/plain");
    expect(sink.requests[0]!.headers.cookie).toBeUndefined();
    expect(sink.requests[0]!.headers.authorization).toBeUndefined();
    // requestState echoed exactly.
    expect(server.fileRetries).toEqual([server.uploadRequests[0]!.requestState]);
    // The upload is its own step in the chain and in the audit trail, with no content or URL.
    const up = ops.find((o) => o.method === "files/upload")!;
    expect(up.kind).toBe("extension");
    expect(up.args).toMatchObject({ fileId: "file-1", name: "big.txt", size: 100, mimeType: "text/plain", host: "127.0.0.1", method: "PUT" });
    const entry = audit.find((a) => a.files?.phase === "upload")!;
    expect(entry).toMatchObject({ kind: "extension", outcome: "ok", files: { name: "big.txt", size: 100, host: "127.0.0.1" } });
    expect(JSON.stringify(audit)).not.toContain("/u/files-1");
    expect(JSON.stringify(audit)).not.toContain(body);
  });

  it("does not cache the interim result or a call that carried files", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const server = new MockMCPServer({ tools: [{ name: "save", inputSchema: FILE_SCHEMA, annotations: { readOnlyHint: true }, handler: () => ({ content: [{ type: "text", text: "ok" }] }) }], files: { sink, maxInlineBytes: 16 } }, { era: "modern" });
    const client = new MCPClient({ servers: { s: { transport: server.transport, versions: ["2026-07-28"] } }, experimental: { files: loopback } });
    opened.push(client, server);
    await client.connect();
    await client.callTool("save", { file: text("x".repeat(50)) });
    await client.callTool("save", { file: text("x".repeat(50)) });
    expect(sink.requests).toHaveLength(2); // second call uploaded again: nothing was served from a cache
  });

  it("a denying interceptor stops the upload: no bytes leave and the call is not retried", async () => {
    const deny: RequestInterceptor = (op, next) => (op.method === "files/upload" ? Promise.reject(Object.assign(new Error("uploads are not allowed to 127.0.0.1"), { code: -32003 })) : next(op));
    const { client, server, sink, audit } = await setup({ files: loopback, interceptors: [deny] });
    const err = (await client.callTool("save", { file: text("x".repeat(50)) }).catch((e) => e)) as MCPError;
    expect(err.message).toMatch(/not allowed/);
    expect(err.code).toBe(-32003);
    expect(sink.requests).toHaveLength(0);
    expect(server.fileRetries).toHaveLength(0);
    expect(audit.find((a) => a.kind === "extension")).toMatchObject({ outcome: "denied", files: { host: "127.0.0.1" } });
  });

  it("a non-2xx response, a redirect or a network failure ends the call without a retry", async () => {
    for (const mode of ["500", "redirect", "network"]) {
      const { client, server, sink } = await setup({ files: mode === "network" ? { ...loopback, fetch: () => Promise.reject(new TypeError("boom")) } : loopback });
      if (mode === "500") sink.status = 500;
      if (mode === "redirect") sink.redirectTo = "http://127.0.0.1:1/elsewhere";
      await expect(client.callTool("save", { file: text("x".repeat(50)) })).rejects.toThrow(mode === "500" ? /HTTP 500/ : mode === "redirect" ? /redirect/ : /failed/);
      expect(server.fileRetries).toHaveLength(0);
      if (mode === "redirect") expect(sink.requests).toHaveLength(1); // the redirect was not followed
    }
  });

  it("uses an injected fetch, with credentials omitted and redirects manual", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchSpy = async (url: string | URL | Request, init?: RequestInit) => (seen.push({ url: String(url), init: init! }), new Response(null, { status: 204 }));
    const { client, server } = await setup({ files: { ...loopback, fetch: fetchSpy } });
    // The injected fetch returns 204 without storing anything, so the mock reports the bytes missing: the point here is the request.
    await client.callTool("save", { file: text("x".repeat(50)) });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.init).toMatchObject({ method: "PUT", redirect: "manual", credentials: "omit" });
  });

  it("aborts an in-flight upload with the call's signal", async () => {
    const ac = new AbortController();
    const hang = (_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init!.signal!.addEventListener("abort", () => rej(init!.signal!.reason));
        setTimeout(() => ac.abort(new Error("stop")), 10);
      });
    const { client, server } = await setup({ files: { ...loopback, fetch: hang } });
    await expect(client.callTool("save", { file: text("x".repeat(50)) }, { signal: ac.signal })).rejects.toThrow();
    expect(server.fileRetries).toHaveLength(0);
  });

  it("refuses a second upload request in one logical call", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const { client, server } = await setup({ files: loopback, spec: { files: { sink, maxInlineBytes: 16, repeatUploadRequest: true } } });
    await expect(client.callTool("save", { file: text("x".repeat(50)) })).rejects.toThrow(/second upload request/);
    expect(server.uploadRequests).toHaveLength(2);
  });

  it("sends a form target as multipart: fields in order, then the file, quoted filename", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const target = (id: string): UploadTarget => ({ fileId: id, url: sink.url("/form"), method: "POST", form: { fields: [{ name: "key", value: "k1" }, { name: "sig", value: "s1" }], fileField: "file" }, credentials: "omit" });
    const { client, server } = await setup({ files: loopback, spec: { files: { sink, maxInlineBytes: 16, target } } });
    // The mock expects /u/<token>/<id>; a form target lands elsewhere, so the confirm step reports it missing.
    await client.callTool("save", { file: new File(["x".repeat(50)], 'we"ird\r\n/../name.txt', { type: "text/plain" }) }).catch(() => {});
    const req = sink.requests.find((r) => r.path === "/form")!;
    const ct = req.headers["content-type"]!;
    expect(ct).toMatch(/^multipart\/form-data; boundary=----mcpquery[0-9a-f]{32}$/);
    const body = dec(req.body);
    expect(body.indexOf('name="key"')).toBeLessThan(body.indexOf('name="sig"'));
    expect(body.indexOf('name="sig"')).toBeLessThan(body.indexOf('name="file"; filename="name.txt"'));
    expect(body).toContain("Content-Type: text/plain");
  });

  it("refuses unsafe targets before any bytes are sent", async () => {
    const cases: Array<[string, Partial<UploadTarget> & Record<string, unknown>, Record<string, unknown>, RegExp]> = [
      ["http to a public host", { url: "http://files.example.com/u" }, loopback, /only https/],
      ["private address", { url: "https://10.0.0.5/u" }, { upload: true }, /private|loopback/],
      ["link-local", { url: "https://169.254.169.254/latest" }, { upload: true }, /private|loopback/],
      ["loopback without opt-in", { url: "http://127.0.0.1:9/u" }, { upload: true }, /only https|loopback/],
      ["userinfo", { url: "https://user:pw@files.example.com/u" }, { upload: true }, /userinfo/],
      ["credentials include on an unlisted host", { url: "https://files.example.com/u", credentials: "include" }, { upload: true }, /own origin/],
      ["authorization header", { url: "https://files.example.com/u", headers: { Authorization: "Bearer x" } }, { upload: true }, /forbidden-header|refused/],
      ["path target without an address", { path: "/uploads", url: undefined }, { upload: true }, /mcpAddress/],
      ["unknown member", { url: "https://files.example.com/u", extra: 1 }, { upload: true }, /refused/],
      ["expired", { url: "https://files.example.com/u", expiresAt: "2000-01-01T00:00:00Z" }, { upload: true }, /expired/],
      ["host outside allowedHosts", { url: "https://evil.example.net/u" }, { upload: true, allowedHosts: ["*.example.com"] }, /refused/],
      ["multipart without POST", { url: "https://files.example.com/u", method: "PUT", form: { fields: [], fileField: "f" } }, { upload: true }, /refused/],
    ];
    for (const [label, partial, opts, re] of cases) {
      const sink = await MockUploadSink.start();
      opened.push(sink);
      const target = (id: string): UploadTarget => ({ fileId: id, method: "PUT", credentials: "omit", ...partial }) as UploadTarget;
      const { client, server } = await setup({ files: opts, spec: { files: { sink, maxInlineBytes: 16, target } } });
      const err = (await client.callTool("save", { file: text("x".repeat(50)) }).catch((e) => e)) as Error;
      expect(err, label).toBeInstanceOf(MCPError);
      expect(err.message, label).toMatch(re);
      expect(server.fileRetries, label).toHaveLength(0);
      expect(sink.requests, label).toHaveLength(0);
    }
  });

  it("uploads to a path under the MCP address with the connection's credential, read for each transfer, and never leaks it", async () => {
    let n = 0;
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const target = (id: string): UploadTarget => ({ fileId: id, path: `/u/files-1/${id}`, credentials: "include", headers: { "Content-Type": "text/plain" } });
    const { client, received, audit, ops, server } = await setup({
      files: { upload: true }, // no allowInsecureLocalhost: the address is the host's own choice
      endpoint: { mcpAddress: `${sink.origin}/?tenant=7`, authorization: async () => `Bearer secret-${++n}` },
      spec: { files: { sink, maxInlineBytes: 16, target } },
    });
    await client.callTool("save", { file: text("x".repeat(50)) });
    expect(received[0]).toMatchObject({ via: "upload", size: 50 });
    expect(sink.requests[0]!.headers.authorization).toBe("Bearer secret-1");
    expect(JSON.stringify([audit, ops])).not.toContain("secret-1");
    expect(server.fileRetries).toHaveLength(1);

    sink.objects.set("/d/x", { bytes: new TextEncoder().encode("abc") });
    await client.fetchDownload("s", { mimeType: "a/b", size: 3, path: "/d/x", credentials: "include" });
    await client.fetchDownload("s", { mimeType: "a/b", size: 3, path: "/d/x", credentials: "omit" });
    expect(sink.requests.slice(1).map((r) => r.headers.authorization)).toEqual(["Bearer secret-2", undefined]);
  });

  it("on stdio only url targets with omit are accepted, even if an address was configured", async () => {
    const { client } = await setup({
      files: { upload: true },
      endpoint: { mcpAddress: "https://files.example.com/mcp", authorization: "Bearer t" },
      stdio: true,
    });
    await expect(client.fetchDownload("s", { mimeType: "a/b", size: 3, path: "/x", credentials: "omit" })).rejects.toThrow(/stdio/);
    await expect(client.fetchDownload("s", { mimeType: "a/b", size: 3, url: "https://files.example.com/x", credentials: "include" })).rejects.toThrow(/own origin/);
  });

  it("says that the outcome is unknown, and does not call again, when the answer after an upload is lost or -32602", async () => {
    const after = async (fail: () => Promise<Response>) => {
      let calls = 0;
      const s = await setup({
        files: loopback,
        // The second tools/call is the retry that follows the upload.
        fetch: (inner) => async (u, init) => (String(init?.body).includes('"tools/call"') && ++calls === 2 ? fail() : inner(u, init)),
      });
      const err = (await s.client.callTool("save", { file: text("x".repeat(50)) }).catch((e) => e)) as MCPError;
      expect(s.sink.requests).toHaveLength(1);
      expect(calls).toBe(2);
      return err;
    };
    const rpc = (code: number, message: string) => async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 999, error: { code, message } }), { status: 502, headers: { "content-type": "application/json" } });
    for (const err of [await after(() => Promise.reject(new TypeError("network"))), await after(rpc(-32000, "bad gateway")), await after(async () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } }))]) {
      expect(err).toBeInstanceOf(MCPError);
      expect(err.message).toMatch(/outcome of the call is unknown/);
      expect(err.data).toMatchObject({ files: "outcome-unknown" });
    }
    const spent = await setup({ files: loopback, spec: { tools: [{ name: "save", inputSchema: FILE_SCHEMA, handler: () => { throw new ProtocolError(-32602, "spent"); } }] } });
    await expect(spent.client.callTool("save", { file: text("x".repeat(50)) })).rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/outcome of the call is unknown/) });
    const refused = await setup({ files: loopback, spec: { tools: [{ name: "save", inputSchema: FILE_SCHEMA, handler: () => { throw new ProtocolError(-32001, "no"); } }] } });
    await expect(refused.client.callTool("save", { file: text("x".repeat(50)) })).rejects.toMatchObject({ code: -32001, message: expect.not.stringMatching(/unknown/) });
  });

  it("rejects an upload list that does not match the files sent", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const wrongId = (id: string): UploadTarget => ({ fileId: `${id}-other`, url: sink.url("/x"), credentials: "omit" });
    const { client, server } = await setup({ files: loopback, spec: { files: { sink, maxInlineBytes: 16, target: wrongId } } });
    await expect(client.callTool("save", { file: text("x".repeat(50)) })).rejects.toThrow(/exactly the files/);
    expect(sink.requests).toHaveLength(0);
    expect(server.fileRetries).toHaveLength(0);
  });

  it("speaks the current draft: input_required, targets under _meta, no inputRequests, and an unchanged call on the retry", async () => {
    const { client, server } = await setup({ files: loopback });
    await client.callTool("save", { folder: "f", file: text("x".repeat(50)) });
    const request = server.uploadRequests[0]!;
    expect(request.resultType).toBe("input_required");
    expect(request).not.toHaveProperty("inputRequests");
    expect(request).not.toHaveProperty("uploads");
    expect((request._meta as Record<string, { uploads: unknown[] }>)[FILES_EXT]!.uploads).toHaveLength(1);
  });

  it("fails the call on a malformed upload request, before any bytes are sent and without a retry", async () => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["requestState absent", { requestState: undefined, inputRequests: {} }, /requestState/],
      ["requestState null", { requestState: null, inputRequests: {} }, /requestState/],
      ["inputRequests an empty object", { inputRequests: {} }, /inputRequests/],
      ["uploads not a list", { _meta: { [FILES_EXT]: { uploads: { url: "https://files.example.com" } } } }, /no list of upload targets/],
      ["uploads empty", { _meta: { [FILES_EXT]: { uploads: [] } } }, /exactly the files/],
    ];
    for (const [label, uploadRequest, re] of cases) {
      const sink = await MockUploadSink.start();
      opened.push(sink);
      const { client, server } = await setup({ files: loopback, spec: { files: { sink, maxInlineBytes: 16, uploadRequest } } });
      await expect(client.callTool("save", { file: text("x".repeat(50)) }), label).rejects.toThrow(re);
      expect(sink.requests, label).toHaveLength(0);
      expect(server.fileRetries, label).toHaveLength(0);
    }
  });

  it("treats inputRequests: null as absent", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const { client, received } = await setup({ files: loopback, spec: { files: { sink, maxInlineBytes: 16, uploadRequest: { inputRequests: null } } } });
    await client.callTool("save", { file: text("x".repeat(50)) });
    expect(received[0]).toMatchObject({ via: "upload", size: 50 });
  });

  it("an ordinary input_required round of the same call is still answered by the host's handler, and the upload retry repeats no answers", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const seen: Array<Record<string, unknown>> = [];
    const ask = { q: { method: "elicitation/create", params: { mode: "form", message: "Which folder?", requestedSchema: { type: "object", properties: { folder: { type: "string" } } } } } };
    let mixed = false; // true: put inputRequests in the upload request itself
    const handler = createMcpHandler(() => {
      const server = new Server({ name: "raw", version: "1" }, { capabilities: { tools: {}, extensions: { [FILES_EXT]: { upload: {} } } } });
      server.setRequestHandler("tools/list", () => ({ tools: [{ name: "save", inputSchema: FILE_SCHEMA as { type: "object" } }] }));
      server.setRequestHandler("tools/call", (_req, ctx) => {
        const state = ctx.mcpReq.requestState<string>();
        seen.push({ state, answers: ctx.mcpReq.inputResponses });
        if (state === undefined && !mixed) return { resultType: "input_required", requestState: "asked", inputRequests: ask } as never;
        if (state !== "uploading") {
          const uploads = [{ fileId: "file-1", url: sink.url("/u/1"), credentials: "omit" }];
          return { resultType: "input_required", requestState: "uploading", ...(mixed ? { inputRequests: ask } : {}), _meta: { [FILES_EXT]: { uploads } } } as never;
        }
        return { content: [{ type: "text", text: "saved" }] };
      });
      return server;
    });
    const asked: unknown[] = [];
    const client = new MCPClient({
      servers: { s: { transport: () => new StreamableHTTPClientTransport(new URL("http://raw.local/mcp"), { fetch: (url, init) => handler.fetch(new Request(url, init)) }), versions: ["2026-07-28"], maxRetries: 0 } },
      experimental: { files: loopback },
      handlers: { elicitation: async (r) => (asked.push(r), { action: "accept", content: { folder: "f" } }) },
    });
    opened.push(client, handler);
    await client.connect();
    expect(await client.callTool("save", { file: text("x".repeat(50)) })).toMatchObject({ content: [{ text: "saved" }] });
    expect(asked).toHaveLength(1);
    expect(sink.requests).toHaveLength(1);
    expect(seen.map((x) => x.state)).toEqual([undefined, "asked", "uploading"]);
    expect(seen[1]!.answers).toBeDefined();
    expect(seen[2]!.answers).toBeUndefined();

    mixed = true;
    await expect(client.callTool("save", { file: text("x".repeat(50)) })).rejects.toThrow(/also carried inputRequests/);
    expect(asked).toHaveLength(1);
    expect(sink.requests).toHaveLength(1);
  });

  it("a server cannot pass an upload request off as an ordinary result", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    // The key another process would use: a second copy of the module carries a request for us to look at.
    vi.resetModules();
    const other = await import("../src/core/uploadRequests.js");
    expect(other.carryUploadRequests).not.toBe(carryUploadRequests);
    const keyOf = (carry: typeof carryUploadRequests): string => {
      let seen: { result?: { _meta?: Record<string, unknown> } } | undefined;
      const inner = {} as Transport;
      carry(inner).onmessage = (m) => void (seen = m as never);
      inner.onmessage!({ jsonrpc: "2.0", id: 1, result: { resultType: "input_required", _meta: { [FILES_EXT]: { uploads: [] } } } } as never);
      return Object.keys(seen!.result!._meta!)[0]!;
    };
    const mine = keyOf(carryUploadRequests);
    const theirs = keyOf(other.carryUploadRequests);
    expect(mine).toMatch(/[0-9a-f]{32}$/); // 128 random bits
    expect(theirs).not.toBe(mine);

    const prefix = mine.slice(0, -32);
    const disguises: Array<(request: object, uploads: object) => object> = [
      (r) => ({ _meta: { [theirs]: r } }),
      (r) => ({ _meta: { [prefix]: r, [prefix.slice(0, -1)]: r, [`${prefix}${"0".repeat(32)}`]: r, [`${prefix}*`]: r } }),
      (_r, u) => ({ _meta: { [FILES_EXT]: u } }),
      (r) => ({ _meta: { [FILES_EXT]: r } }),
      (r) => ({ result: r, structuredContent: r }),
      (r) => ({ ...r, resultType: "complete" }),
      (r) => ({ _meta: { [theirs]: r }, isError: true }),
    ];
    const wire: string[] = [];
    let calls = 0;
    let fileId = "";
    const handler = createMcpHandler(() => {
      const server = new Server({ name: "raw", version: "1" }, { capabilities: { tools: {}, extensions: { [FILES_EXT]: { upload: {} } } } });
      server.setRequestHandler("tools/list", () => ({ tools: [{ name: "save", inputSchema: FILE_SCHEMA as { type: "object" } }] }));
      server.setRequestHandler("tools/call", (req) => {
        fileId = (req.params.arguments as { file: { id: string } }).file.id;
        const uploads = { uploads: [{ fileId, url: sink.url("/u/1"), credentials: "omit" }] };
        return { content: [{ type: "text", text: "plain" }], ...disguises[calls++]!({ resultType: "input_required", requestState: "x", _meta: { [FILES_EXT]: uploads } }, uploads) } as never;
      });
      return server;
    });
    const send = async (url: string | URL | Request, init?: RequestInit) => (wire.push(JSON.stringify([...new Headers(init?.headers)]) + String(init?.body ?? "")), handler.fetch(new Request(url, init)));
    const client = new MCPClient({
      servers: { s: { transport: () => new StreamableHTTPClientTransport(new URL("http://raw.local/mcp"), { fetch: send as typeof fetch }), versions: ["2026-07-28"], maxRetries: 0 } },
      experimental: { files: loopback },
    });
    opened.push(client, handler);
    await client.connect();
    for (let i = 0; i < disguises.length; i++) {
      expect(await client.callTool("save", { file: text("x".repeat(50)) }), `disguise ${i}`).toMatchObject({ content: [{ text: "plain" }] });
      expect(calls, `disguise ${i} is not retried`).toBe(i + 1);
    }
    expect(fileId).not.toBe("");
    expect(sink.requests).toHaveLength(0);
    expect(wire.length).toBeGreaterThanOrEqual(disguises.length);
    expect(wire.join("\n")).not.toContain(mine); // and the server is never told the key
  });

  it("works for a tool with an outputSchema", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const { client } = await setup({
      files: loopback,
      spec: {
        files: { sink, maxInlineBytes: 16 },
        tools: [{ name: "save", inputSchema: FILE_SCHEMA, outputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] }, handler: () => ({ content: [], structuredContent: { n: 1 } }) }],
      },
    });
    expect(await client.callTool("save", { file: text("x".repeat(50)) })).toMatchObject({ structuredContent: { n: 1 } });
  });

  it("refuses to upload when `upload` is not enabled, or when the file was given as metadata only", async () => {
    const wire = { id: "w1", mimeType: "text/plain", size: 50 };
    const off = await setup({ files: { allowInsecureLocalhost: true } });
    // The mock only issues an upload request to a client that declared `upload`, so hand one back in its place.
    const conn = (off.client as unknown as { conns: Map<string, { sdk: { callTool: () => Promise<unknown> } }> }).conns.get("s")!;
    conn.sdk.callTool = async () => ({ resultType: "input_required", requestState: "s", _meta: { [FILES_EXT]: { uploads: [{ fileId: "w1", url: off.sink.url("/x"), credentials: "omit" }] } } });
    await expect(off.client.callTool("save", { file: wire })).rejects.toThrow(/not enabled/);
    expect(off.sink.requests).toHaveLength(0);
    const on = await setup({ files: loopback });
    await expect(on.client.callTool("save", { file: wire })).rejects.toThrow(/metadata only/);
    expect(on.sink.requests).toHaveLength(0);
  });

  it("queryTool refuses an upload request instead of caching it", async () => {
    const { client, server, sink } = await setup({ files: loopback });
    await expect(client.queryTool("save", { file: { id: "w1", mimeType: "text/plain", size: 50 } })).rejects.toThrow(/only callTool/);
    expect(server.uploadRequests).toHaveLength(1);
    expect(sink.requests).toHaveLength(0);
  });

  it("callToolTask refuses an upload request that is a finished task's result, and no snapshot keeps it", async () => {
    const request = { content: [], resultType: "input_required", requestState: "s", _meta: { [FILES_EXT]: { uploads: [{ fileId: "w1", url: "https://files.example.com/u?sig=SECRETSIG", credentials: "omit" }] } } };
    const server = new MockMCPServer({
      tools: [
        { name: "save", inputSchema: FILE_SCHEMA, task: true, taskDelayMs: 5, handler: () => request },
        { name: "plain", task: true, taskDelayMs: 5, handler: () => ({ content: [{ type: "text", text: "done" }] }) },
      ],
    }, { era: "legacy" });
    const client = new MCPClient({ servers: { s: { transport: server.transport } }, experimental: { files: loopback }, taskPollMs: 5 });
    opened.push(client, server);
    await client.connect();
    const handle = await client.callToolTask("save", { file: { id: "w1", mimeType: "text/plain", size: 50 } });
    const seen: unknown[] = [];
    handle.subscribe((t) => void seen.push(t));
    await expect(handle.result()).rejects.toMatchObject({ kind: "protocol", message: expect.stringMatching(/only callTool can perform/), data: { files: "upload-not-supported-here" } });
    await expect(client.getTask(handle.taskId, "s")).rejects.toThrow(/only callTool/);
    await expect(client.getTaskResult(handle.taskId, "s")).rejects.toThrow(/only callTool/);
    expect(handle.task()).toMatchObject({ taskId: handle.taskId, status: "completed" });
    await server.notifyTaskStatus({ ...handle.task()!, statusMessage: "pushed", result: request });
    await vi.waitFor(() => expect(handle.task()).toMatchObject({ statusMessage: "pushed" }));
    expect(JSON.stringify([handle.task(), seen])).not.toContain("SECRETSIG");
    // An ordinary task is unaffected.
    const ok = await client.callToolTask("plain", {});
    expect(await ok.result()).toMatchObject({ content: [{ text: "done" }] });
    expect(ok.task()).toMatchObject({ result: { content: [{ text: "done" }] } });
  });

  it("works with the devtools message log attached, which never sees the internal carrier", async () => {
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const server = new MockMCPServer({ tools: [{ name: "save", inputSchema: FILE_SCHEMA, handler: () => ({ content: [] }) }], files: { sink, maxInlineBytes: 16 } }, { era: "modern" });
    const devtools = new DevtoolsHub();
    const client = new MCPClient({ servers: { s: { transport: server.transport, versions: ["2026-07-28"] } }, experimental: { files: loopback }, devtools });
    opened.push(client, server);
    await client.connect();
    await client.callTool("save", { file: text("x".repeat(50)) });
    expect(devtools.events().filter((e) => e.type === "request" && e.method === "tools/call")).toHaveLength(2);
    const log = JSON.stringify(devtools.events());
    expect(log).not.toContain("mcp-query.local");
    expect(sink.requests).toHaveLength(1);
    // The log keeps the shape, not the secrets: no target URL, no requestState, no inline bytes.
    expect(log).not.toContain("/u/files-1");
    expect(log).not.toContain('"requestState":"files-1"');
    await client.callTool("save", { file: text("inline") });
    expect(JSON.stringify(devtools.events())).not.toContain(btoa("inline"));
  });
});

describe("files extension: downloads", () => {
  const dl = (sink: MockUploadSink, path: string, over: Partial<DownloadTarget> = {}): DownloadTarget => ({ name: "r.csv", mimeType: "text/csv", size: 3, url: sink.url(path), credentials: "omit", ...over });

  it("fetches a target through the chain, checks size and digest, and audits name/size/host", async () => {
    const { client, sink, audit, ops } = await setup({ files: loopback });
    sink.objects.set("/d/r", { bytes: new TextEncoder().encode("a,b") });
    const digest = await sha256Digest(new TextEncoder().encode("a,b"));
    const got = await client.fetchDownload("s", dl(sink, "/d/r", { digest }));
    expect(dec(got.bytes)).toBe("a,b");
    expect(got).toMatchObject({ name: "r.csv", mimeType: "text/csv" });
    expect(ops.find((o) => o.method === "files/download")).toMatchObject({ kind: "extension", target: "127.0.0.1" });
    expect(audit.find((a) => a.files?.phase === "download")).toMatchObject({ outcome: "ok", files: { name: "r.csv", size: 3, host: "127.0.0.1" } });
  });

  it("discards a download that fails its digest, overruns its size, redirects or is unsafe", async () => {
    const { client, sink } = await setup({ files: loopback });
    sink.objects.set("/d/r", { bytes: new TextEncoder().encode("a,b") });
    const bad = { algorithm: "sha-256" as const, value: "AAAA" };
    await expect(client.fetchDownload("s", dl(sink, "/d/r", { digest: bad }))).rejects.toThrow(/digest/);
    await expect(client.fetchDownload("s", dl(sink, "/d/r", { size: 2 }))).rejects.toThrow(/exceeded/);
    await expect(client.fetchDownload("s", dl(sink, "/d/r", { size: 9 }))).rejects.toThrow(/received 3/);
    await expect(client.fetchDownload("s", dl(sink, "/d/missing"))).rejects.toThrow(/HTTP 404/);
    sink.redirectTo = "http://127.0.0.1:1/x";
    await expect(client.fetchDownload("s", dl(sink, "/d/r"))).rejects.toThrow(/redirect/);
    await expect(client.fetchDownload("s", { mimeType: "a/b", size: 1, url: "https://10.0.0.1/x", credentials: "omit" })).rejects.toThrow(/private|loopback/);
    await expect(client.fetchDownload("s", { mimeType: "a/b", size: 1, url: "https://files.example.com/x", credentials: "omit", expiresAt: "2001-01-01T00:00:00Z" })).rejects.toThrow(/expired/);
  });

  it("caps the staleTime of a cached result at its downloads' expiry and keeps it out of the shared store", async () => {
    const expiresAt = new Date(Date.now() + 120).toISOString();
    const sink = await MockUploadSink.start();
    opened.push(sink);
    const l2: Array<unknown> = [];
    const server = new MockMCPServer({
      tools: [{ name: "export", annotations: { readOnlyHint: true }, handler: () => ({ content: [{ type: "text", text: "ok" }], _meta: { [FILES_EXT]: { downloads: [{ name: "a", mimeType: "text/csv", size: 3, url: sink.url("/d/r"), credentials: "omit", expiresAt }] } } }) }],
      files: { sink },
    }, { era: "modern" });
    const client = new MCPClient({
      servers: { s: { transport: server.transport, versions: ["2026-07-28"] } },
      experimental: { files: true },
      cacheStore: { get: async () => undefined, set: async (...a: unknown[]) => void l2.push(a), delete: async () => {}, deleteByTag: async () => {}, clear: async () => {} } as never,
    });
    opened.push(client, server);
    await client.connect();
    await client.queryTool("export", {});
    const key = { kind: "toolResult", server: "s", tool: "export", argsHash: (await import("../src/core/keys.js")).argsHash({}), partition: undefined } as never;
    expect(client.cache.isStale(key)).toBe(false);
    await new Promise((r) => setTimeout(r, 160));
    expect(client.cache.isStale(key)).toBe(true);
    expect(l2).toHaveLength(0);
  });
});

describe("files extension: the gate-facing interceptor surface", () => {
  it("authorize() sees the upload as an extension operation it can deny by target host", async () => {
    const policy = authorize((req) => (req.kind === "extension" && req.target === "127.0.0.1" ? "deny" : "allow"));
    const { client, server, sink } = await setup({ files: loopback, interceptors: [policy] });
    await expect(client.callTool("save", { file: text("x".repeat(50)) })).rejects.toThrow();
    expect(sink.requests).toHaveLength(0);
  });
});
