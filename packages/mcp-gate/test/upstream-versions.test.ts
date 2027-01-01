// `versions` on declarative upstreams, and what it opens up for the files extension (#84): an `{ url }` upstream on
// 2026-07-28 can send `path` and `credentials: "include"` targets. Served over real loopback HTTP and real stdio.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { DownloadTarget } from "@johnhenry/mcp-query";
import { MockMCPServer, MockUploadSink } from "@johnhenry/mcp-query/testing";
import { createGate, resolveUpstream, validateGateConfig, type GateConfig, type GateUpstream } from "../src/index.js";

const FILES = "io.modelcontextprotocol/files";
const V = "2026-07-28";
const fixture = fileURLToPath(new URL("./fixtures/dual-server.mjs", import.meta.url));

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  vi.restoreAllMocks();
});

/** A mock MCP server at `<origin>/mcp` whose tool `export` answers with `downloads`; every other path is a file, except `/mcp/away`. */
async function upstream(downloads: unknown[], opts: { era?: "modern" | "legacy" | "both"; redirectTo?: string } = {}) {
  const mock = new MockMCPServer({ tools: [{ name: "export", handler: () => ({ content: [], _meta: { [FILES]: { downloads } } }) }] }, { era: opts.era ?? "both" });
  const files: Array<{ path: string; authorization?: string }> = [];
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url!;
    if (path !== "/mcp") {
      files.push({ path, authorization: req.headers.authorization });
      if (path === "/mcp/away") return void res.writeHead(302, { location: opts.redirectTo! }).end();
      return void res.writeHead(200, { "content-length": "1" }).end("a");
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    // The mock dispatches in process: take its fetch from the transport it hands out.
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const fetchMock = (mock.transport() as unknown as { _fetch: typeof fetch })._fetch;
    const answer = await fetchMock("http://mock.local/mcp", { method: req.method, headers: req.headers as Record<string, string>, body });
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) for await (const c of answer.body) res.write(c);
    res.end();
  };
  const http = createServer((req, res) => void serve(req, res).catch(() => res.destroy()));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  closers.push(() => (http.closeAllConnections(), new Promise((r) => http.close(r))), () => mock.close());
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, files };
}

/** The gate's own warnings: mcp-query reports connection trouble on the same console. */
const gateWarnings = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith("[gate]"));

async function gateFor(up: GateUpstream, policy: NonNullable<GateConfig["experimental"]>["files"] = { download: true, allowDownloadHosts: ["127.0.0.1", "files.example.com"] }) {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const gate = await createGate({ upstreams: { up }, audit: () => {}, ...(policy ? { experimental: { files: policy } } : {}) });
  closers.push(() => gate.close());
  const targets = async () => (((await gate.client.callTool("up.export", {})) as { _meta?: Record<string, { downloads?: DownloadTarget[] }> })._meta?.[FILES]?.downloads ?? []);
  return { gate, warnings: () => gateWarnings(warn), targets, era: () => gate.client.connection("up")!.era };
}

const path = (p: string, credentials: "omit" | "include" = "include") => ({ mimeType: "a/b", size: 1, path: p, credentials }) as DownloadTarget;

describe("versions on declarative upstreams", () => {
  it("is passed on by both specs and absent by default", () => {
    expect(resolveUpstream({ command: "node", versions: [V] }).versions).toEqual([V]);
    expect(resolveUpstream({ url: "https://example.com/mcp", versions: [V] }).versions).toEqual([V]);
    expect("versions" in resolveUpstream({ command: "node" })).toBe(false);
    expect("versions" in resolveUpstream({ url: "https://example.com/mcp" })).toBe(false);
  });

  it.each([{ command: "true" }, { url: "https://example.com/mcp" }, { transport: () => ({}) }])("is checked the same for %o", (spec) => {
    const check = (versions: unknown) => () => validateGateConfig({ upstreams: { up: { ...spec, versions } } } as unknown as GateConfig);
    expect(check([V, "2025-11-25"])).not.toThrow();
    expect(check([])).toThrow(/"versions" in upstream "up".*is empty/);
    expect(check(["latest"])).toThrow(/"latest", which is not a protocol revision/);
    expect(check(V)).toThrow(/must be an array of protocol revision strings/);
  });

  it("stdio: 2025 by default, 2026-07-28 when named, alone or with a fallback", async () => {
    const spec = { command: process.execPath, args: [fixture] };
    const plain = await gateFor(spec);
    expect([plain.era(), await plain.targets()]).toEqual(["legacy", []]);
    for (const versions of [[V], [V, "2025-11-25"]]) {
      const named = await gateFor({ ...spec, versions });
      expect(named.era()).toBe("modern");
      expect((await named.targets()).map((t) => t.url)).toEqual(["https://files.example.com/d"]);
    }
  }, 30_000);

  it("a revision nobody knows does not connect, as with a transport factory", async () => {
    const { url } = await upstream([]);
    for (const up of [{ url, versions: ["2099-01-01"] }, { transport: () => new StreamableHTTPClientTransport(new URL(url)), versions: ["2099-01-01"], maxRetries: 0 }]) {
      const { gate } = await gateFor(up);
      expect(gate.client.connection("up")!.state).not.toBe("ready");
    }
  });
});

