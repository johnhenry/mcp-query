// What a subscription does with a server that sends rubbish, floods, or changes an event type's schema:
// payload checks, bounded memory, no tight loops, no lost or doubled events. Polling runs on every SDK;
// push needs the SDK's Events runtime (>= 2.6.0).

import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { MCPClient } from "../src/core/client.js";
import { EVENTS_LIST_CHANGED } from "../src/core/eventsExt.js";
import type { EventsOpts, EventSubscription } from "../src/core/events.js";
import type { EventsSdk } from "../src/core/eventsSdk.js";
import type { RequestInterceptor } from "../src/core/interceptors.js";
import { MockMCPServer } from "../src/testing/mockServer.js";
import type { MockEventType } from "../src/testing/mockEvents.js";

const V = "2026-07-28";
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

const NUMBER = { type: "object", required: ["n"], properties: { n: { type: "number" } } };
const type = (over: Partial<MockEventType> = {}): MockEventType => ({ name: "e", delivery: ["poll", "push"], payloadSchema: NUMBER, ...over });

async function setup(t: MockEventType = type(), interceptors: RequestInterceptor[] = []) {
  const server = new MockMCPServer({ events: { types: [t], nextPollMs: 0 } });
  const client = new MCPClient({ servers: { s: { transport: server.transport, versions: [V], maxRetries: 0 } }, interceptors, ...(hasSdk ? { eventsSdk } : {}) });
  closers.push(() => server.close(), () => client.close());
  await client.connect();
  const src = server.events!;
  const open = (o: EventsOpts = {}): EventSubscription => {
    const sub = client.events("s", "e", {}, { pollFloorMs: 0, retry: { baseMs: 10, maxMs: 40 }, ...o });
    closers.push(() => sub.close());
    return sub;
  };
  /** Replace what the server answers to a poll. */
  const answer = (fn: (cursor: unknown, i: number) => unknown) => {
    let i = 0;
    src.poll = ((p: { name: string; cursor?: unknown }) => {
      src.polls.push({ name: p.name, arguments: {}, cursor: p.cursor });
      return { resultType: "complete", ...(fn(p.cursor, i++) as object) };
    }) as never;
  };
  const announce = () => (client.connection("s")!.sdk.transport as { onmessage?: (m: unknown) => void }).onmessage!({ jsonrpc: "2.0", method: EVENTS_LIST_CHANGED });
  return { server, client, src, open, answer, announce };
}
const ns = (sub: EventSubscription) => sub.getSnapshot().events.map((e) => e.data.n);
const live = (sub: EventSubscription) => until(() => sub.getSnapshot().status === "live", "the subscription to be live");
const occurrence = (n: number, over: object = {}) => ({ eventId: `evt_${n}`, name: "e", timestamp: "2026-12-25T00:00:00Z", data: { n }, ...over });

