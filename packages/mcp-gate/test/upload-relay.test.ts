// EXPERIMENTAL files extension: the gate passes an allowed upload request on to its consumer (#84, step 4), by the
// "Gateways" section of the draft. Real bytes: the consumer uploads to a loopback sink that stands for files.example.com.
// Over HTTP and stdio; runs on SDK 2.0.0 and newer.
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { MCPClient, type CallAuditEntry, type ConnectionConfig, type UploadTarget } from "@johnhenry/mcp-query";
import { MockMCPServer, MockUploadSink } from "@johnhenry/mcp-query/testing";
import { createGate, type GateConfig, type GateFilesPolicy } from "../src/index.js";

const FILES = "io.modelcontextprotocol/files";
const V = "2026-07-28";
const HOST = "files.example.com";
const META = (caps: object, extra: object = {}) => ({
  "io.modelcontextprotocol/protocolVersion": V,
  "io.modelcontextprotocol/clientInfo": { name: "raw", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": caps,
  ...extra,
});
const UPLOAD = { extensions: { [FILES]: { upload: {} } } };
const SCHEMA = {
  type: "object",
  properties: { note: { type: "string" }, file: { type: "object", "x-mcp-file": { maxSize: 1_000_000 }, properties: {}, required: ["id", "mimeType", "size"] } },
  required: ["file"],
};

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  vi.restoreAllMocks();
});

type Rig = Awaited<ReturnType<typeof rig>>;
interface Options {
  policy?: GateFilesPolicy | null;
  config?: Partial<GateConfig>;
  target?: (fileId: string) => unknown;
  mock?: Record<string, unknown>;
  handler?: (args: never, ctx: never) => unknown;
  consumer?: "http" | "stdio";
  files?: object | false;
  versions?: string[];
  elicit?: boolean;
}

const target = (fileId: string, more: object = {}) => ({ fileId, url: `https://${HOST}/u/files-1/${fileId}?sig=SECRETSIG`, headers: { "Content-Type": "text/plain", "x-amz-meta": "v" }, credentials: "omit", expiresAt: new Date(Date.now() + 60_000).toISOString(), ...more });

/** mock upstream <- gate <- consumer (an mcp-query client), all real but the network between them. */
async function rig(o: Options = {}) {
  const sink = await MockUploadSink.start();
  let received: unknown;
  const mock = new MockMCPServer(
    {
      tools: [{ name: "save", inputSchema: SCHEMA, handler: (o.handler ?? ((args: object, ctx: { files?: Record<string, { bytes: Uint8Array; via: string }> }) => {
        received = ctx.files?.file && { via: ctx.files.file.via, text: new TextDecoder().decode(ctx.files.file.bytes) };
        return { content: [{ type: "text", text: "saved" }] };
      })) as never }],
      files: { sink, target: (id: string) => (o.target ?? target)(id) as UploadTarget, ...o.mock },
    },
    { era: "modern" },
  );
  const audit: CallAuditEntry[] = [];
  const up = { transport: mock.transport, versions: [V], maxRetries: 0 } as ConnectionConfig;
  const gate = await createGate({
    upstreams: { up },
    audit: (e) => audit.push(e),
    ...(o.policy === null ? {} : { experimental: { files: o.policy ?? { upload: true, allowUploadHosts: [HOST] } } }),
    ...o.config,
  });
  const handler = gate.handler();
  const post = (body: unknown, init?: { authInfo?: unknown }) => handler.fetch(new Request("http://gate.local/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": V, "mcp-method": "tools/call", "mcp-name": "up.save" }, body: JSON.stringify(body) }), init as never);
  const serve = () => {
    if (o.consumer !== "stdio") return new StreamableHTTPClientTransport(new URL("http://gate.local/mcp"), { fetch: (url, init) => handler.fetch(new Request(url, init)) });
    const [near, far] = InMemoryTransport.createLinkedPair();
    gate.serveStdio({ transport: far });
    return near;
  };
  const uploaded: string[] = [];
  const consumer = new MCPClient({
    servers: { gw: { transport: serve, versions: o.versions ?? [V], maxRetries: 0 } },
    ...(o.files === false ? {} : {
      experimental: { files: { upload: true, fetch: ((url: string | URL, init: RequestInit) => {
        uploaded.push(String(url));
        return fetch(sink.url(new URL(url).pathname), init);
      }) as typeof fetch, ...o.files } },
    }),
    ...(o.elicit ? { handlers: { elicitation: async () => ({ action: "accept", content: { ok: true } }) } } : {}),
  } as never);
  closers.push(() => sink.close(), () => mock.close(), () => gate.close(), () => handler.close(), () => consumer.close());
  await consumer.connect();
  const save = (body = "hello", args: object = {}) => consumer.callTool("up.save", { file: new File([body], "r.txt", { type: "text/plain" }), ...args }, { server: "gw" }) as Promise<Record<string, unknown>>;
  /** One raw `tools/call`, as any client could send it. */
  const raw = async (params: object = {}, meta: object = META(UPLOAD), authInfo?: unknown) => {
    const res = await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "up.save", arguments: { file: { id: "f", mimeType: "text/plain", size: 5 } }, _meta: meta, ...params } }, authInfo ? { authInfo } : undefined);
    const text = await res.text();
    return JSON.parse(text.startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data: ")).at(-1)!.slice(6)) as { result?: { requestState?: string; _meta?: Record<string, { uploads: object[] }> }; error?: { code: number; message: string; data?: unknown } };
  };
  const put = () => fetch(sink.url("/u/files-1/f"), { method: "PUT", body: "hello" });
  return { sink, mock, gate, audit, consumer, save, raw, put, uploaded, received: () => received };
}

