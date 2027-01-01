// Push delivery for events (`mode: "stream"`, events/stream) on the MCP SDK's EventsClientExtension,
// which exists from SDK 2.6.0. The parts that need it are skipped below that; what must hold on every
// SDK (default wire unchanged, a missing SDK runtime reported and contained) always runs.

import { afterEach, describe, expect, it } from "vitest";
import * as z from "zod";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { MCPClient, type MCPClientConfig } from "../src/core/client.js";
import { MCPError } from "../src/core/types.js";
import { EVENTS_EXT } from "../src/core/eventsExt.js";
import type { EventsSdk } from "../src/core/eventsSdk.js";
import type { EventsOpts, EventSubscription } from "../src/core/events.js";
import type { Operation, RequestInterceptor } from "../src/core/interceptors.js";
import { MockMCPServer } from "../src/testing/mockServer.js";
import { httpUpstream } from "./support/httpUpstream.js";

const V = "2026-07-28";
const CAPS = "io.modelcontextprotocol/clientCapabilities";
// Through variables: neither subpath exists (or type-checks) on the SDK floor.
const CLIENT_EVENTS = "@modelcontextprotocol/client/ext/events";
const SERVER_EVENTS = "@modelcontextprotocol/server/ext/events";
const eventsSdk = () => import(/* @vite-ignore */ CLIENT_EVENTS) as Promise<EventsSdk>;
const hasSdk = await eventsSdk().then(() => true, () => false);

const closers: Array<() => unknown> = [];
afterEach(async () => {
  while (closers.length) await Promise.resolve(closers.pop()!()).catch(() => {});
});
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await tick(5);
  }
}

const TYPES = [
  {
    name: "incident.created",
    delivery: ["poll", "push"],
    match: (d: Record<string, unknown>, a: Record<string, unknown>) => !a.severity || d.severity === a.severity,
  },
  { name: "cpu.sample", delivery: ["push"], replay: false },
  { name: "deploy.done", delivery: ["poll"] },
];

async function setup(cfg: Partial<MCPClientConfig> & { conn?: Record<string, unknown> } = {}) {
  const { conn, ...rest } = cfg;
  const server = new MockMCPServer({ tools: [{ name: "t", handler: () => ({ content: [] }) }], events: { types: TYPES, nextPollMs: 0 } });
  const client = new MCPClient({ servers: { s: { transport: server.transport, versions: [V], maxRetries: 0, ...conn } }, eventsSdk, ...rest });
  closers.push(() => server.close(), () => client.close());
  await client.connect();
  const open = (name: string, input: Record<string, unknown> = {}, o: EventsOpts = {}): EventSubscription => {
    const sub = client.events("s", name, input, { mode: "stream", retry: { baseMs: 10, maxMs: 40 }, pollFloorMs: 0, ...o });
    closers.push(() => sub.close());
    return sub;
  };
  return { server, client, src: server.events!, open };
}
const live = (sub: EventSubscription) => until(() => sub.getSnapshot().status === "live", "the stream to open");
const ns = (sub: EventSubscription) => sub.getSnapshot().events.map((e) => e.data.n);

describe("without a usable SDK Events runtime (every SDK version)", () => {
  it("default config: no request declares the events extension, and the SDK client is built without it", async () => {
    const up = httpUpstream({ events: [{ name: "e" }] });
    const client = new MCPClient({ servers: { s: { transport: up.transport, versions: [V], maxRetries: 0 } } });
    closers.push(() => up.close(), () => client.close());
    await client.connect();
    expect(client.connection("s")!.eventsExtension).toBeUndefined();
    const declared = up.wire.map((w) => w.params._meta?.[CAPS]).filter(Boolean);
    expect(declared.length).toBeGreaterThan(0);
    for (const caps of declared) expect(caps).toEqual({ extensions: { "io.modelcontextprotocol/tasks": {} } });
  });

  it("a loader that fails leaves the connection and polling alone; only mode 'stream' reports it", async () => {
    const { client, src, open } = await setup({ eventsSdk: () => Promise.reject(new Error("Package subpath './ext/events' is not defined")) });
    expect(client.connection("s")!.state).toBe("ready");
    const poll = open("incident.created", {}, { mode: "poll" });
    await live(poll);
    const push = open("incident.created");
    await push.done;
    const { status, error } = push.getSnapshot();
    expect(status).toBe("error");
    expect(error).toBeInstanceOf(MCPError);
    expect(error!.message).toMatch(/>= 2\.6\.0.*not defined/);
    expect(src.streams).toHaveLength(0);
  });

  it("a loaded module without EventsClientExtension is reported the same way", async () => {
    const { open } = await setup({ eventsSdk: async () => ({}) as EventsSdk });
    const push = open("incident.created");
    await push.done;
    expect(push.getSnapshot().error!.message).toMatch(/no EventsClientExtension/);
  });

  it("an extension the SDK client did not take on ends the subscription instead of retrying forever", async () => {
    class Inert {
      readonly id = EVENTS_EXT;
      readonly supported = false;
      setup() {}
      subscribe(): Promise<never> {
        return Promise.reject(new Error("never bound"));
      }
    }
    const { open } = await setup({ eventsSdk: async () => ({ EventsClientExtension: Inert }) });
    const push = open("incident.created");
    await push.done;
    expect(push.getSnapshot()).toMatchObject({ status: "error" });
    expect(push.getSnapshot().error!.message).toMatch(/did not take the extension/);
  });
});