for (const mode of ["poll", "stream"] as const) {
  describe.skipIf(mode === "stream" && !hasSdk)(`payloadSchema, mode "${mode}"`, () => {
    it("keeps an event that does not match from the app and reports it; the ones around it arrive", async () => {
      const { src, open } = await setup();
      const seen: unknown[] = [];
      const rejected: unknown[] = [];
      const sub = open({ mode, onEvent: (e) => seen.push(e.data.n), onRejected: (r) => rejected.push(r) });
      await live(sub);
      src.emit("e", { n: 1 });
      const bad = src.emit("e", { n: "secret-value" });
      src.emit("e", { n: 3 });
      await until(() => seen.length === 2 && rejected.length === 1, "two events and a rejection");
      expect(seen).toEqual([1, 3]);
      expect(rejected).toEqual([{ at: expect.any(Number), eventId: bad.eventId, reason: "schema", message: expect.stringMatching(/number/) }]);
      expect(JSON.stringify(rejected)).not.toContain("secret-value");
      await until(() => sub.getSnapshot().cursor === "c3", "the cursor to pass it");
      expect(sub.getSnapshot()).toMatchObject({ status: "live", delivered: 2, rejected: 1, rejections: rejected });
    });

    it("validatePayload: false delivers it", async () => {
      const { src, open } = await setup();
      const sub = open({ mode, validatePayload: false });
      await live(sub);
      src.emit("e", { n: "x" });
      await until(() => ns(sub).length === 1, "the event");
      expect(sub.getSnapshot().rejected).toBe(0);
    });

    it("checks what the server sent, not what a redactor made of it", async () => {
      const redact: RequestInterceptor = async (op, next) => {
        const res = (await next(op)) as { events?: Array<{ data: object }> };
        if (op.kind !== "event" || op.method === "events/list" || !res.events) return res;
        return { ...res, events: res.events.map((e) => ({ ...e, data: { n: "[redacted]" } })) };
      };
      const { src, open } = await setup(type(), [redact]);
      const sub = open({ mode });
      await live(sub);
      src.emit("e", { n: 1 });
      await until(() => ns(sub).length === 1, "the event");
      expect(ns(sub)).toEqual(["[redacted]"]);
      expect(sub.getSnapshot().rejected).toBe(0);
    });

    it("re-reads the type before rejecting: an event of a newer schema is delivered once", async () => {
      const { server, src, open } = await setup(type({ payloadSchema: { ...NUMBER, additionalProperties: false } }));
      const sub = open({ mode });
      await live(sub);
      server.spec.events!.types = [type({ payloadSchema: { ...NUMBER, properties: { ...NUMBER.properties, extra: {} }, additionalProperties: false } })];
      src.emit("e", { n: 1, extra: true });
      await until(() => ns(sub).length === 1, "the event");
      expect(sub.getSnapshot()).toMatchObject({ delivered: 1, rejected: 0 });
      // A mismatch right after does not cause another listing.
      const lists = src.listCalls;
      src.emit("e", { n: "x" });
      await until(() => sub.getSnapshot().rejected === 1, "the rejection");
      expect(src.listCalls).toBe(lists);
    });

    it("follows list_changed: the new schema applies to the next event", async () => {
      const { client, server, src, open, announce } = await setup();
      const sub = open({ mode });
      await live(sub);
      server.spec.events!.types = [type({ payloadSchema: { type: "object", required: ["m"] } })];
      announce();
      await until(() => client.cache.isStale({ kind: "eventList", server: "s" }) || src.listCalls > 1, "the change to arrive");
      src.emit("e", { n: 1 });
      await until(() => sub.getSnapshot().rejected === 1, "the rejection under the new schema");
      src.emit("e", { m: 1 });
      await until(() => sub.getSnapshot().delivered === 1, "the event of the new schema");
    });

    it("a payloadSchema that cannot be used ends the subscription before anything is consumed", async () => {
      for (const payloadSchema of [{ type: "nonsense" }, { $async: true, type: "object" }, { $ref: "https://example.com/elsewhere.json" }]) {
        const { src, open } = await setup(type({ payloadSchema }));
        const sub = open({ mode });
        await sub.done;
        expect(sub.getSnapshot()).toMatchObject({ status: "error", error: { code: -32026, data: { feature: "payloadSchema" } } });
        expect(sub.getSnapshot().error!.message).toMatch(/validatePayload: false/);
        expect(src.polls.length + src.streams.length).toBe(0);
        await live(open({ mode, validatePayload: false }));
      }
    });
  });
}

describe("payloadSchema across servers", () => {
  it("two servers using the same $id each get their own schema", async () => {
    const $id = "https://example.com/event.json";
    const a = await setup(type({ payloadSchema: { $id, type: "object", required: ["a"] } }));
    const b = await setup(type({ payloadSchema: { $id, type: "object", required: ["b"] } }));
    const [sa, sb] = [a.open(), b.open()];
    await Promise.all([live(sa), live(sb)]);
    a.src.emit("e", { a: 1 });
    b.src.emit("e", { b: 1 });
    await until(() => sa.getSnapshot().delivered === 1 && sb.getSnapshot().delivered === 1, "both events");
    b.src.emit("e", { a: 1 });
    await until(() => sb.getSnapshot().rejected === 1, "b's own schema to reject");
  });
});

