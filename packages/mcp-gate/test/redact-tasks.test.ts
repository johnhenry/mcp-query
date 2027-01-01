// `redact` on task snapshots and `input_required` rounds: everything but what routes them is content.
import { expect, it } from "vitest";
import type { Operation } from "@johnhenry/mcp-query";
import { MockMCPServer } from "@johnhenry/mcp-query/testing";
import { createGate, redact } from "../src/index.js";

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

it("holds for a tool call through the gate's client", async () => {
  const up = new MockMCPServer({ tools: [{ name: "t", handler: () => ({ taskId: "7", status: "ok", content: [{ type: "text", text: "sk-abc" }] }) as never }] });
  const gate = await createGate({ upstreams: { up: { transport: up.transport } }, redact: [{ pattern: "sk-\\w+" }], audit: () => {} });
  expect(await gate.client.callTool("up.t", {})).toMatchObject({ taskId: "7", status: "ok", content: [{ type: "text", text: X }] });
  await gate.close();
  await up.close();
});
