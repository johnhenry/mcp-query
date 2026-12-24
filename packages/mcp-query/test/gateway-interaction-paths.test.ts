// Requests for input that reach the gateway by another way than a listed tool, prompt or resource follow
// `interactions` too: an unlisted resource, a `tasks/*` answer, a passed-through extension method.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { MCPClient, type CallAuditEntry, type MCPClientConfig } from "../src/core/client.js";
import { MockMCPServer } from "../src/testing/mockServer.js";
import { createGateway, type GatewayOptions } from "../src/server/gateway.js";
import { listFilter } from "../src/server/listFilter.js";
import { skillsSdkAvailable } from "../src/core/skills.js";
import { SKILLS_EXT } from "../src/core/skillsExt.js";
import { TASKS_EXT } from "../src/core/tasksExt.js";
import { sdkSupportsModernTasks } from "../src/core/tasksProbe.js";

vi.setConfig({ testTimeout: 60_000 });
const loose = z.looseObject({});
const EVENTS = "x.test/events";
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => {});
});

const ROUND = { resultType: "input_required", requestState: "s", inputRequests: { q0: { method: "elicitation/create", params: { message: "Who?", requestedSchema: { type: "object", properties: {} } } } } };

/** `transport`, with the upstream's first answer to `method` being a request for input. */
function asking(transport: () => unknown, method: string) {
  return () => {
    const t = transport() as { send: (m: { id?: unknown; method?: string }, o?: unknown) => Promise<void>; onmessage?: (m: unknown) => void };
    const send = t.send.bind(t);
    let asked = false;
    t.send = async (m, o) => {
      if (asked || m.method !== method) return send(m, o);
      asked = true;
      queueMicrotask(() => t.onmessage?.({ jsonrpc: "2.0", id: m.id, result: ROUND }));
    };
    return t;
  };
}