describe("file targets of an { url } upstream on 2026-07-28", () => {
  it("fetches path targets, with the credential only where the target asks for it", async () => {
    const { url, files } = await upstream([path("/with"), path("/without", "omit")]);
    const { gate, targets } = await gateFor({ url, versions: [V], getToken: () => "T" });
    for (const t of await targets()) await gate.client.fetchDownload("up", t);
    expect(files).toEqual([{ path: "/mcp/with", authorization: "Bearer T" }, { path: "/mcp/without", authorization: undefined }]);
  });

  it("follows the files policy: without the upstream's host the targets are left out and nothing is sent", async () => {
    const { url, files } = await upstream([path("/with")]);
    const { gate, targets } = await gateFor({ url, versions: [V], getToken: () => "T" }, { download: true, allowDownloadHosts: ["files.example.com"] });
    expect(await targets()).toEqual([]);
    await expect(gate.client.fetchDownload("up", path("/with"))).rejects.toThrow(/not on the gate's allowDownloadHosts/);
    expect(files).toEqual([]);
  });

  it("sends the credential to no other origin, though its host is allowed", async () => {
    const { url, files } = await upstream([]);
    const { gate } = await gateFor({ url, versions: [V], getToken: () => "T" });
    const fetched = vi.spyOn(globalThis, "fetch");
    const other: DownloadTarget = { mimeType: "a/b", size: 1, url: "https://files.example.com/d", credentials: "include" };
    await expect(gate.client.fetchDownload("up", other)).rejects.toThrow(/only honoured on the MCP server's own origin/);
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockResolvedValueOnce(new Response("a"));
    await gate.client.fetchDownload("up", { ...other, credentials: "omit" });
    expect(JSON.stringify(fetched.mock.calls[0]![1]?.headers ?? {})).not.toMatch(/Bearer|authorization/i);
    expect(files).toEqual([]);
  });

  it("does not follow a redirect, so the credential does not travel with it", async () => {
    const sink = await MockUploadSink.start();
    closers.push(() => sink.close());
    sink.objects.set("/stolen", { bytes: new TextEncoder().encode("a") });
    const { url, files } = await upstream([path("/away")], { redirectTo: sink.url("/stolen") });
    const { gate, targets } = await gateFor({ url, versions: [V], getToken: () => "T" });
    await expect(gate.client.fetchDownload("up", (await targets())[0]!)).rejects.toThrow(/redirects are refused/);
    expect(files).toEqual([{ path: "/mcp/away", authorization: "Bearer T" }]);
    expect(sink.requests).toEqual([]);
  });
});

describe("files policy on an upstream whose protocol has no file targets", () => {
  it("warns once at start and names the fix; not for an upstream that can send them, nor without a files policy", async () => {
    const { url } = await upstream([]);
    const old = await gateFor({ url });
    expect(old.warnings()).toEqual([expect.stringMatching(/upstream "up": it speaks the 2025 protocol.*versions: \["2026-07-28"\]/)]);
    await old.targets();
    expect(old.warnings()).toHaveLength(1);
    vi.restoreAllMocks();
    expect((await gateFor({ url, versions: [V] })).warnings()).toEqual([]);
    expect((await gateFor({ url }, { maxFileSize: 10 })).warnings()).toEqual([]);
    const without = vi.spyOn(console, "warn").mockImplementation(() => {});
    const gate = await createGate({ upstreams: { up: { url } }, audit: () => {} });
    closers.push(() => gate.close());
    expect(gateWarnings(without)).toEqual([]);
  });

  it("warns when the server fell back to 2025, and about an upstream added later; a lazy one that may still negotiate is left alone", async () => {
    const { url } = await upstream([], { era: "legacy" });
    const both = [V, "2025-11-25"];
    const { gate, warnings } = await gateFor({ url, versions: both });
    expect(warnings()).toEqual([expect.stringMatching(/the server only speaks the 2025 protocol/)]);
    await gate.addUpstream("later", { url });
    expect(warnings()).toHaveLength(2);
    expect(warnings()[1]).toMatch(/upstream "later"/);
    vi.restoreAllMocks();
    const transport = () => new StreamableHTTPClientTransport(new URL(url));
    expect((await gateFor({ transport, versions: both, lazy: true })).warnings()).toEqual([]);
  });
});