describe("a poll server that sends rubbish", () => {
  it("bad entries are rejected one by one; they neither block the cursor nor cost the good ones", async () => {
    const { src, open, answer } = await setup();
    answer((cursor) =>
      cursor === "a"
        ? { events: [null, 7, { eventId: "x" }, occurrence(1, { data: [1] }), occurrence(2), occurrence(3, { name: "other" }), occurrence(4)], cursor: "b", nextPollMs: 0 }
        : { events: [], cursor: "b", nextPollMs: 0 },
    );
    const sub = open({ cursor: "a" });
    await until(() => src.polls.length > 3, "later polls");
    expect(ns(sub)).toEqual([2, 4]);
    expect(sub.getSnapshot()).toMatchObject({ status: "live", cursor: "b", rejected: 5 });
    expect(sub.getSnapshot().rejections.map((r) => [r.reason, r.eventId])).toEqual([
      ["malformed", undefined],
      ["malformed", undefined],
      ["malformed", "x"],
      ["malformed", "evt_1"],
      ["name", "evt_3"],
    ]);
    expect(src.polls.filter((p) => p.cursor === "a")).toHaveLength(1);
  });

  it("an answer that is not a poll result is retried from the same cursor, with backoff", async () => {
    const { src, open, answer } = await setup();
    answer((_c, i) => (i < 3 ? { events: "no", cursor: 5 } : { events: [occurrence(1)], cursor: "b" }));
    const sub = open({ cursor: "a" });
    await until(() => sub.getSnapshot().delivered === 1, "the event");
    expect(src.polls.slice(0, 4).map((p) => p.cursor)).toEqual(["a", "a", "a", "a"]);
  });

  it("gaps and rejections stay bounded; the counters do not", async () => {
    const { open, answer } = await setup();
    answer((_c, i) => ({ events: [occurrence(i, { data: {} })], cursor: `c${i}`, truncated: true, hasMore: i < 250 }));
    const sub = open({ cursor: "a", pollFloorMs: 1, maxBuffer: 5 });
    await until(() => sub.getSnapshot().rejected >= 200, "200 rejections");
    expect(sub.getSnapshot().rejections).toHaveLength(100);
    expect(sub.getSnapshot().gaps).toHaveLength(100);
    expect(sub.getSnapshot().truncated).toBe(true);
  });

  it("truncated on a type without replay is not a gap (spec: clients ignore it)", async () => {
    const { src, open, answer } = await setup();
    answer(() => ({ events: [], cursor: null, truncated: true }));
    const sub = open();
    await until(() => src.polls.length > 2 || sub.getSnapshot().status === "live", "a poll");
    expect(sub.getSnapshot()).toMatchObject({ gaps: [], truncated: false });
  });

  it("neither a huge nextPollMs nor an endless hasMore makes a tight loop", async () => {
    const huge = await setup();
    huge.answer(() => ({ events: [], cursor: "a", nextPollMs: 1e12 }));
    await live(huge.open());
    const stuck = await setup();
    stuck.answer(() => ({ events: [], cursor: "a", hasMore: true }));
    await live(stuck.open({ cursor: "a", pollFloorMs: 60_000 }));
    const moving = await setup();
    moving.answer((_c, i) => ({ events: [], cursor: `c${i}`, hasMore: true }));
    await live(moving.open({ cursor: "a", pollFloorMs: 60_000 }));
    await until(() => moving.src.polls.length > 100, "the drain");
    await tick(150);
    expect(huge.src.polls).toHaveLength(1);
    expect(stuck.src.polls).toHaveLength(1);
    expect(moving.src.polls).toHaveLength(101);
  });
});

describe("schema_changed (spec: re-read the type and resubscribe)", () => {
  const changed = { code: -32026, message: "Unsupported", data: { feature: "payloadSchema", reason: "schema_changed" } };

  it("re-reads the listing and goes on from the same cursor", async () => {
    const { server, src, open } = await setup();
    const sub = open();
    await live(sub);
    src.emit("e", { n: 1 });
    await until(() => ns(sub).length === 1, "the first event");
    server.spec.events!.types = [type({ payloadSchema: { type: "object" } })];
    src.fail(changed);
    sub.refresh();
    src.emit("e", { n: "now a string" });
    await until(() => ns(sub).length === 2, "the event of the new schema");
    expect(sub.getSnapshot()).toMatchObject({ status: "live", gaps: [], rejected: 0 });
  });

  it("starts from now with a gap when the cursor itself is refused, and gives up if that fails too", async () => {
    const { src, open } = await setup();
    const sub = open();
    await live(sub);
    src.fail(changed, 2);
    sub.refresh();
    await until(() => sub.getSnapshot().gaps.length === 1, "the gap");
    expect(sub.getSnapshot().gaps[0]).toMatchObject({ cursor: null, previousCursor: "c0" });
    await until(() => sub.getSnapshot().cursor === "c0", "a fresh cursor");
    src.fail(changed, 3);
    sub.refresh();
    await sub.done;
    expect(sub.getSnapshot()).toMatchObject({ status: "error", error: { code: -32026 } });
  });
});

