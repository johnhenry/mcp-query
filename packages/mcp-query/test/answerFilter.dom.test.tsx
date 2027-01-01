// @vitest-environment happy-dom
// `answerFilter` (internal, for mcp-gate): what useResource, useToolResult, useTask and useToolTask show has been through it.
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MCPClient } from "../src/core/client.js";
import { MockMCPServer } from "../src/testing/mockServer.js";
import { MCPProvider, useResource, useTask, useToolResult, useToolTask } from "../src/react/index.js";

afterEach(cleanup);
const mask = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll("SECRET", "***")) as unknown;

function Show() {
  const res = useResource("mem://a", { server: "s" });
  const bad = useResource("mem://bad", { server: "s", skip: true });
  const tool = useToolResult("s.plain", {});
  const pushed = useTask("t9", { server: "s" });
  const [start, run] = useToolTask("s.slow");
  useEffect(() => void start({}), []);
  return <pre data-testid="all">{JSON.stringify({ res: res.data, bad: bad.error?.message, tool: tool.data, pushed: pushed.task, task: run.task, data: run.data })}</pre>;
}

it("hooks show only filtered answers and errors", async () => {
  const content = () => ({ content: [{ type: "text", text: "SECRET" }] });
  const server = new MockMCPServer(
    {
      tools: [{ name: "plain", annotations: { readOnlyHint: true }, handler: content }, { name: "slow", task: true, taskDelayMs: 10, handler: content }] as never,
      resources: [{ uri: "mem://a", read: () => ({ text: "SECRET" }) }, { uri: "mem://bad", read: () => { throw new Error("no SECRET"); } }],
    },
    { era: "legacy" },
  );
  const kinds = new Set<string>();
  const client = new MCPClient({
    servers: { s: { transport: server.transport } },
    answerFilter: {
      answer: (v, op) => (kinds.add(op.kind), mask(v)),
      error: (e) => Object.assign(e as Error, { message: (e as Error).message.replaceAll("SECRET", "***") }),
    },
  });
  await client.connect();
  await expect(client.readResource("mem://bad")).rejects.toThrow("no ***");
  render(<MCPProvider client={client}><Show /></MCPProvider>);
  const at = new Date().toISOString();
  await server.notifyTaskStatus({ taskId: "t9", status: "working", ttlMs: null, createdAt: at, lastUpdatedAt: at, statusMessage: "SECRET" });
  const shown = () => JSON.parse(screen.getByTestId("all").textContent!) as Record<string, unknown>;
  await waitFor(() => {
    const s = shown();
    for (const k of ["res", "bad", "tool", "pushed", "task", "data"]) expect(JSON.stringify(s[k]), k).toContain(k === "task" ? "completed" : "***");
  }, { timeout: 5000 });
  expect(screen.getByTestId("all").textContent).not.toContain("SECRET");
  expect([...kinds].sort()).toEqual(["query", "read", "task"]);
  await client.close();
  await server.close();
});