const failed = (p: Promise<unknown>) => p.then((r) => { throw new Error(`did not fail: ${JSON.stringify(r)}`); }, (e) => e as { message: string; code?: number; data?: { files?: string } });
const nothingSent = (r: Rig) => expect([r.sink.requests.length, r.mock.fileRetries.length]).toEqual([0, 0]);

describe("gate: an allowed upload request reaches the consumer", () => {
  it.each(["http", "stdio"] as const)("end to end over %s: the consumer uploads, the upstream gets its own requestState, both hops are audited", async (consumer) => {
    const r = await rig({ consumer });
    expect(await r.save()).toMatchObject({ content: [{ text: "saved" }] });
    expect(r.received()).toEqual({ via: "upload", text: "hello" });
    expect(r.uploaded).toEqual([expect.stringContaining(`https://${HOST}/u/files-1/`)]);
    expect(r.mock.fileRetries).toEqual(["files-1"]);
    expect(r.sink.requests[0]!.headers).toMatchObject({ "content-type": "text/plain", "x-amz-meta": "v" });
    expect(r.audit.filter((e) => e.kind !== "list").map((e) => [e.kind, e.outcome, e.files])).toEqual([
      ["extension", "ok", expect.objectContaining({ phase: "upload", action: "relayed", host: HOST, name: "r.txt", size: 5, mimeType: "text/plain" })],
      ["call", "ok", { phase: "upload", action: "relayed", hosts: [HOST] }],
      ["call", "ok", { phase: "upload", action: "answered", hosts: [HOST] }],
    ]);
    expect(JSON.stringify(r.audit)).not.toMatch(/SECRETSIG|files-1|gwup1/);
  });

  it("the command serves it over a real stdio pipe", async () => {
    const config = fileURLToPath(new URL("./fixtures/upload-gate.config.mjs", import.meta.url));
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const seen: string[] = [];
    const consumer = new MCPClient({
      servers: { gw: { transport: () => new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", cli, config], stderr: "ignore" }), versions: [V], maxRetries: 0 } },
      experimental: { files: { upload: true, fetch: (async (url: string) => (seen.push(String(url)), new Response(null, { status: 200 }))) as unknown as typeof fetch } },
    });
    closers.push(() => consumer.close());
    await consumer.connect();
    const res = await consumer.callTool("up.save", { file: new Blob(["hello"]) }, { server: "gw" });
    expect(res).toMatchObject({ content: [{ text: "repeated with state-of-upstream" }] });
    expect(seen).toEqual(["https://files.example.com/u"]);
  }, 30_000);

  it("gives the consumer only what the draft defines, a token instead of the upstream's state, and sends its credential nowhere", async () => {
    const r = await rig({
      config: { inboundAuth: true },
      target: (id) => target(id, { _meta: { internal: "db7" }, form: null, path: null }),
      mock: { uploadRequest: { _extra: "internal", structuredContent: { leak: 1 } } },
    });
    const { result } = await r.raw({}, META(UPLOAD), { token: "CONSUMERTOKEN", clientId: "c", scopes: [] });
    expect(result).toMatchObject({ resultType: "input_required", requestState: expect.stringMatching(/^gwup1\.[0-9a-f-]{36}$/) });
    const { uploads } = result!._meta![FILES]!;
    expect(uploads).toEqual([{ fileId: "f", url: `https://${HOST}/u/files-1/f?sig=SECRETSIG`, method: "PUT", headers: { "Content-Type": "text/plain", "x-amz-meta": "v" }, credentials: "omit", expiresAt: expect.any(String) }]);
    expect(JSON.stringify(result)).not.toMatch(/internal|leak|inputRequests/);
    expect(JSON.stringify(r.mock.uploadRequests) + JSON.stringify(r.mock.callLog)).not.toContain("CONSUMERTOKEN");
  });

  it("keeps a form target whole, and hands a URL on as the gate read it", async () => {
    const form = { fields: [{ name: "key", value: "a" }], fileField: "file" };
    const r = await rig({ target: (fileId) => ({ fileId, url: `https://${HOST}\\@evil.example.net/u`, method: "POST", form, credentials: "omit" }) });
    const { result } = await r.raw();
    expect(result!._meta![FILES]!.uploads).toEqual([{ fileId: "f", url: `https://${HOST}/@evil.example.net/u`, method: "POST", form, credentials: "omit" }]);
  });

  it("works with one slot of rateLimit, and a download target of the same call still follows its own list", async () => {
    const downloads = [HOST, "evil.example.net"].map((h) => ({ mimeType: "a/b", size: 1, url: `https://${h}/d`, credentials: "omit" }));
    const r = await rig({ policy: { upload: true, download: true, allowUploadHosts: [HOST], allowDownloadHosts: [HOST] }, config: { rateLimit: { concurrency: 1 } }, handler: () => ({ content: [], _meta: { [FILES]: { downloads } } }) });
    expect(((await r.save())._meta as Record<string, unknown>)[FILES]).toEqual({ downloads: [downloads[0]] });
  });
});

describe("gate: what it does not pass on", () => {
  it.each([
    ["another host", { upload: true, allowUploadHosts: ["other.example.com"] }, /"files\.example\.com" refused: not on the gate's allowUploadHosts/],
    ["a file over maxFileSize", { upload: true, allowUploadHosts: [HOST], maxFileSize: 4 }, /exceeds the gate's maxFileSize/],
    ["a type not on accept", { upload: true, allowUploadHosts: [HOST], accept: ["image/*"] }, /not on the gate's accept list/],
  ] as Array<[string, GateFilesPolicy, RegExp]>)("%s", async (_name, policy, message) => {
    const r = await rig({ policy });
    const e = await failed(r.save());
    expect([e.code, e.message]).toEqual([-32003, expect.stringMatching(message)]);
    expect(e.message).not.toMatch(/SECRETSIG/);
    nothingSent(r);
  });

  it("nothing at all without a files policy or with upload off: the upstream is told that nobody uploads", async () => {
    for (const policy of [null, { allowUploadHosts: [HOST] }, { download: true, allowUploadHosts: [HOST] }]) {
      const r = await rig({ policy });
      expect((await r.raw()).result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/did not declare it/) }] });
      nothingSent(r);
    }
  });

  it.each([
    ["a path target", { url: undefined, path: "/u" }, /path on the upstream/],
    ["a path target with the credential", { url: undefined, path: "/u", credentials: "include" }, /gateway's credential/],
    ["a url that needs the gate's credential", { credentials: "include" }, /gateway's credential/],
    ["http", { url: `http://${HOST}/u` }, /only https/],
    ["an internal address", { url: "https://10.0.0.7/u" }, /private/],
    ["localhost", { url: "https://localhost/u" }, /loopback/],
    ["an unknown member", { x: 1 }, /unknown-member/],
    ["a credential in headers", { headers: { Authorization: "Bearer UPSTREAM" } }, /forbidden-header/],
    ["an expired target", { expiresAt: "2020-01-01T00:00:00Z" }, /expired/],
  ])("refuses the whole round for %s", async (_name, bad, message) => {
    const r = await rig({ policy: { upload: true, allowUploadHosts: [HOST, "10.0.0.7", "localhost"] }, target: (id) => target(id, bad) });
    // As for an { url } upstream: the gate itself could use such a target.
    Object.defineProperty(r.gate.client.connection("up"), "filesEndpoint", { value: { mcpAddress: `https://${HOST}/mcp`, authorization: "Bearer UPSTREAM" } });
    const e = await failed(r.save());
    expect(e.message).toMatch(message);
    expect(JSON.stringify([e.message, e.data ?? null])).not.toMatch(/UPSTREAM|SECRETSIG|10\.0\.0\.7/);
    nothingSent(r);
  });

  it.each([
    ["inputRequests beside the targets", { inputRequests: {} }],
    ["no requestState", { requestState: undefined }],
    ["a file the call does not have", { _meta: { [FILES]: { uploads: [target("other")] } } }],
    ["no list", { _meta: { [FILES]: { uploads: "x" } } }],
  ])("refuses a malformed request: %s", async (_name, uploadRequest) => {
    const r = await rig({ mock: { uploadRequest } });
    await failed(r.save());
    nothingSent(r);
  });

  it("refuses when a redact rule would change a target", async () => {
    const r = await rig({ config: { redact: [{ pattern: /SECRET\w+/g }] } });
    expect((await failed(r.save())).message).toMatch(/redaction rule would change its targets/);
    nothingSent(r);
  });

  it("asks the policy about every upload and about the repeated call", async () => {
    const asked: string[] = [];
    const r = await rig({ config: { policy: (req) => (asked.push(`${req.kind} ${req.target}`), "allow") } });
    await r.save();
    expect(asked.filter((a) => !a.startsWith("list"))).toEqual(["call save", `extension ${HOST}`, "call save"]);
    const no = await rig({ config: { policy: (req) => (req.kind === "extension" ? "deny" : "allow") } });
    expect((await failed(no.save())).code).toBe(-32003);
    nothingSent(no);
  });

  it("asks for approval on both hops, and a second no stops the repeat", async () => {
    let asks = 0;
    const r = await rig({ config: { policy: { approve: ["up.save"] }, approval: { handler: async () => (++asks === 1 ? "allow" : "deny") } } });
    await failed(r.save());
    expect([asks, r.sink.requests.length, r.mock.fileRetries.length]).toEqual([2, 1, 0]);
  });
});

describe("gate: a consumer that did not declare upload", () => {
  it("is offered nothing on 2025, and gets a clear refusal on both protocols; the upstream is not told otherwise", async () => {
    for (const versions of [[V], ["2025-11-25"]]) {
      const r = await rig({ versions, files: false });
      const extensions = r.consumer.connection("gw")!.capabilities.extensions?.[FILES];
      if (versions[0] !== V) expect(extensions).toBeUndefined();
      const e = (await r.consumer.callTool("up.save", { file: { id: "f", mimeType: "text/plain", size: 5 } }, { server: "gw" })) as { isError?: boolean };
      expect(e).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/did not declare it/) }] }); // the upstream's own words
      expect((r.mock.clientCapabilities()?.extensions as Record<string, unknown>)[FILES]).toEqual({ download: undefined });
      nothingSent(r);
    }
  });

  it.each(["forward", "deny"] as const)("holds with interactions: %s too, and a consumer that declares upload still gets it", async (interactions) => {
    const r = await rig({ config: { interactions } });
    expect((await r.raw({}, META({}))).result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/did not declare it/) }] });
    nothingSent(r);
    expect(await r.save()).toMatchObject({ content: [{ text: "saved" }] });
  });

  it("is told so by the gate if the upstream asks anyway, and the upstream's -32021 comes through unchanged", async () => {
    const r = await rig();
    const sdk = r.gate.client.connection("up")!.sdk as unknown as { callTool: unknown };
    sdk.callTool = async () => ({ resultType: "input_required", requestState: "s", _meta: { [FILES]: { uploads: [target("f")] } } });
    expect((await r.raw({}, META({}))).error).toMatchObject({ code: -32003, message: expect.stringMatching(/did not declare the files extension with "upload"/) });
    const requiredCapabilities = { extensions: { [FILES]: { upload: {} } } };
    sdk.callTool = async () => { throw Object.assign(new Error("missing"), { code: -32021, data: { requiredCapabilities } }); };
    expect((await r.raw({}, META({}))).error).toMatchObject({ code: -32021, data: { requiredCapabilities } });
  });

  it("advertises upload only when an upstream has it and the policy allows it", async () => {
    const offered = async (o: Options) => (await rig(o)).consumer.connection("gw")!.capabilities.extensions?.[FILES];
    expect(await offered({})).toEqual({ upload: {} });
    expect(await offered({ consumer: "stdio" })).toEqual({ upload: {} });
    expect(await offered({ mock: { upload: false } })).toBeUndefined();
    expect(await offered({ policy: { allowUploadHosts: [HOST] } })).toBeUndefined();
    expect(await offered({ config: { extensions: { deny: [FILES] } } })).toBeUndefined();
  });
});

