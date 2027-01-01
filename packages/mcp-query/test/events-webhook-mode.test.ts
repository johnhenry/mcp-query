// `mode: "webhook"` (events/subscribe) end to end: mcp-query's client and receiver against the SDK's own Events server,
// whose signed POSTs go straight into the handler. Needs the SDK's Events runtime (>= 2.6.0); the refusals run everywhere.
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import * as z from "zod";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { MCPClient, type MCPClientConfig } from "../src/core/client.js";
import { createEventWebhookHandler } from "../src/server/eventsWebhook.js";
import type { EventsSdk } from "../src/core/eventsSdk.js";
import type { EventsOpts, EventSubscription } from "../src/core/events.js";
import type { RequestInterceptor } from "../src/core/interceptors.js";

const V = "2026-07-28";
const CLIENT_EVENTS = "@modelcontextprotocol/client/ext/events";
const SERVER_EVENTS = "@modelcontextprotocol/server/ext/events";
const eventsSdk = () => import(/* @vite-ignore */ CLIENT_EVENTS) as Promise<EventsSdk>;
const hasSdk = await eventsSdk().then(() => true, () => false);

const closers: Array<() => unknown> = [];
afterEach(async () => {
  while (closers.length) await Promise.resolve(closers.pop()!()).catch(() => {});
});
async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const URL_ = "https://hooks.example.com/mcp";
interface Post { headers: Record<string, string>; body: string; status: number }

async function setup(cfg: Partial<MCPClientConfig> = {}) {
  const { EventsExtension } = (await import(/* @vite-ignore */ SERVER_EVENTS)) as {
    EventsExtension: new (o: unknown) => { registerEvent(name: string, def: unknown): { emit(e: unknown): Promise<void> } };
  };
  const posts: Post[] = [];
  let receive: (r: Request) => Promise<Response> = async () => new Response(null, { status: 503 });
  const ext = new EventsExtension({
    webhookTtlMs: 60_000,
    webhookRetryDelaysMs: [10, 20, 40],
    trustedOrigins: ["https://hooks.example.com"],
    getPrincipal: () => "alice",
    webhookSender: async (r: { url: string; headers: Record<string, string>; body: string }) => {
      const res = await receive(new Request(r.url, { method: "POST", headers: r.headers, body: r.body }));
      posts.push({ headers: r.headers, body: r.body, status: res.status });
      return { status: res.status, body: await res.text() };
    },
  });
  const incidents = ext.registerEvent("incident.created", { emitOnly: true, inputSchema: z.object({ sev: z.string().optional() }), payloadSchema: z.looseObject({ n: z.number() }) });
  const handler = createMcpHandler(() => new McpServer({ name: "up", version: "1" }, { extensions: [ext] } as never), { legacy: "reject" });
  const wire: Array<{ method: string; params: any }> = [];
  const transport = () =>
    new StreamableHTTPClientTransport(new URL("http://up.local/mcp"), {
      fetch: async (url, init) => {
        const req = new Request(url, init);
        if (req.method === "POST") wire.push(JSON.parse(await req.clone().text()));
        return handler.fetch(req);
      },
    });
  const client = new MCPClient({ servers: { s: { transport, versions: [V], maxRetries: 3, retryDelay: () => 5, eventsWebhook: { url: URL_ } } }, eventsSdk, ...cfg });
  closers.push(() => handler.close(), () => client.close());
  await client.connect();
  const hook = createEventWebhookHandler(client, "s");
  receive = hook;
  const open = (o: EventsOpts = {}, input: Record<string, unknown> = {}): EventSubscription => {
    const sub = client.events("s", "incident.created", input, { mode: "webhook", retry: { baseMs: 10, maxMs: 40 }, ...o });
    closers.push(() => sub.close());
    return sub;
  };
  return { client, incidents, posts, wire, hook, open };
}
const ns = (sub: EventSubscription) => sub.getSnapshot().events.map((e) => e.data.n);

