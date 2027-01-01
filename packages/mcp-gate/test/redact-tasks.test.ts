// `redact` on task snapshots and `input_required` rounds: everything but what routes them is content.
import { InMemoryTransport, Server } from "@modelcontextprotocol/server";
import { expect, it, vi } from "vitest";
import type { Operation } from "@johnhenry/mcp-query";
import { MockMCPServer } from "@johnhenry/mcp-query/testing";
import { compilePolicy, createGate, redact } from "../src/index.js";

const rules = [{ pattern: "sk-\\w+" }, { pattern: "working|completed|t1|2027|s1" }];
const run = (result: unknown, kind = "call") => redact(rules)({ kind, peer: "up", target: "t", state: {} } as Operation, async () => result);
const AT = "2027-01-01T00:00:00Z";
const X = "[REDACTED]";

it("keeps what routes a task and covers the rest, whatever operation returned it", async () => {
  const task = { taskId: "t1", status: "completed", createdAt: AT, lastUpdatedAt: AT, ttlMs: null, pollIntervalMs: 5, resultType: "task" };
  const text = { statusMessage: "sk-a", result: { content: [{ type: "text", text: "sk-b" }] }, content: [{ type: "text", text: "sk-c" }], structuredContent: { k: "sk-d" }, _meta: { k: "sk-e" }, other: "sk-f" };
  for (const kind of ["call", "task"])
    expect(await run({ ...task, ...text }, kind)).toEqual({ ...task, statusMessage: X, result: { content: [{ type: "text", text: X }] }, content: [{ type: "text", text: X }], structuredContent: { k: X }, _meta: { k: X }, other: X });
  expect(await run({ taskId: "t1", status: "sk-a", createdAt: "sk-b", lastUpdatedAt: "2027 sk-c" })).toEqual({ taskId: "t1", status: X, createdAt: X, lastUpdatedAt: `${X} ${X}` });
});

it("keeps requestState of an input_required round and covers the rest", async () => {
  const round = { resultType: "input_required", requestState: "s1 sk-keep", inputRequests: { a: { method: "elicitation/create", params: { message: "sk-a" } } }, content: [{ type: "text", text: "sk-b" }], _meta: { k: "sk-c" } };
  expect(await run(round)).toEqual({ resultType: "input_required", requestState: "s1 sk-keep", inputRequests: { a: { method: "elicitation/create", params: { message: X } } }, content: [{ type: "text", text: X }], _meta: { k: X } });
});

it("spares only values that are what they should be: strings as ids, real timestamps, requestState of a round", async () => {
  expect(await run({ taskId: { a: "sk-a" }, status: "working", requestState: "sk-b" }, "task")).toEqual({ taskId: { a: X }, status: "working", requestState: X });
  expect(await run({ resultType: "input_required", requestState: { a: "sk-a" } })).toEqual({ resultType: "input_required", requestState: { a: X } });
  expect(await run({ taskId: "t1", status: "working", resultType: "input_required", requestState: "sk-a" }, "task")).toMatchObject({ requestState: X });
  const stamp = async (createdAt: string) => ((await run({ taskId: "t1", status: "working", createdAt })) as { createdAt: string }).createdAt;
  for (const ok of [AT, "2027-12-31T23:59:59.123456+05:30", "2027-06-30T23:59:60Z"]) expect(await stamp(ok)).toBe(ok);
  for (const bad of ["2027-01-01T4111111111111111Z", "2027-01-01T00:00:00.4111111111111111Z", "2027-13-01T00:00:00Z", "2027-01-32T00:00:00Z", "2027-01-01T24:00:00Z", "2027-01-01T00:00:00Z sk-a", "2027-01-01T00:00:00"]) expect(await stamp(bad), bad).toContain(X);
});

