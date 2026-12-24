// Requests for input that reach the gateway by another way than a listed tool, prompt or resource follow
// `interactions` too: an unlisted resource, a `tasks/*` answer, a passed-through extension method.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { MCPClient, type CallAuditEntry, type MCPClientConfig } from "../src/core/client.js";
import { MockMCPServer } from "../src/testing/mockServer.js";
import { createGateway, type GatewayOptions } from "../src/server/gateway.js";
import { listFilter } from "../src/server/listFilter.js";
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