describe('events mode "webhook": what is refused (every SDK version)', () => {
  const transport = () => new StreamableHTTPClientTransport(new URL("http://up.local/mcp"));
  it("needs eventsSdk and the connection's eventsWebhook, and says which is missing", () => {
    const bare = new MCPClient({ servers: { s: { transport, lazy: true, eventsWebhook: { url: URL_ } } } });
    expect(() => bare.events("s", "e", {}, { mode: "webhook" })).toThrow(/events mode "webhook" \(events\/subscribe\).*eventsSdk/);
    const noUrl = new MCPClient({ servers: { s: { transport, lazy: true } }, eventsSdk });
    expect(() => noUrl.events("s", "e", {}, { mode: "webhook" })).toThrow(/eventsWebhook: \{ url \}/);
    expect(() => createEventWebhookHandler(noUrl, "s")).toThrow(/eventsWebhook/);
    expect(() => createEventWebhookHandler(noUrl, "nope")).toThrow(/unknown server/);
  });
  it("the handler answers 503 while the connection has no Events runtime, so the server retries", async () => {
    const c = new MCPClient({ servers: { s: { transport, lazy: true, eventsWebhook: { url: URL_ } } } });
    expect((await createEventWebhookHandler(c, "s")(new Request(URL_, { method: "POST", body: "{}" }))).status).toBe(503);
  });
});

