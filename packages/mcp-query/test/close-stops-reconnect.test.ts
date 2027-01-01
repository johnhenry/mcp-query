// close() ends a connection for good: no retry that was already scheduled, and no (re)connect that was under way,
// may bring it back. Before this, a gate closed within the backoff of a failed connect reconnected afterwards.
import { afterEach, describe, expect, it, vi } from "vitest";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { MCPClient } from "../src/core/client.js";
import { memorySessionStore } from "../src/core/sessionStore.js";
import { MockMCPServer } from "../src/testing/mockServer.js";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
afterEach(() => void vi.restoreAllMocks());

/** A client on a mock server whose nth transport start runs `onStart(n)` first. */
function rig(onStart: (n: number) => unknown, onClose?: () => Promise<void>) {
  const server = new MockMCPServer({ tools: [{ name: "t", handler: () => ({ content: [] }) }] });
  const open = new Set<object>();
  let started = 0;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const client = new MCPClient({
    servers: {
      s: {
        retryDelay: () => 20,
        transport: () => {
          const t = server.transport();
          const { start, close } = { start: t.start.bind(t), close: t.close.bind(t) };
          t.start = async () => {
            await onStart(++started);
            open.add(t);
            return start();
          };
          t.close = onClose ?? (async () => (open.delete(t), close()));
          return t;
        },
      },
    },
  });
  return { client, server, warn, open, started: () => started, conn: client.connection("s")! };
}

describe("close() stops reconnecting", () => {
  it("cancels a retry that is waiting", async () => {
    const r = rig((n) => { if (n === 1) throw new Error("down"); });
    await r.client.connect();
    expect(r.conn.state).toBe("failed");
    await r.client.close();
    await tick(80);
    expect([r.started(), r.conn.state, r.open.size]).toEqual([1, "closed", 0]);
    expect(r.warn).not.toHaveBeenCalled();
  });

  it.each([1, 2])("ends the connect under way, attempt %i, without a warning", async (attempt) => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const r = rig((n) => { if (n < attempt) throw new Error("down"); return gate; });
    const connecting = r.client.connect();
    while (r.started() < attempt) await tick(5);
    await r.client.close();
    release();
    await connecting;
    await tick(80);
    expect([r.started(), r.conn.state, r.open.size]).toEqual([attempt, "closed", 0]);
    expect(r.warn).not.toHaveBeenCalled();
  });

  it("a later connect() works and reconnects again after a loss", async () => {
    const r = rig((n) => { if (n === 1) throw new Error("down"); });
    await r.client.connect();
    await r.client.close();
    await r.client.connect();
    expect(r.conn.state).toBe("ready");
    await [...r.open].map((t) => (t as { close(): Promise<void> }).close())[0];
    for (let i = 0; i < 50 && r.started() < 3; i++) await tick(10);
    await tick(50);
    expect([r.started(), r.conn.state]).toEqual([3, "ready"]);
    await r.client.close();
    expect(r.open.size).toBe(0);
  });
});

describe("close() during a connect", () => {
  const SILENT = { command: process.execPath, args: ["-e", "process.stdin.resume()"] };
  const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };

  it.each([
    ["pinned", ["2026-07-28"]],
    ["with fallback", ["2026-07-28", "2025-11-25"]],
    ["2025 only", ["2025-11-25"]],
  ])("ends the wait for a silent stdio server at once, %s", async (_name, versions) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const pids: number[] = [];
    const start = StdioClientTransport.prototype.start;
    vi.spyOn(StdioClientTransport.prototype, "start").mockImplementation(async function (this: StdioClientTransport) {
      await start.call(this);
      pids.push(this.pid!);
    });
    const client = new MCPClient({ servers: { s: { versions, lazy: true, transport: () => new StdioClientTransport(SILENT) } } });
    const call = client.callTool("s.t", {}).then(() => "answered", () => "settled");
    while (!pids.length) await tick(5);
    await tick(20);
    const from = Date.now();
    await client.close();
    expect(await call).toBe("settled");
    for (let i = 0; i < 50 && pids.some(alive); i++) await tick(20);
    expect(Date.now() - from).toBeLessThan(5000);
    expect([pids.length, pids.filter(alive).length, client.connection("s")!.state]).toEqual([1, 0, "closed"]);
  }, 15_000);

  it.each([
    ["throws", () => { throw new Error("close failed"); }],
    ["returns nothing", () => undefined],
  ])("a transport whose close() %s causes no unhandled rejection", async (_name, close) => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let release!: () => void;
      const gate = new Promise<void>((res) => (release = res));
      const r = rig((n) => { if (n === 1) throw new Error("down"); return gate; }, close as never);
      await r.client.connect();
      while (r.started() < 2) await tick(5);
      await r.client.close();
      release();
      await tick(50);
      expect(r.conn.state).toBe("closed");
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("right after the handshake saves no session without capabilities", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = new MockMCPServer({ tools: [{ name: "t", handler: () => ({ content: [] }) }] });
    const store = memorySessionStore();
    const set = vi.spyOn(store, "set");
    let end = true;
    const client: MCPClient = new MCPClient({
      servers: {
        s: {
          sessionStore: store,
          maxRetries: 0,
          transport: (ctx) => {
            const t = server.transport(ctx);
            const send = t.send.bind(t);
            t.send = async (m, o) => {
              await send(m, o);
              if (end && "method" in m && m.method === "notifications/initialized") void client.close();
            };
            return t;
          },
        },
      },
    });
    await client.connect().catch(() => {});
    await tick(20);
    expect(set).not.toHaveBeenCalled();
    end = false;
    await client.close();
    await client.connect();
    expect(client.connection("s")!.state).toBe("ready");
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ sessionId: expect.any(String), capabilities: expect.objectContaining({ tools: expect.anything() }) }));
    await client.close();
  });
});