describe.skipIf(!hasSdk)(`events mode "stream" on the SDK runtime${hasSdk ? "" : " — SKIPPED: needs @modelcontextprotocol/client >= 2.6.0"}`, () => {
  it("delivers pushed events in order, filtered by the arguments, without polling", async () => {
    const { client, src, open } = await setup();
    const seen: unknown[] = [];
    const cursors: Array<string | null> = [];
    const sub = open("incident.created", { severity: "P1" }, { onEvent: (e) => seen.push(e.data.n), onCursor: (c) => cursors.push(c) });
    await live(sub);
    expect(src.streams[0]).toMatchObject({ name: "incident.created", arguments: { severity: "P1" }, cursor: null, open: true });
    expect(src.streams[0]!.clientExtensions).toHaveProperty([EVENTS_EXT]);
    src.emit("incident.created", { n: 1, severity: "P1" });
    src.emit("incident.created", { n: 2, severity: "P3" });
    src.emit("incident.created", { n: 3, severity: "P1" }, { eventId: "dup" });
    src.emit("incident.created", { n: 3, severity: "P1" }, { eventId: "dup" });
    src.emit("incident.created", { n: 4, severity: "P1" });
    await until(() => seen.length === 3, "three events");
    await tick(30);
    expect(seen).toEqual([1, 3, 4]);
    expect(sub.getSnapshot()).toMatchObject({ status: "live", delivered: 3, cursor: "c5", gaps: [], truncated: false });
    expect(cursors.at(-1)).toBe("c5");
    expect(src.polls).toHaveLength(0);
    // Polling next to it still runs on mcp-query's own driver.
    const poll = client.events("s", "incident.created", {}, { cursor: "c0", pollFloorMs: 0 });
    closers.push(() => poll.close());
    await until(() => poll.getSnapshot().delivered === 4, "the poll subscription");
  });

  it("resumes from a cursor, and reports a truncated history as a gap", async () => {
    const { src, open } = await setup();
    for (const n of [1, 2, 3]) src.emit("incident.created", { n });
    const a = open("incident.created", {}, { cursor: "c1" });
    await until(() => ns(a).length === 2, "the replay");
    expect(ns(a)).toEqual([2, 3]);
    expect(a.getSnapshot().gaps).toEqual([]);
    src.truncate(1);
    const gaps: unknown[] = [];
    const b = open("incident.created", {}, { cursor: "c0", onGap: (g) => gaps.push(g) });
    await until(() => ns(b).length === 1, "what is left");
    expect(ns(b)).toEqual([3]);
    expect(gaps).toEqual([expect.objectContaining({ previousCursor: "c0", cursor: "c2", reason: "truncated" })]);
    expect(b.getSnapshot().truncated).toBe(true);
  });

  it("a stream the server closes is reopened from the cursor, with nothing lost or repeated", async () => {
    const { src, open } = await setup();
    const sub = open("incident.created");
    await live(sub);
    src.emit("incident.created", { n: 1 });
    await until(() => ns(sub).length === 1, "the first event");
    src.endStreams();
    src.emit("incident.created", { n: 2 });
    await until(() => ns(sub).length === 2, "the event from in between");
    expect(ns(sub)).toEqual([1, 2]);
    expect(src.streams.at(-1)!.cursor).toBe("c1");
  });

  it("survives a reconnect (a new SDK client) by resubscribing from the last cursor", async () => {
    const { client, src, open } = await setup({ conn: { maxRetries: 5, retryDelay: () => 60 } });
    const replay = open("incident.created");
    const noReplay = open("cpu.sample");
    await Promise.all([live(replay), live(noReplay)]);
    src.emit("incident.created", { n: 1 });
    src.emit("cpu.sample", { n: 10 });
    await until(() => ns(replay).length === 1 && ns(noReplay).length === 1, "the first events");
    const before = client.connection("s")!.sdk;
    await before.close();
    src.emit("incident.created", { n: 2 });
    src.emit("cpu.sample", { n: 11 });
    await until(() => ns(replay).length === 2, "the missed event");
    await until(() => noReplay.getSnapshot().gaps.length === 1, "the gap of the type without replay");
    expect(client.connection("s")!.sdk).not.toBe(before);
    expect(ns(replay)).toEqual([1, 2]);
    expect(replay.getSnapshot()).toMatchObject({ status: "live", gaps: [] });
    // cpu.sample has no cursor to resume from: n=11 is gone, and the subscription says so.
    expect(ns(noReplay)).toEqual([10]);
    expect(noReplay.getSnapshot().gaps[0]).toMatchObject({ previousCursor: null, cursor: null });
  });

  it("a server termination and a type without push are terminal, with the code", async () => {
    const { src, open } = await setup();
    const sub = open("incident.created");
    await live(sub);
    src.terminate({ code: -32024, message: "access revoked" });
    await sub.done;
    expect(sub.getSnapshot()).toMatchObject({ status: "error", error: { code: -32024 } });

    const pollOnly = open("deploy.done");
    await pollOnly.done;
    expect(pollOnly.getSnapshot().error).toMatchObject({ code: -32026, data: { feature: "deliveryMode", value: "push" } });
    expect(pollOnly.getSnapshot().error!.message).toMatch(/use mode "poll"/);

    const unknown = open("nope");
    await unknown.done;
    expect(unknown.getSnapshot().error!.code).toBe(-32023);
  });

  it("close() and an aborted signal end the stream on the server, also while it is opening", async () => {
    const { src, open } = await setup();
    const a = open("incident.created");
    await live(a);
    a.close();
    await a.done;
    await until(() => !src.streams[0]!.open, "the server to see the close");
    const ac = new AbortController();
    const b = open("incident.created", {}, { signal: ac.signal });
    await until(() => src.streams.length === 2, "the request");
    ac.abort();
    await b.done;
    expect(b.getSnapshot().status).toBe("closed");
    await until(() => !src.streams[1]!.open, "the server to see the abort");
    src.emit("incident.created", { n: 1 });
    await tick(30);
    expect(ns(a)).toEqual([]);
    expect(ns(b)).toEqual([]);
  });

  it("opening and every pushed event run through the interceptor chain: seen, rewritten, redacted", async () => {
    const ops: Array<Pick<Operation, "kind" | "method" | "target">> = [];
    const tap: RequestInterceptor = async (op, next) => {
      if (op.kind !== "event") return next(op);
      ops.push({ kind: op.kind, method: op.method, target: op.target });
      if (op.method === "events/stream") return next({ ...op, args: { severity: "P1" } });
      const res = (await next(op)) as { events?: Array<{ data: Record<string, unknown> }> };
      if (op.method !== "notifications/events/event") return res;
      return { ...res, events: res.events!.map((e) => ({ ...e, data: { ...e.data, secret: "[redacted]" } })) };
    };
    const { src, open } = await setup({ interceptors: [tap] });
    const sub = open("incident.created");
    await live(sub);
    src.emit("incident.created", { n: 1, severity: "P3", secret: "a" });
    src.emit("incident.created", { n: 2, severity: "P1", secret: "b" });
    await until(() => ns(sub).length === 1, "the event");
    expect(sub.getSnapshot().events[0]!.data).toEqual({ n: 2, severity: "P1", secret: "[redacted]" });
    expect(ops.map((o) => o.method)).toEqual(["events/list", "events/stream", "notifications/events/event"]);
    expect(ops[2]!.target).toBe("incident.created");
  });

  it("an interceptor that denies an event ends the subscription; one that fails transiently gets the event again", async () => {
    let mode: "ok" | "flaky" | "deny" = "flaky";
    let tries = 0;
    const guard: RequestInterceptor = async (op, next) => {
      if (op.method === "notifications/events/event") {
        tries++;
        if (mode === "deny") throw new MCPError("protocol", "denied", "s", -32003);
        if (mode === "flaky") {
          mode = "ok";
          throw new Error("policy service unavailable");
        }
      }
      return next(op);
    };
    const { src, open } = await setup({ interceptors: [guard] });
    const sub = open("incident.created");
    await live(sub);
    src.emit("incident.created", { n: 1 });
    await until(() => ns(sub).length === 1, "the replayed event");
    expect(tries).toBe(2);
    expect(ns(sub)).toEqual([1]);
    mode = "deny";
    src.emit("incident.created", { n: 2 });
    await sub.done;
    expect(sub.getSnapshot()).toMatchObject({ status: "error", error: { code: -32003 } });
    expect(ns(sub)).toEqual([1]); // the refused event never reached the app
    expect(sub.getSnapshot().cursor).toBe("c1");
    await until(() => src.streams.every((s) => !s.open), "every stream to be closed");
  });

  it("an open stream keeps a lazy connection awake; closing it lets the connection idle out", async () => {
    const { client, src, open } = await setup({ conn: { lazy: true, idleMs: 40 } });
    const sub = open("cpu.sample");
    await live(sub);
    await tick(150);
    expect(client.connection("s")!.state).toBe("ready");
    src.emit("cpu.sample", { n: 1 });
    await until(() => ns(sub).length === 1, "an event after the idle window");
    expect(src.streams).toHaveLength(1);
    sub.close();
    await until(() => client.connection("s")!.state === "idle", "idle eviction");
  });

  it("the extension may also be declared by hand in `extensions` (the SDK alone would refuse the duplicate)", async () => {
    const { src, open } = await setup({ extensions: { [EVENTS_EXT]: {}, "com.example/x": { a: 1 } } });
    const sub = open("incident.created");
    await live(sub);
    expect(src.streams[0]!.clientExtensions).toMatchObject({ [EVENTS_EXT]: {}, "com.example/x": { a: 1 } });
  });

  it("works against the SDK's own EventsExtension server over Streamable HTTP, with the routing headers", async () => {
    const { EventsExtension } = (await import(/* @vite-ignore */ SERVER_EVENTS)) as {
      EventsExtension: new () => { registerEvent(name: string, def: unknown): { emit(e: unknown): Promise<void> } };
    };
    const ext = new EventsExtension();
    const incidents = ext.registerEvent("incident.created", {
      emitOnly: true,
      inputSchema: z.object({ region: z.string().optional().meta({ "x-mcp-header": "Region" }) }),
      payloadSchema: z.object({ n: z.number() }),
    });
    const handler = createMcpHandler(() => new McpServer({ name: "up", version: "1" }, { extensions: [ext] } as never), { legacy: "reject" });
    const seen: Request[] = [];
    const transport = () =>
      new StreamableHTTPClientTransport(new URL("http://up.local/mcp"), {
        fetch: (url, init) => {
          const req = new Request(url, init);
          seen.push(req);
          return handler.fetch(req);
        },
      });
    const client = new MCPClient({ servers: { s: { transport, versions: [V], maxRetries: 0 } }, eventsSdk });
    closers.push(() => handler.close(), () => client.close());
    await client.connect();
    const sub = client.events("s", "incident.created", { region: "eu-1" }, { mode: "stream" });
    closers.push(() => sub.close());
    await live(sub);
    await incidents.emit({ data: { n: 1 } });
    await incidents.emit({ data: { n: 2 } });
    await until(() => ns(sub).length === 2, "the SDK server's events");
    expect(ns(sub)).toEqual([1, 2]);
    const stream = seen.find((r) => r.headers.get("mcp-method") === "events/stream")!;
    expect(stream.headers.get("mcp-name")).toBe("incident.created");
    expect(stream.headers.get("mcp-param-region")).toBe("eu-1");
  });
});

