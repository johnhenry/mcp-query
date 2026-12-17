// Shared scenario for the "tools are unchanged by the built-in skills" baseline. `captureSurface` drives a fixed
// gate through a fixed script and returns a JSON-stable record of what a consumer saw. The checked-in fixture
// (fixtures/baseline-surface.json) was captured from the gate BEFORE built-in skills existed.
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { MockMCPServer } from "@johnhenry/mcp-query/testing";
import { createGate, type GateConfig } from "../src/index.js";

const tool = (name: string, text: string, ann?: Record<string, boolean>) => ({
  name,
  description: `the ${name} tool`,
  annotations: ann,
  handler: () => ({ content: [{ type: "text", text }] }),
});

export async function captureSurface(extra: Partial<GateConfig> = {}): Promise<Record<string, unknown>> {
  const mock = new MockMCPServer({
    tools: [tool("read_x", "mail bob@example.com ok", { readOnlyHint: true }), tool("write_x", "wrote"), tool("rm_x", "gone", { destructiveHint: true }), tool("secret_op", "s")],
    resources: [{ uri: "mem://doc", name: "doc", text: "hello" }],
    prompts: [{ name: "greet", description: "say hi", handler: () => ({ messages: [{ role: "user", content: { type: "text", text: "hi" } }] }) }],
  } as never);
  const gate = await createGate({
    audit: () => {},
    upstreams: { up: { transport: mock.transport } },
    policy: { denyDestructive: true, deny: ["up.secret_*"], approve: ["up.write_*"] },
    approval: { handler: async () => "deny" as const, discovery: "annotated" },
    redact: [{ pattern: "[\\w.]+@[\\w.]+", replacement: "[EMAIL]" }],
    ...extra,
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await gate.server.connect(st);
  const c = new Client({ name: "c", version: "1" }, { capabilities: {} });
  await c.connect(ct);
  const out: Record<string, unknown> = {};
  out.tools = (await c.listTools()).tools;
  out.resources = (await c.listResources()).resources;
  out.prompts = (await c.listPrompts()).prompts;
  out.resourceTemplates = (await c.listResourceTemplates()).resourceTemplates;
  out.capabilities = c.getServerCapabilities();
  const calls: Record<string, unknown> = {};
  for (const n of ["read_x", "write_x", "rm_x", "secret_op", "nope"]) {
    try {
      calls[n] = await c.callTool({ name: `up.${n}`, arguments: {} });
    } catch (e) {
      calls[n] = { error: (e as { code?: number }).code, message: (e as Error).message };
    }
  }
  out.calls = calls;
  await c.close();
  await gate.close();
  return JSON.parse(JSON.stringify(out));
}