describe("gate: the repeated call", () => {
  const token = async (r: Rig, meta?: object, auth?: unknown) => (await r.raw({}, meta, auth)).result!.requestState as string;
  const invalid = { code: -32602, message: expect.stringMatching(/Invalid or expired requestState/) };

  it("counts once", async () => {
    const r = await rig();
    const requestState = await token(r);
    await r.put();
    expect((await r.raw({ requestState })).result).toMatchObject({ content: [{ text: "saved" }] });
    expect((await r.raw({ requestState })).error).toMatchObject(invalid);
    expect(r.mock.fileRetries).toHaveLength(1);
  });

  it("counts once when sent twice at the same time", async () => {
    const r = await rig();
    const requestState = await token(r);
    await r.put();
    const both = await Promise.all([r.raw({ requestState }), r.raw({ requestState })]);
    expect(both.map((x) => x.error?.code).sort()).toEqual([-32602, undefined]);
    expect(r.mock.fileRetries).toHaveLength(1);
  });

  it("is refused for other arguments, another tenant or principal, or a made-up token, and stays valid for its owner", async () => {
    const r = await rig();
    const mine = META(UPLOAD, { principal: "a", partition: "t1" });
    const requestState = await token(r, mine);
    await r.put();
    const file = { id: "f", mimeType: "text/plain", size: 5 };
    for (const [params, meta] of [
      [{ requestState, arguments: { file, note: "changed" } }, mine],
      [{ requestState }, META(UPLOAD, { principal: "b", partition: "t1" })],
      [{ requestState }, META(UPLOAD, { principal: "a", partition: "t2" })],
      [{ requestState }, META(UPLOAD)],
      [{ requestState }, META({}, { principal: "a", partition: "t1" })],
      [{ requestState: "gwup1.00000000-0000-0000-0000-000000000000" }, mine],
    ] as Array<[object, object]>) expect((await r.raw(params, meta)).error).toMatchObject(invalid);
    expect(r.mock.fileRetries).toHaveLength(0);
    const refused = r.audit.filter((e) => e.outcome === "denied");
    expect(refused).toHaveLength(6);
    expect(refused[1]).toMatchObject({ kind: "call", server: "up", target: "save", principal: "b", files: { phase: "upload", action: "refused" } });
    expect((await r.raw({ requestState }, mine)).result).toMatchObject({ content: [{ text: "saved" }] });
    // The order of the members does not matter to the gate (the mock upstream is stricter).
    const again = await token(r, mine);
    await r.raw({ requestState: again, arguments: { file: { size: 5, mimeType: "text/plain", id: "f" } } }, mine);
    expect(r.mock.fileRetries).toHaveLength(2);
  });

  it("is refused once the upstream was replaced under the same name", async () => {
    const r = await rig();
    const requestState = await token(r);
    const other = new MockMCPServer({ tools: [{ name: "save", inputSchema: SCHEMA, handler: () => ({ content: [] }) }], files: { sink: r.sink } }, { era: "modern" });
    closers.push(() => other.close());
    await r.gate.updateUpstream("up", { transport: other.transport, versions: [V] });
    expect((await r.raw({ requestState })).error).toMatchObject(invalid);
    expect(other.callLog).toHaveLength(0);
  });

  it("is refused after uploadTimeoutMs", async () => {
    const r = await rig({ policy: { upload: true, allowUploadHosts: [HOST], uploadTimeoutMs: 1 } });
    const requestState = await token(r);
    await new Promise((res) => setTimeout(res, 10));
    expect((await r.raw({ requestState })).error).toMatchObject(invalid);
  });

  it("makes room for a new round: the caller's own oldest goes, nobody else's", async () => {
    const r = await rig();
    const other = META(UPLOAD, { principal: "someone else" });
    const theirs = await token(r, other);
    const mine: string[] = [];
    for (let i = 0; i < 101; i++) mine.push(await token(r));
    await r.put();
    expect((await r.raw({ requestState: mine[0] })).error).toMatchObject(invalid);
    for (const [requestState, meta] of [[mine[1], META(UPLOAD)], [mine[100], META(UPLOAD)], [theirs, other]] as const) {
      await r.raw({ requestState }, meta);
    }
    expect(r.mock.fileRetries).toHaveLength(3);
  }, 30_000);

  it("with uploads off, a state of the upstream that looks like a token is passed through", async () => {
    const r = await rig({ policy: null, config: { interactions: "forward" } });
    const states: unknown[] = [];
    (r.gate.client.connection("up")!.sdk as unknown as { callTool: unknown }).callTool = async (p: { requestState?: string }) => (states.push(p.requestState), { content: [] });
    expect((await r.raw({ requestState: "gwup1.x" }, META({}))).error).toBeUndefined();
    expect(states).toEqual(["gwup1.x"]);
  });

  it("answers a second upload request and an unknown outcome with isError, and never sends the call again", async () => {
    const second = await rig({ mock: { repeatUploadRequest: true } });
    expect(await second.save()).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/second upload request/) }] });
    const r = await rig();
    const requestState = await token(r);
    const sdk = r.gate.client.connection("up")!.sdk as unknown as { callTool: unknown };
    let calls = 0;
    sdk.callTool = async () => { calls++; throw new TypeError("fetch failed"); };
    expect((await r.raw({ requestState })).result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/outcome of the call is unknown/) }] });
    expect(calls).toBe(1);
  });
});