describe.skipIf(!hasSdk)("how a stream ends, and the interceptor chain", () => {
  it("the server's error text passes the interceptors; one that keeps the error leaves its code", async () => {
    let mode: "redact" | "swallow" = "redact";
    const guard: RequestInterceptor = async (op, next) => {
      try {
        return await next(op);
      } catch (e) {
        if (op.method !== "notifications/events/terminated") throw e;
        if (mode === "swallow") return { events: [] };
        const { message, code } = e as { message: string; code: number };
        throw Object.assign(new Error(message.replace(/sk-\w+/, "***")), { code });
      }
    };
    const { src, open } = await setup({ interceptors: [guard] });
    const end = async () => {
      const sub = open("incident.created");
      await live(sub);
      src.terminate({ code: -32024, message: "revoked: sk-abc", data: { key: "sk-abc" } });
      await sub.done;
      return sub.getSnapshot();
    };
    const first = await end();
    expect(first).toMatchObject({ status: "error", error: { code: -32024, message: "revoked: ***" } });
    mode = "swallow";
    const second = await end();
    expect(second).toMatchObject({ status: "error", error: { code: -32024 } });
    for (const { error } of [first, second]) expect(JSON.stringify([error!.message, error!.stack, error!.data])).not.toContain("sk-abc");
  });
});
