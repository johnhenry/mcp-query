// `GatewayOptions.localTools`: tools the gateway serves itself (mcp-gate's code mode rides on it), and
// `CallContext.run`, which marks a call as one step of a run and reaches the audit entry.
import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { MCPClient, type CallAuditEntry } from "../src/core/client.js";
import { MockMCPServer } from "../src/testing/mockServer.js";
import { createGateway, type GatewayLocalTools } from "../src/server/gateway.js";
import { authorize } from "../src/server/authorize.js";

async function rig(local?: GatewayLocalTools, extra: { deny?: string[]; filter?: (s: string, k: string, n: string) => boolean } = {}) {
  const audit: CallAuditEntry[] = [];
  const seenRun: unknown[] = [];
  const up = new MockMCPServer({
    tools: [
      { name: "echo", description: "echo", handler: (a: Record<string, unknown>) => ({ content: [{ type: "text", text: String(a.msg) }] }) },
      { name: "secret", handler: () => ({ content: [{ type: "text", text: "s" }] }) },
    ],
  });
  const client = new MCPClient({
    servers: { up: { transport: up.transport } },
    onCall: (e) => audit.push(e),
    interceptors: [
      (op, next) => {
        if (op.kind === "call") seenRun.push(op.context?.run);
        return next(op);
      },
      authorize((r) => (extra.deny?.includes(`${r.server}.${r.target}`) ? "deny" : "allow")),
    ],
  });
  await client.connect();
  const server = createGateway(client, { localTools: local, filter: extra.filter as never });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const consumer = new Client({ name: "c", version: "1" }, { capabilities: {} });
  await consumer.connect(ct);
  return { consumer, audit, seenRun, client, done: async () => { await consumer.close(); await server.close(); await client.close(); } };
}

const tool = { name: "local_run", description: "d", inputSchema: { type: "object" as const } };

describe("localTools", () => {
  it("absent: the list and calls are exactly the upstreams'", async () => {
    const r = await rig();
    expect((await r.consumer.listTools()).tools.map((t) => t.name)).toEqual(["up.echo", "up.secret"]);
    await r.done();
  });

  it("lists local tools first, leaves upstream tools by default, and runs the call", async () => {
    const r = await rig({
      list: () => [tool],
      call: async (name, args, ctx) => ({ content: [{ type: "text", text: JSON.stringify({ name, args, visible: ctx.listTools().map((e) => e.tool.name) }) }] }),
    });
    expect((await r.consumer.listTools()).tools.map((t) => t.name)).toEqual(["local_run", "up.echo", "up.secret"]);
    const res = (await r.consumer.callTool({ name: "local_run", arguments: { a: 1 } })) as { content: { text: string }[] };
    expect(JSON.parse(res.content[0]!.text)).toEqual({ name: "local_run", args: { a: 1 }, visible: ["up.echo", "up.secret"] });
    await r.done();
  });

  it("upstream: hide lists only the local tools and refuses a direct upstream call, but callTool still reaches them", async () => {
    const r = await rig({
      list: () => [tool],
      upstream: "hide",
      refusal: (n) => `no direct calls: ${n}`,
      call: async (_n, _a, ctx) => {
        const out = (await ctx.callTool("up", "echo", { msg: "hi" }, { run: { kind: "code-mode", id: "r1", seq: 1 } })) as { content: { text: string }[] };
        return { content: out.content };
      },
    });
    expect((await r.consumer.listTools()).tools.map((t) => t.name)).toEqual(["local_run"]);
    await expect(r.consumer.callTool({ name: "up.echo", arguments: { msg: "x" } })).rejects.toThrow(/no direct calls: up.echo/);
    const res = (await r.consumer.callTool({ name: "local_run", arguments: {} })) as { content: { text: string }[] };
    expect(res.content[0]!.text).toBe("hi");
    await r.done();
  });

  it("an inner call runs the interceptor chain, sees context.run and audits with it; a direct call does not", async () => {
    const r = await rig({
      list: () => [tool],
      call: async (_n, _a, ctx) => {
        await ctx.callTool("up", "echo", { msg: "a" }, { run: { kind: "code-mode", id: "r1", seq: 2 } });
        await ctx.callTool("up", "secret", {}, { run: { kind: "code-mode", id: "r1", seq: 3 } }).catch(() => {});
        return { content: [{ type: "text", text: "done" }] };
      },
    }, { deny: ["up.secret"] });
    await r.consumer.callTool({ name: "local_run", arguments: {} });
    await r.consumer.callTool({ name: "up.echo", arguments: { msg: "direct" } });
    expect(r.seenRun).toEqual([{ kind: "code-mode", id: "r1", seq: 2 }, { kind: "code-mode", id: "r1", seq: 3 }, undefined]);
    const calls = r.audit.filter((e) => e.kind === "call");
    expect(calls.map((e) => [e.target, e.outcome, e.run?.id, e.run?.seq])).toEqual([
      ["echo", "ok", "r1", 2],
      ["secret", "denied", "r1", 3],
      ["echo", "ok", undefined, undefined],
    ]);
    await r.done();
  });

  it("listTools follows the gateway's filter (a hidden tool is not offered to a local tool)", async () => {
    const seen: string[][] = [];
    const r = await rig(
      { list: () => [tool], call: async (_n, _a, ctx) => (seen.push(ctx.listTools().map((e) => e.tool.name)), { content: [] }) },
      { filter: (_s, _k, n) => n !== "secret" },
    );
    await r.consumer.callTool({ name: "local_run", arguments: {} });
    expect(seen).toEqual([["up.echo"]]);
    await r.done();
  });

  it("a local tool shadows an upstream tool of the same listed name", async () => {
    const r = await rig({ list: () => [{ name: "up.echo", description: "mine", inputSchema: { type: "object" as const } }], call: async () => ({ content: [{ type: "text", text: "local" }] }) });
    const tools = (await r.consumer.listTools()).tools;
    expect(tools.filter((t) => t.name === "up.echo")).toHaveLength(1);
    expect(tools[0]!.description).toBe("mine");
    const res = (await r.consumer.callTool({ name: "up.echo", arguments: { msg: "x" } })) as { content: { text: string }[] };
    expect(res.content[0]!.text).toBe("local");
    await r.done();
  });
});