describe("callbacks and unsubscribe", () => {
  it("onCursor comes after the events it covers", async () => {
    const { src, open } = await setup();
    const log: unknown[] = [];
    const sub = open({ onEvent: (e) => log.push(e.data.n), onCursor: (c) => log.push(c) });
    await live(sub);
    src.emit("e", { n: 1 });
    await until(() => log.length >= 3, "the event and its cursor");
    expect(log).toEqual(["c0", 1, "c1"]);
  });

  it("closing in onEvent stops the batch and does not hand out a cursor past the events not seen", async () => {
    const { src, open } = await setup();
    for (const n of [1, 2, 3]) src.emit("e", { n });
    const seen: unknown[] = [];
    const cursors: unknown[] = [];
    const sub = open({
      cursor: "c0",
      onEvent: (e) => {
        seen.push(e.data.n);
        if (e.data.n === 2) sub.close();
      },
      onCursor: (c) => cursors.push(c),
    });
    await sub.done;
    expect(seen).toEqual([1, 2]);
    expect(cursors).toEqual([]);
  });

  it("an ended subscription lets go of a long-lived abort signal", async () => {
    const { open } = await setup();
    const ac = new AbortController();
    const add = vi.spyOn(ac.signal, "addEventListener");
    const sub = open({ signal: ac.signal });
    await live(sub);
    const { signal } = add.mock.calls[0]![2] as { signal: AbortSignal };
    expect(signal.aborted).toBe(false);
    sub.close();
    expect(signal.aborted).toBe(true);
  });
});

describe.skipIf(!hasSdk)("push", () => {
  it("heartbeats move the cursor of a quiet stream, so a saved one does not go stale", async () => {
    const { server, src, open } = await setup();
    server.spec.events!.heartbeatMs = 50;
    const cursors: unknown[] = [];
    const sub = open({ mode: "stream", onCursor: (c) => cursors.push(c) });
    await live(sub);
    src.emit("something.else", {}); // the position moves, nothing is delivered
    await until(() => sub.getSnapshot().cursor === "c1", "the heartbeat's cursor");
    expect(cursors.at(-1)).toBe("c1");
    expect(sub.getSnapshot().delivered).toBe(0);
  });

  it("the SDK's own server over Streamable HTTP: one event type by poll and by push, payloads checked", async () => {
    const { EventsExtension } = (await import(/* @vite-ignore */ SERVER_EVENTS)) as {
      EventsExtension: new () => { registerEvent(name: string, def: unknown): { emit(e: unknown): Promise<void> } };
    };
    const ext = new EventsExtension();
    const source = ext.registerEvent("e", { emitOnly: true, payloadSchema: z.object({ n: z.number() }) });
    const handler = createMcpHandler(() => new McpServer({ name: "up", version: "1" }, { extensions: [ext] } as never), { legacy: "reject" });
    const transport = () => new StreamableHTTPClientTransport(new URL("http://up.local/mcp"), { fetch: (url, init) => handler.fetch(new Request(url, init)) });
    const client = new MCPClient({ servers: { s: { transport, versions: [V], maxRetries: 0 } }, eventsSdk });
    closers.push(() => handler.close(), () => client.close());
    await client.connect();
    const [described] = await client.listEvents("s");
    const both = (["poll", "stream"] as const).filter((m) => described!.delivery.includes(m === "poll" ? "poll" : "push"));
    expect(both).toEqual(["poll", "stream"]);
    const subs = both.map((mode) => client.events("s", "e", {}, { mode, pollFloorMs: 20, fallbackPollMs: 20 }));
    closers.push(...subs.map((s) => () => s.close()));
    await Promise.all(subs.map(live));
    await source.emit({ data: { n: 1 } });
    await source.emit({ data: { n: 2 } });
    for (const s of subs) s.refresh();
    await until(() => subs.every((s) => s.getSnapshot().delivered === 2), "both subscriptions");
    for (const s of subs) expect(s.getSnapshot()).toMatchObject({ rejected: 0, gaps: [], events: [{ data: { n: 1 } }, { data: { n: 2 } }] });
  });
});
