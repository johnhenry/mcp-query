// What a subscription does with a server that sends rubbish, floods, or changes an event type's schema:
// bounded memory, no tight loops, no lost or doubled events. Polling runs on every SDK;
// push needs the SDK's Events runtime (>= 2.6.0).

import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { MCPClient } from "../src/core/client.js";
import type { EventsOpts, EventSubscription } from "../src/core/events.js";
import type { EventsSdk } from "../src/core/eventsSdk.js";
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

async function setup(t: MockEventType = type()) {
  const server = new MockMCPServer({ events: { types: [t], nextPollMs: 0 } });
  const client = new MCPClient({ servers: { s: { transport: server.transport, versions: [V], maxRetries: 0 } }, ...(hasSdk ? { eventsSdk } : {}) });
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
  return { server, client, src, open, answer };
}
const ns = (sub: EventSubscription) => sub.getSnapshot().events.map((e) => e.data.n);
const live = (sub: EventSubscription) => until(() => sub.getSnapshot().status === "live", "the subscription to be live");
const occurrence = (n: number, over: object = {}) => ({ eventId: `evt_${n}`, name: "e", timestamp: "2026-12-25T00:00:00Z", data: { n }, ...over });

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
    expect(ns(sub)).toEqual([2, 3, 4]);
    expect(sub.getSnapshot()).toMatchObject({ status: "live", cursor: "b", rejected: 4 });
    expect(sub.getSnapshot().rejections.map((r) => [r.message, r.eventId])).toEqual([
      ["not an object", undefined],
      ["not an object", undefined],
      ["missing or of the wrong type: name, timestamp, data", "x"],
      ["missing or of the wrong type: data", "evt_1"],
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

  it("a rejection says nothing the server sent but the id, and a repeated one counts once", async () => {
    const { src, open, answer } = await setup();
    const bad = occurrence(1, { timestamp: 5, _meta: "secret-meta", data: ["secret-value"], "secret-key": { a: 1 } });
    answer(() => ({ events: [bad], cursor: "a", nextPollMs: 0 }));
    const got: unknown[] = [];
    const sub = open({ cursor: "a", onRejected: (r) => got.push(r) });
    await until(() => src.polls.length > 5, "several polls");
    expect(got).toEqual([{ at: expect.any(Number), eventId: "evt_1", reason: "malformed", message: "missing or of the wrong type: timestamp, data, _meta" }]);
    expect(sub.getSnapshot().rejected).toBe(1);
  });

  it("data that does not follow payloadSchema, or an unusable payloadSchema, is delivered as it is", async () => {
    for (const payloadSchema of [NUMBER, { type: "nonsense" }, { $schema: "http://json-schema.org/draft-04/schema#" }]) {
      const { src, open } = await setup(type({ payloadSchema }));
      const sub = open();
      await live(sub);
      src.emit("e", { n: "x" });
      await until(() => ns(sub).length === 1, "the event");
      expect(sub.getSnapshot().rejected).toBe(0);
    }
  });

  it("gaps and rejections stay bounded; the counters do not", async () => {
    const { open, answer } = await setup();
    answer((_c, i) => ({ events: [occurrence(i, { data: "x" })], cursor: `c${i}`, truncated: true, hasMore: i < 250 }));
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

  it("closing in onEvent for the last event of a batch still hands out its cursor: taking one event at a time gets on", async () => {
    const { src, open } = await setup();
    for (const n of [1, 2, 3]) src.emit("e", { n });
    let cursor: string | null = "c0";
    const seen: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const sub = open({
        cursor,
        maxEvents: 1,
        onEvent: (e) => {
          seen.push(e.data.n);
          sub.close();
        },
        onCursor: (c) => (cursor = c),
      });
      await sub.done;
    }
    expect(seen).toEqual([1, 2, 3]);
    expect(cursor).toBe("c3");
  });

  /** One poll with these contents; returns what the callbacks were told, up to the end of the subscription. */
  async function oneBatch(batch: object, closeOn: "listener" | "gap" | "event" | "rejected" | "throw") {
    const { src, open, answer } = await setup();
    answer((cursor) => (cursor === "a" ? { cursor: "b", nextPollMs: 0, ...batch } : { events: [], cursor: "b", nextPollMs: 0 }));
    const log: string[] = [];
    const told = (what: string, on: string) => {
      log.push(what);
      if (closeOn === on) sub.close();
    };
    const sub: EventSubscription = open({
      cursor: "a",
      onGap: () => told("gap", "gap"),
      onEvent: (e) => told(`event ${e.data.n}`, "event"),
      onRejected: (r) => told(`rejected ${r.eventId}`, "rejected"),
      onCursor: (c) => {
        log.push(`cursor ${c}`);
        if (closeOn === "throw") throw new Error("disk full");
      },
    });
    if (closeOn === "listener") sub.subscribe(() => sub.getSnapshot().status === "live" && sub.close());
    if (closeOn === "throw") await until(() => src.polls.length > 3, "later polls");
    else await sub.done;
    await tick();
    return { log, snapshot: sub.getSnapshot() };
  }
  const bad = (n: number) => occurrence(n, { data: [] });

  it("a listener that closes on a batch without events gets no cursor that hides the gap or the rejections", async () => {
    const gap = await oneBatch({ events: [], truncated: true }, "listener");
    expect(gap.log).toEqual([]);
    expect(gap.snapshot).toMatchObject({ status: "closed", cursor: "b", gaps: [{ previousCursor: "a", cursor: "b" }] });
    expect((await oneBatch({ events: [bad(1)] }, "listener")).log).toEqual([]);
    expect((await oneBatch({ events: [occurrence(1)], truncated: true }, "listener")).log).toEqual([]);
  });

  it("closing in the last event's onEvent still reports the malformed entries of the batch, then the cursor", async () => {
    const { log } = await oneBatch({ events: [bad(1), occurrence(2), bad(3)], truncated: true }, "event");
    expect(log).toEqual(["gap", "event 2", "rejected evt_1", "rejected evt_3", "cursor b"]);
  });

  it("closing before the last event reports neither the rejections nor the cursor", async () => {
    expect((await oneBatch({ events: [occurrence(1), bad(2), occurrence(3)] }, "event")).log).toEqual(["event 1"]);
    expect((await oneBatch({ events: [occurrence(1), bad(2)], truncated: true }, "gap")).log).toEqual(["gap"]);
  });

  it("closing in onGap or onRejected with no event left finishes the batch, so resuming does not repeat it for good", async () => {
    expect((await oneBatch({ events: [bad(1)], truncated: true }, "gap")).log).toEqual(["gap", "rejected evt_1", "cursor b"]);
    expect((await oneBatch({ events: [bad(1), bad(2)] }, "rejected")).log).toEqual(["rejected evt_1", "rejected evt_2", "cursor b"]);
  });

  it("an onCursor that throws is not called again for the same cursor", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    closers.push(() => error.mockRestore());
    expect((await oneBatch({ events: [occurrence(1)] }, "throw")).log).toEqual(["event 1", "cursor b"]);
    expect(error).toHaveBeenCalledTimes(1);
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

describe("opened during a reconnect", () => {
  /** A connection that is down until `up()`: every reconnect attempt before that fails. */
  async function dropped(maxRetries = 1000) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {}); // one line per failed attempt
    closers.push(() => warn.mockRestore());
    const server = new MockMCPServer({ events: { types: [type()], nextPollMs: 0 } });
    let down = false;
    const transport = (...a: unknown[]) => {
      if (down) throw new Error("connection refused");
      return (server.transport as (...a: unknown[]) => ReturnType<typeof server.transport>)(...a);
    };
    const client = new MCPClient({
      servers: { s: { transport: transport as typeof server.transport, versions: [V], maxRetries, retryDelay: () => 10 } },
      ...(hasSdk ? { eventsSdk } : {}),
    });
    closers.push(() => server.close(), () => client.close());
    await client.connect();
    const open = (o: EventsOpts = {}) => {
      const sub = client.events("s", "e", {}, { pollFloorMs: 0, retry: { baseMs: 10, maxMs: 40 }, ...o });
      closers.push(() => sub.close());
      return sub;
    };
    down = true;
    await client.connection("s")!.sdk.close();
    expect(client.serverState("s")).toBe("reconnecting");
    return { client, src: server.events!, open, up: () => (down = false) };
  }

  for (const mode of ["poll", ...(hasSdk ? ["stream"] : [])] as Array<"poll" | "stream">) {
    it(`${mode}: waits for the connection, then resumes from its cursor`, async () => {
      const { src, open, up } = await dropped();
      for (const n of [1, 2]) src.emit("e", { n });
      const statuses = new Set<string>();
      const early = open({ mode, cursor: "c0" }); // the old, closed SDK client is still in place
      early.subscribe(() => statuses.add(early.getSnapshot().status));
      await tick(60);
      const late = open({ mode, cursor: "c1" }); // after failed attempts: a new client that is not connected
      await tick(60);
      expect([early, late].map((s) => s.getSnapshot())).toMatchObject([
        { status: "reconnecting", cursor: "c0", error: { kind: "transport" } },
        { status: "reconnecting", cursor: "c1", error: { kind: "transport" } },
      ]);
      up();
      await until(() => early.getSnapshot().delivered === 2 && late.getSnapshot().delivered === 1, "the events");
      expect([ns(early), ns(late)]).toEqual([[1, 2], [2]]);
      expect(early.getSnapshot()).toMatchObject({ status: "live", gaps: [], error: undefined });
      expect(statuses).toEqual(new Set(["reconnecting", "live"]));
    });
  }

  it("a connection that drops while the event type is being looked up is waited for as well", async () => {
    const { client, src, open, up } = await dropped();
    up();
    await until(() => client.serverState("s") !== "reconnecting", "the first reconnect");
    src.emit("e", { n: 1 });
    const sub = open({ cursor: "c0" });
    await client.connection("s")!.sdk.close();
    await until(() => sub.getSnapshot().delivered === 1, "the event");
    expect(ns(sub)).toEqual([1]);
  });

  it("close() ends the wait; an answer after the reconnect is still final", async () => {
    const { client, open, up } = await dropped();
    const closed = open();
    const unknown = client.events("s", "nope", {}, { retry: { baseMs: 10, maxMs: 40 } });
    closers.push(() => unknown.close());
    await until(() => closed.getSnapshot().status === "reconnecting", "the wait");
    closed.close();
    await closed.done;
    expect(closed.getSnapshot().status).toBe("closed");
    up();
    await unknown.done;
    expect(unknown.getSnapshot()).toMatchObject({ status: "error", error: { code: -32023 } });
  });

  it("ends when the connection gives up", async () => {
    const { client, open } = await dropped(3);
    const sub = open();
    await sub.done;
    expect(client.serverState("s")).toBe("failed");
    expect(sub.getSnapshot().status).toBe("error");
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

  it("the SDK's own server over Streamable HTTP: one event type by poll and by push", async () => {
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
