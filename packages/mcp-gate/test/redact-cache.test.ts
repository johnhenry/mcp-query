// What the gate's own client keeps and hands out past the interceptor chain is redacted before it is kept: the cache (which
// the React hooks read), polled and pushed tasks, task handles, cached errors. And nothing is redacted twice.
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport, Server } from "@modelcontextprotocol/server";
import { MCPClient, type CallAuditEntry, type Task } from "@johnhenry/mcp-query";
import type { AuthzRequest } from "@johnhenry/mcp-query/server";
import { MockMCPServer } from "@johnhenry/mcp-query/testing";
import { createGate, redact } from "../src/index.js";

const AT = "2027-01-01T00:00:00Z";
// The replacement matches the pattern again: a second pass would show. `task-` and `2027` match what routes a task.
const rules = [{ pattern: "sk-\\w+", replacement: "<sk-gone>" }, { pattern: "task-\\d+|2027|completed|working" }];
const X = "<sk-gone>";
const body = (t = "sk-abc") => ({ content: [{ type: "text", text: t }] });
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

async function rig() {
  const up = new MockMCPServer(
    {
      tools: [
        { name: "slow", task: true, taskDelayMs: 10, handler: () => body() },
        { name: "bad", task: true, taskDelayMs: 10, handler: () => { throw new Error("no sk-abc"); } },
        { name: "plain", annotations: { readOnlyHint: true }, handler: () => body() },
      ] as never,
      resources: [
        { uri: "mem://a", read: () => ({ text: "sk-abc" }) },
        { uri: "mem://bad", read: () => { throw new Error("no sk-abc"); } },
      ],
    },
    { era: "legacy" },
  );
  const asked: string[] = [];
  const audit: CallAuditEntry[] = [];
  const gate = await createGate({
    upstreams: { up: { transport: up.transport } },
    redact: rules,
    policy: (r: AuthzRequest) => (asked.push(`${r.kind} ${r.target}`), "allow"),
    rateLimit: { concurrency: 1 },
    audit: (e) => void audit.push(e),
  });
  closers.push(() => up.close(), () => gate.close());
  const cached = (key: object) => gate.client.cache.getSnapshot({ server: "up", ...key } as never);
  asked.length = audit.length = 0;
  return { up, g: gate.client, cached, asked, audit };
}