describe.skipIf(!hasSdk)('events mode "webhook" on the SDK runtime', () => {
  it("subscribes, answers the verification challenge, and delivers signed events in order", async () => {
    const { incidents, posts, wire, open } = await setup();
    const sub = open({}, { sev: "P1" });
    await until(() => sub.getSnapshot().status === "live", "the subscription");
    await incidents.emit({ data: { n: 1 } });
    await until(() => ns(sub).length === 1, "the first event"); // each event is a POST of its own: two at once may overtake each other
    await incidents.emit({ data: { n: 2 } });
    await until(() => ns(sub).length === 2, "both events");
    expect(ns(sub)).toEqual([1, 2]);
    expect(JSON.parse(posts[0]!.body)).toMatchObject({ type: "verification" });
    expect(posts.every((p) => p.status === 200 || p.status === 202 || p.status === 204)).toBe(true);
    const req = wire.find((w) => w.method === "events/subscribe")!;
    expect(req.params).toMatchObject({ name: "incident.created", arguments: { sev: "P1" }, delivery: { mode: "webhook", url: URL_ } });
    expect(req.params.delivery.secret).toMatch(/^whsec_/);
    expect(wire.some((w) => w.method === "events/poll" || w.method === "events/stream")).toBe(false);
    sub.close();
    await until(() => wire.some((w) => w.method === "events/unsubscribe"), "the unsubscribe");
  });

  it("a POST that is not the server's (bad signature) is refused and delivers nothing", async () => {
    const { incidents, posts, hook, open } = await setup();
    const sub = open();
    await until(() => sub.getSnapshot().status === "live", "the subscription");
    await incidents.emit({ data: { n: 1 } });
    await until(() => ns(sub).length === 1, "the event");
    const real = posts.at(-1)!;
    const forged = await hook(new Request(URL_, { method: "POST", headers: { ...real.headers, "webhook-id": "msg_other" }, body: real.body.replace('"n":1', '"n":9') }));
    expect(forged.status).toBe(401);
    expect(ns(sub)).toEqual([1]);
  });

  it("subscribing and every delivered event run through the interceptor chain", async () => {
    const seen: string[] = [];
    const mask: RequestInterceptor = async (op, next) => {
      if (op.kind === "event") seen.push(`${op.method} ${op.target}`);
      const r = (await next(op)) as { events?: Array<{ data: Record<string, unknown> }> };
      return op.method === "notifications/events/event" ? { ...r, events: r.events!.map((e) => ({ ...e, data: { ...e.data, secret: "***" } })) } : r;
    };
    const { incidents, open } = await setup({ interceptors: [mask] });
    const sub = open();
    await until(() => sub.getSnapshot().status === "live", "the subscription");
    await incidents.emit({ data: { n: 1, secret: "s3" } });
    await until(() => ns(sub).length === 1, "the event");
    expect(sub.getSnapshot().events[0]!.data.secret).toBe("***");
    expect(seen).toEqual(["events/list events", "events/subscribe incident.created", "notifications/events/event incident.created"]);
  });

  /** What a redactor of an app's own does: results and errors, whatever the operation. */
  const scrub = (v: unknown) => JSON.parse(JSON.stringify(v ?? null).replaceAll("sk-secret", "***")) as unknown;
  const redacting: RequestInterceptor = async (op, next) => {
    try {
      return scrub(await next(op));
    } catch (e) {
      const { message, code, data } = e as { message: string; code?: number; data?: unknown };
      throw Object.assign(new Error(scrub(message) as string), { code, data: scrub(data) });
    }
  };

  it("the error of a signed `terminated` POST reaches the app only as the interceptor chain let it through", async () => {
    const methods: string[] = [];
    const { incidents, posts, wire, hook, open } = await setup({ interceptors: [(op, next) => (methods.push(op.method ?? ""), next(op)), redacting] });
    const sub = open();
    await until(() => sub.getSnapshot().status === "live", "the subscription");
    await incidents.emit({ data: { n: 1 } });
    await until(() => ns(sub).length === 1, "the event");
    const secret = wire.find((w) => w.method === "events/subscribe")!.params.delivery.secret as string;
    const body = JSON.stringify({ type: "terminated", error: { code: -32024, message: "revoked for sk-secret", data: { key: "sk-secret" } } });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = `v1,${createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64")).update(`msg_end.${ts}.${body}`).digest("base64")}`;
    const res = await hook(new Request(URL_, { method: "POST", headers: { ...posts.at(-1)!.headers, "webhook-id": "msg_end", "webhook-timestamp": ts, "webhook-signature": signature }, body }));
    expect(res.ok).toBe(true);
    await sub.done;
    const { status, error } = sub.getSnapshot();
    expect({ status, code: error?.code, message: error?.message, data: error?.data }).toEqual({ status: "error", code: -32024, message: "revoked for ***", data: { key: "***" } });
    expect(error?.stack ?? "").not.toContain("sk-secret");
    expect(methods.at(-1)).toBe("notifications/events/terminated");
  });

  it("deliveryStatus is shown as the chain let it through, and not at all when that refuses", async () => {
    let refuse = false;
    const real = await eventsSdk();
    let health: { active: boolean; lastError: string } | undefined = { active: false, lastError: "401 for sk-secret" };
    class Reporting extends real.EventsClientExtension {
      override async subscribe(o: never) {
        const sub = await super.subscribe(o);
        Object.defineProperty(sub, "deliveryStatus", { get: () => health, configurable: true });
        return sub;
      }
    }
    const deny: RequestInterceptor = (op, next) => (refuse && op.method === "notifications/events/delivery_status" ? Promise.reject(new Error("no")) : next(op));
    const { open } = await setup({ eventsSdk: async () => ({ ...real, EventsClientExtension: Reporting }) as never, interceptors: [deny, redacting] });
    const sub = open();
    await until(() => sub.getSnapshot().deliveryStatus !== undefined, "the status");
    expect(sub.getSnapshot().deliveryStatus).toEqual({ active: false, lastError: "401 for ***" });
    refuse = true;
    health = { active: false, lastError: "500 for sk-secret" };
    await until(() => sub.getSnapshot().deliveryStatus === undefined, "the refused status to be gone");
    expect(sub.getSnapshot().status).toBe("live");
  });

  it("survives a reconnect: the handler follows the new SDK client and delivery goes on", async () => {
    const { client, incidents, wire, open } = await setup();
    const sub = open();
    await until(() => sub.getSnapshot().status === "live", "the subscription");
    await incidents.emit({ data: { n: 1 } });
    await until(() => ns(sub).length === 1, "the first event");
    await client.connection("s")!.sdk.close();
    await until(() => wire.filter((w) => w.method === "events/subscribe").length === 2 && sub.getSnapshot().status === "live", "the resubscribe");
    await incidents.emit({ data: { n: 2 } });
    await until(() => ns(sub).length === 2, "the second event");
    expect(ns(sub)).toEqual([1, 2]);
  });
});