describe("gate: uploads and questions in one call (interactions: forward)", () => {
  const ask = { resultType: "input_required", requestState: "UPSTREAMSTATE", inputRequests: { q: { method: "elicitation/create", params: { mode: "form", message: "sure?", requestedSchema: { type: "object", properties: {} } } } } };
  const request = { resultType: "input_required", requestState: "UPSTREAMSTATE2", _meta: { [FILES]: { uploads: [target("f")] } } };
  const caps = META({ ...UPLOAD, elicitation: { form: {} } });
  async function script(...answers: unknown[]) {
    const r = await rig({ config: { interactions: "forward" } });
    const states: unknown[] = [];
    (r.gate.client.connection("up")!.sdk as unknown as { callTool: unknown }).callTool = async (p: { requestState?: string }) => (states.push(p.requestState), answers.shift());
    return { r, states };
  }

  it("a question first, then the upload, then another question: the upstream sees its own states", async () => {
    const { r, states } = await script(ask, request, ask, { content: [{ type: "text", text: "done" }] });
    let answer = await r.raw({}, caps);
    for (let i = 0; i < 3; i++) {
      expect(JSON.stringify(answer)).not.toContain("UPSTREAMSTATE");
      answer = await r.raw({ requestState: answer.result!.requestState, ...(i === 1 ? {} : { inputResponses: { q: { action: "accept", content: {} } } }) }, caps);
    }
    expect(answer.result).toMatchObject({ content: [{ text: "done" }] });
    expect(states).toEqual([undefined, "UPSTREAMSTATE", "UPSTREAMSTATE2", "UPSTREAMSTATE"]);
  });

  it("remembers the upload across a question, also one without a state", async () => {
    for (const q of [ask, { ...ask, requestState: undefined }]) {
      const { r } = await script(request, q, request);
      const first = await r.raw({}, caps);
      const second = await r.raw({ requestState: first.result!.requestState }, caps);
      expect(second.result!.requestState).toMatch(/^gwup1/);
      expect((await r.raw({ requestState: second.result!.requestState, inputResponses: { q: { action: "accept", content: {} } } }, caps)).result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/second upload request/) }] });
    }
  });
});

it("the gate's own client uploads with one slot of rateLimit, too", async () => {
  const r = await rig({ config: { rateLimit: { concurrency: 1 } } });
  const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 500 }));
  const e = await failed(r.gate.client.callTool("up.save", { file: new Blob(["hello"]) }, { signal: AbortSignal.timeout(5000) }));
  expect(e.data?.files).toBe("upload-failed");
  expect(sent).toHaveBeenCalledTimes(1);
}, 15_000);