/** A modern upstream behind a gateway whose own client could answer (`own`), and a consumer that could be asked (`asked`). */
async function rig(interactions: GatewayOptions["interactions"], opts: { ask?: string; declare?: Record<string, object>; client?: Partial<MCPClientConfig> } = {}) {
  const up = new MockMCPServer(
    {
      tools: [{ name: "job", task: true, taskDelayMs: 1, handler: () => ({ content: [{ type: "text", text: "done" }] }) }],
      resources: [{ uri: "note:///r", name: "r", read: async ({ elicit }) => ({ text: `read ${(await elicit({ message: "ok?", requestedSchema: { type: "object", properties: {} } })).action}` }) }],
    } as never,
    { era: "modern" },
  );
  const own: unknown[] = [];
  const audit: CallAuditEntry[] = [];
  const client = new MCPClient({
    servers: { a: { transport: (opts.ask ? asking(up.transport as never, opts.ask) : up.transport) as never } },
    versions: ["2026-07-28"],
    handlers: { elicitation: async (r: unknown) => (own.push(r), { action: "accept", content: {} }) } as never,
    onCall: (e) => void audit.push(e),
    ...opts.client,
  });
  await client.connect();
  if (opts.ask === "events/poll") (client.connection("a")!.capabilities as { extensions?: Record<string, object> }).extensions = { [EVENTS]: {} };
  const gateway = createGateway(client, { interactions, extensions: { passthrough: { [EVENTS]: { methods: ["events/poll"] } } }, audit: (e) => void audit.push(e) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await gateway.connect(st);
  const asked: unknown[] = [];
  const consumer = new Client({ name: "c", version: "1" }, { capabilities: { elicitation: { form: {} }, extensions: opts.declare ?? {} } as never });
  consumer.setRequestHandler("elicitation/create", async (r) => (asked.push(r.params), { action: "accept", content: {} }));
  await consumer.connect(ct);
  closers.push(async () => { await consumer.close(); await gateway.close(); await client.close(); await up.close(); });
  const request = (method: string, params: Record<string, unknown>) => consumer.request({ method, params } as never, loose as never) as Promise<Record<string, unknown>>;
  const read = async () => ((await consumer.readResource({ uri: "note:///r" })).contents[0] as { text: string }).text;
  return { client, asked, own, audit, request, read };
}

describe("a resource the list does not show", () => {
  const hidden = { interceptors: [listFilter({ keep: (_s: string, kind: string) => kind !== "resource" })] } as Partial<MCPClientConfig>;

  it("deny: refused, and the gateway's own handlers are not asked", async () => {
    const { client, own, asked, read } = await rig("deny", { client: hidden });
    expect(client.listResources("a")).toEqual([]);
    await expect(read()).rejects.toBeTruthy();
    expect([own.length, asked.length]).toEqual([0, 0]);
  });

  it("forward: the consumer is asked, not the gateway", async () => {
    const { own, asked, read } = await rig("forward", { client: hidden });
    expect(await read()).toBe("read accept");
    expect([own.length, asked.length]).toEqual([0, 1]);
  });

  it("answer: the gateway answers, as for a listed one", async () => {
    const { own, asked, read } = await rig(undefined, { client: hidden });
    expect(await read()).toBe("read accept");
    expect([own.length, asked.length]).toEqual([1, 0]);
  });

  it("resourceServer names the server a read goes to", async () => {
    const { client } = await rig(undefined, { client: { ...hidden, schemeMap: { memo: "a" } } });
    expect(client.resourceServer("note:///r")).toBe("a");
    expect(client.resourceServer("memo:///unlisted")).toBe("a");
    expect(client.resourceServer("other:///x")).toBeUndefined();
  });
});

describe("a tasks/* or extension request answered with a request for input", () => {
  const tasks = { [TASKS_EXT]: {} };
  for (const mode of ["deny", "forward"] as const) {
    it.each(["tasks/get", "tasks/update", "tasks/cancel"])(`${mode}: %s is refused and nobody is asked`, async (method) => {
      const { client, own, asked, request } = await rig(mode, { ask: method, declare: tasks });
      const { taskId } = await request("tools/call", { name: "a.job", arguments: {} });
      expect(String(taskId)).toMatch(/^gw1\./);
      // SDK 2.0.0 cannot send tasks/get and tasks/cancel on the 2026-07-28 wire: still refused, with its own error.
      const sent = method === "tasks/update" || (await sdkSupportsModernTasks(client.connection("a")!.sdk as never));
      await expect(request(method, { taskId })).rejects.toMatchObject(sent ? { code: -32003 } : { message: expect.stringMatching(/protocol version|not supported/i) });
      expect([own.length, asked.length]).toEqual([0, 0]);
    });

    it(`${mode}: a passed-through extension method is refused and nobody is asked`, async () => {
      const { own, asked, request } = await rig(mode, { ask: "events/poll", declare: { [EVENTS]: {} } });
      await expect(request("events/poll", {})).rejects.toMatchObject({ code: -32003 });
      expect([own.length, asked.length]).toEqual([0, 0]);
    });
  }

  it.each(["deny", "forward"] as const)("%s: refused too when the gateway polls the task itself", async (mode) => {
    const sent: unknown[] = [];
    const stub = {
      connections: () => [{ name: "a", capabilities: {}, supports: () => false, tools: new Map(), resources: new Map(), era: "modern", clientCapabilities: {} }],
      connection: () => ({ era: "modern", clientCapabilities: {} }),
      listTools: () => [{ name: "job" }],
      callTool: async () => ({ taskId: "u1", status: "working", createdAt: "x", lastUpdatedAt: "x", ttlMs: null, content: [] }),
      forward: async (_s: string, _m: string, _p: unknown, o: { allowInputRequired?: boolean }) => (sent.push(o.allowInputRequired), ROUND),
      subscribeCapabilities: () => () => {},
    } as unknown as MCPClient;
    const gateway = createGateway(stub, { interactions: mode, extensions: { taskResolveMs: 50 } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await gateway.connect(st);
    const consumer = new Client({ name: "c", version: "1" });
    await consumer.connect(ct);
    closers.push(async () => { await consumer.close(); await gateway.close(); });
    await expect(consumer.callTool({ name: "a.job", arguments: {} })).rejects.toMatchObject({ code: -32003 });
    expect(sent).toEqual([true]);
  });

  it("answer: the gateway's own handlers answer it, as before", async () => {
    const { client, own, asked, request } = await rig(undefined, { ask: "tasks/get", declare: tasks });
    if (!(await sdkSupportsModernTasks(client.connection("a")!.sdk as never))) return; // SDK 2.0.0 never sends it
    const { taskId } = await request("tools/call", { name: "a.job", arguments: {} });
    await request("tasks/get", { taskId });
    expect([own.length, asked.length]).toEqual([1, 0]);
  });
});

describe("the gateway's own skill and event listing requests, answered with a request for input", async () => {
  const EVENTS_EXT = "io.modelcontextprotocol/events";
  const text = "---\nname: k\ndescription: d\n---\nhi";
  const uri = "skill://k/SKILL.md";
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const digest = `sha256:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const skill = { uri, frontmatter: { name: "k", description: "d" }, resources: [{ uri, digest, size: text.length, mimeType: "text/markdown" }] };
  const answers: Record<string, unknown> = {
    "skills/list": { skills: [skill] },
    "skills/get": { skill },
    "resources/read": { contents: [{ uri, text, mimeType: "text/markdown" }] },
    "events/list": { events: [] },
    "events/poll": { polled: true },
  };

  /** An upstream that asks for input on `ask` every time until it gets an answer. */
  async function skillRig(interactions: GatewayOptions["interactions"], ask: string) {
    const up = new MockMCPServer({ tools: [], resources: [{ uri: "note:///r", name: "r", read: () => ({ text: "" }) }] } as never, { era: "modern" });
    const own: unknown[] = [];
    const audit: CallAuditEntry[] = [];
    const transport = () => {
      const t = up.transport() as unknown as { send: (m: { id?: unknown; method?: string; params?: { inputResponses?: unknown } }, o?: unknown) => Promise<void>; onmessage?: (m: unknown) => void };
      const send = t.send.bind(t);
      t.send = async (m, o) => {
        if (!m.method || !answers[m.method]) return send(m, o);
        const result = m.method === ask && !m.params?.inputResponses ? ROUND : { resultType: "complete", ttlMs: 0, cacheScope: "private", ...(answers[m.method] as object) };
        queueMicrotask(() => t.onmessage?.({ jsonrpc: "2.0", id: m.id, result }));
      };
      return t;
    };
    const client = new MCPClient({
      servers: { a: { transport: transport as never } },
      versions: ["2026-07-28"],
      handlers: { elicitation: async (r: unknown) => (own.push(r), { action: "accept", content: {} }) } as never,
      onCall: (e) => void audit.push(e),
    });
    await client.connect();
    (client.connection("a")!.capabilities as { extensions?: Record<string, object> }).extensions = { [SKILLS_EXT]: {}, [EVENTS_EXT]: {} };
    const gateway = createGateway(client, { interactions, extensions: { passthrough: { [EVENTS_EXT]: { methods: ["events/poll"] } } } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await gateway.connect(st);
    const consumer = new Client({ name: "c", version: "1" }, { capabilities: { elicitation: { form: {} }, extensions: { [SKILLS_EXT]: {}, [EVENTS_EXT]: {} } } as never });
    consumer.setRequestHandler("elicitation/create", async () => { throw new Error("the consumer must not be asked"); });
    await consumer.connect(ct);
    closers.push(async () => { await consumer.close(); await gateway.close(); await client.close(); await up.close(); });
    const request = (method: string, params: Record<string, unknown>) => consumer.request({ method, params } as never, loose as never) as Promise<Record<string, unknown>>;
    return { own, audit, request };
  }
  const file = { uri: "skill://a/k/SKILL.md" };

  describe.skipIf(!(await skillsSdkAvailable()))("skills", () => {
    it.each(["deny", "forward"] as const)("%s: refused, and the gateway's own handlers are not asked", async (mode) => {
      for (const [ask, method] of [["skills/get", "skills/get"], ["skills/list", "resources/read"], ["resources/read", "resources/read"]] as const) {
        const { own, audit, request } = await skillRig(mode, ask);
        await expect(request(method, file), `${ask} for ${method}`).rejects.toMatchObject({ code: -32003 });
        expect(own, ask).toEqual([]);
        expect(audit.at(-1), ask).toMatchObject({ kind: "skill", server: "a", outcome: "denied" });
      }
      const list = await skillRig(mode, "skills/list");
      expect((await list.request("skills/list", {})).skills).toEqual([]); // a server whose list fails is left out
      expect(list.own).toEqual([]);
    });

    it("deny: skills of a server that asks nothing are served, with and without caller meta", async () => {
      const { request } = await skillRig("deny", "none");
      for (const extra of [{}, { _meta: { principal: "ann" } }]) {
        expect((await request("skills/list", extra)).skills).toHaveLength(1);
        expect((await request("skills/get", { ...file, ...extra })).skill).toMatchObject(file);
        expect((await request("resources/read", { ...file, ...extra })).contents).toMatchObject([{ text }]);
      }
    });

    it("answer: the gateway's own handlers answer it, as before", async () => {
      const { own, request } = await skillRig(undefined, "resources/read");
      expect((await request("resources/read", file)).contents).toMatchObject([{ text }]);
      expect(own).toHaveLength(1);
    });
  });

  it.each([["deny", 0], ["forward", 0], ["answer", 1]] as const)("%s: the event type listing behind a passed-through events request", async (mode, asked) => {
    const { own, request } = await skillRig(mode, "events/list");
    expect(await request("events/poll", { name: "x" })).toMatchObject({ polled: true }); // the listing only adds header facts
    expect(own).toHaveLength(asked);
  });
});

describe("an upstream call made by a gateway-local tool, answered with a request for input", () => {
  it.each([["deny", 0], ["forward", 0], ["answer", 1]] as const)("%s", async (interactions, answered) => {
    const up = new MockMCPServer(
      { tools: [{ name: "ask", handler: async (_a: unknown, { elicit }: { elicit: (r: object) => Promise<{ action: string }> }) => ({ content: [{ type: "text", text: (await elicit({ message: "ok?", requestedSchema: { type: "object", properties: {} } })).action }] }) }] } as never,
      { era: "modern" },
    );
    const own: unknown[] = [];
    const client = new MCPClient({ servers: { a: { transport: up.transport as never } }, versions: ["2026-07-28"], handlers: { elicitation: async (r: unknown) => (own.push(r), { action: "accept", content: {} }) } as never });
    await client.connect();
    const gateway = createGateway(client, {
      interactions,
      localTools: { list: () => [{ name: "run", inputSchema: { type: "object" } }] as never, call: (_n, _a, ctx) => ctx.callTool("a", "ask", {}) },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await gateway.connect(st);
    const consumer = new Client({ name: "c", version: "1" });
    await consumer.connect(ct);
    closers.push(async () => { await consumer.close(); await gateway.close(); await client.close(); await up.close(); });
    const call = consumer.callTool({ name: "run", arguments: {} });
    if (answered) expect((await call).content).toEqual([{ type: "text", text: "accept" }]);
    else await expect(call).rejects.toThrow(/answered with a request for input/);
    expect(own).toHaveLength(answered);
  });
});