it("covers a task snapshot that a 2025-era upstream pushes, without asking or counting", async () => {
  const ask = vi.fn(() => "allow" as const);
  const seen: string[] = [];
  const up = new MockMCPServer({ tools: [{ name: "t", handler: () => ({ content: [] }) }] }, { era: "legacy" });
  const gate = await createGate({
    upstreams: { up: { transport: up.transport } },
    redact: [{ pattern: "sk-\\w+" }],
    policy: (r) => (seen.push(`${r.kind} ${r.method}`), r.kind === "task" ? "approve" : "allow"),
    approval: { handler: ask },
    audit: () => {},
  });
  const task = { taskId: "7", status: "completed", createdAt: AT, lastUpdatedAt: AT, ttlMs: null, statusMessage: "sk-a", result: { content: [{ type: "text", text: "sk-b" }] } };
  await up.notifyTaskStatus(task);
  const cached = () => gate.client.cache.getSnapshot({ kind: "task", server: "up", taskId: "7" })?.data;
  await vi.waitFor(() => expect(cached()).toBeDefined());
  expect(cached()).toEqual({ ...task, statusMessage: X, result: { content: [{ type: "text", text: X }] } });
  expect(seen).toContain("task notifications/tasks");
  expect(ask).not.toHaveBeenCalled();
  const push = { kind: "task", server: "up", target: "notifications/tasks", method: "notifications/tasks", destructive: false, readOnly: false } as const;
  expect(compilePolicy({ allow: ["up.other"] })(push)).toBe("allow");
  await gate.close();
  await up.close();
});

it("holds for a tool call through the gate's client", async () => {
  const up = new MockMCPServer({ tools: [{ name: "t", handler: () => ({ taskId: "7", status: "ok", content: [{ type: "text", text: "sk-abc" }] }) as never }] });
  const gate = await createGate({ upstreams: { up: { transport: up.transport } }, redact: [{ pattern: "sk-\\w+" }], audit: () => {} });
  expect(await gate.client.callTool("up.t", {})).toMatchObject({ taskId: "7", status: "ok", content: [{ type: "text", text: X }] });
  await gate.close();
  await up.close();
});

it("holds for resources/read and prompts/get, through the gate's client and for a consumer over HTTP", async () => {
  const like = { taskId: "7", status: "ok", _meta: { k: "sk-m" } };
  const up = {
    transport: () => {
      const [c, s] = InMemoryTransport.createLinkedPair();
      const server = new Server({ name: "up", version: "1" }, { capabilities: { resources: {}, prompts: {} } });
      server.setRequestHandler("resources/list", () => ({ resources: [{ uri: "mem://a", name: "a" }] }));
      server.setRequestHandler("resources/read", () => ({ ...like, contents: [{ uri: "mem://a", text: "sk-abc" }] }));
      server.setRequestHandler("prompts/list", () => ({ prompts: [{ name: "p" }] }));
      server.setRequestHandler("prompts/get", () => ({ ...like, description: "sk-d", messages: [{ role: "user", content: { type: "text", text: "sk-abc" } }] }));
      void server.connect(s);
      return c;
    },
  };
  const gate = await createGate({ upstreams: { up }, redact: [{ pattern: "sk-\\w+" }], audit: () => {} });
  const http = gate.handler();
  const V = "2026-07-28";
  const post = async (method: string, params: Record<string, unknown>, name: string) => {
    const res = await http.fetch(
      new Request("http://gate.local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": V, "mcp-method": method, "mcp-name": name },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {} } } }),
      }),
    );
    return res.text();
  };
  const seen = [
    JSON.stringify(await gate.client.readResource("mem://a", { server: "up" })),
    JSON.stringify(await gate.client.getPrompt("p", {}, "up")),
    await post("resources/read", { uri: "mem://a" }, "mem://a"),
    await post("prompts/get", { name: "up.p" }, "up.p"),
  ];
  for (const s of seen) {
    expect(s).toContain(X);
    expect(s).not.toContain("sk-");
  }
  await http.close();
  await gate.close();
});