describe("the gate's client keeps only redacted answers", () => {
  it("readResource, queryTool and a read-only callTool, returned and cached", async () => {
    const { g, cached } = await rig();
    expect(await g.readResource("mem://a")).toMatchObject({ contents: [{ text: X }] });
    expect(cached({ kind: "resource", uri: "mem://a" })?.data).toMatchObject({ contents: [{ text: X }] });
    const key = { kind: "toolResult", tool: "plain", argsHash: "{}" };
    expect(await g.queryTool("up.plain", {})).toMatchObject(body(X));
    expect(cached(key)?.data).toMatchObject(body(X));
    g.cache.remove({ server: "up", ...key } as never);
    expect(await g.callTool("up.plain", {})).toMatchObject(body(X));
    expect(cached(key)?.data).toMatchObject(body(X));
    expect(JSON.stringify(g.cache.dehydrate())).not.toContain("sk-abc");
  });

  it("the error of a failed read, thrown and cached", async () => {
    const { g, cached } = await rig();
    const thrown = (await g.readResource("mem://bad").catch((e: unknown) => e)) as Error;
    expect(thrown.message).toContain(`no ${X}`);
    expect(thrown.message).not.toContain("<<");
    const kept = cached({ kind: "resource", uri: "mem://bad" })!.error as Error;
    expect(kept.message).toContain(`no ${X}`);
    expect(kept.message).not.toContain("<<");
    expect(`${kept.stack}`).not.toContain("sk-abc");
  });

  it("a polled task: result(), task(), getTask(), getTaskResult(), the cache; its id still routes, and polls are no operations", async () => {
    const { g, cached, asked, audit } = await rig();
    const h = await g.callToolTask("up.slow", {});
    expect(h.taskId).toMatch(/^task-\d+$/);
    expect(await h.result()).toMatchObject(body(X));
    expect(h.task()).toMatchObject({ taskId: h.taskId, status: "completed", result: body(X) });
    expect(h.task()!.createdAt).toMatch(/^\d{4}-/);
    expect(await g.getTask(h.taskId, "up")).toMatchObject({ taskId: h.taskId, status: "completed", result: body(X) });
    expect(await g.getTaskResult(h.taskId, "up")).toMatchObject(body(X));
    expect(cached({ kind: "task", taskId: h.taskId })?.data).toMatchObject({ result: body(X) });
    expect(asked).toEqual(["call slow"]);
    expect(audit.map((e) => e.target)).toEqual(["slow"]);
  });

  it("a failed task and an immediate answer", async () => {
    const { g } = await rig();
    const bad = await g.callToolTask("up.bad", {});
    const outcome = await bad.result().catch((e: unknown) => e);
    const text = outcome instanceof Error ? outcome.message : JSON.stringify(outcome);
    expect(text).toContain(`no ${X}`);
    expect(JSON.stringify(bad.task())).not.toContain("sk-abc");
    const now = await g.callToolTask("up.plain", {});
    expect(now.task()?.status).toBe("completed");
    expect(await now.result()).toMatchObject(body(X));
  });

  it("errors of tasks/get and tasks/cancel", async () => {
    const { g } = await rig();
    for (const call of [g.getTask("sk-abc", "up"), g.getTaskResult("sk-abc", "up"), g.cancelTask("sk-abc", "up")]) {
      const e = (await call.catch((err: unknown) => err)) as Error;
      expect(e).toBeInstanceOf(Error);
      expect(e.message).not.toContain("sk-abc");
    }
  });

  it("a pushed task, without an operation", async () => {
    const { up, cached, asked, audit } = await rig();
    const task = { taskId: "task-9", status: "completed", createdAt: AT, lastUpdatedAt: AT, ttlMs: null, statusMessage: "sk-abc", result: body() };
    await up.notifyTaskStatus(task);
    await vi.waitFor(() => expect(cached({ kind: "task", taskId: "task-9" })).toBeDefined());
    expect(cached({ kind: "task", taskId: "task-9" })!.data as Task).toEqual({ ...task, statusMessage: X, result: body(X) });
    expect(asked).toEqual([]);
    expect(audit).toEqual([]);
    expect(task.result).toEqual(body()); // the upstream's own object is as it was
  });

  it("does not change what an in-process upstream still holds, and keeps skill files whole", async () => {
    const held = { contents: [{ uri: "mem://a", text: "sk-abc" }], _meta: { k: "sk-abc" } };
    const skill = { contents: [{ uri: "skill://s/SKILL.md", text: "sk-abc" }] };
    const prompt = { messages: [{ role: "user", content: { type: "text", text: "sk-abc" } }] };
    const transport = () => {
      const [c, s] = InMemoryTransport.createLinkedPair();
      const server = new Server({ name: "up", version: "1" }, { capabilities: { resources: {}, prompts: {}, completions: {} } });
      server.setRequestHandler("resources/list", () => ({ resources: [] }));
      server.setRequestHandler("resources/read", (r) => (r.params.uri.startsWith("skill:") ? skill : held) as never);
      server.setRequestHandler("prompts/list", () => ({ prompts: [{ name: "p" }] }));
      server.setRequestHandler("prompts/get", () => prompt as never);
      server.setRequestHandler("completion/complete", () => ({ completion: { values: ["sk-abc", "b"] } }));
      void server.connect(s);
      return c;
    };
    const gate = await createGate({ upstreams: { up: { transport } }, redact: rules, audit: () => {} });
    closers.push(() => gate.close());
    const read = (uri: string) => gate.client.readResource(uri, { server: "up" });
    expect(await read("mem://a")).toMatchObject({ contents: [{ text: X }], _meta: { k: X } });
    expect(await read("skill://s/SKILL.md")).toMatchObject(skill);
    expect(await gate.client.getPrompt("p", {}, "up")).toMatchObject({ messages: [{ content: { text: X } }] });
    expect(await gate.client.complete({ type: "ref/prompt", name: "p" }, { name: "a", value: "" }, "up")).toEqual([X, "b"]);
    expect(held.contents[0]!.text).toBe("sk-abc");
    expect(prompt.messages[0]!.content.text).toBe("sk-abc");
  });
});

it("`redact` as an interceptor of a client of your own leaves a task handle's id alone", async () => {
  const up = new MockMCPServer({ tools: [{ name: "slow", task: true, taskDelayMs: 5, handler: () => body() }] as never }, { era: "legacy" });
  const client = new MCPClient({ servers: { up: { transport: up.transport } }, interceptors: [redact(rules)] });
  await client.connect();
  closers.push(() => up.close(), () => client.close());
  const h = await client.callToolTask("up.slow", {});
  expect((await client.getTask(h.taskId, "up")).taskId).toBe(h.taskId);
});
