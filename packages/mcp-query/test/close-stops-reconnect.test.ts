// close() ends a connection for good: no retry that was already scheduled, and no (re)connect that was under way,
// may bring it back. Before this, a gate closed within the backoff of a failed connect reconnected afterwards.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCPClient } from "../src/core/client.js";
import { MockMCPServer } from "../src/testing/mockServer.js";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
afterEach(() => void vi.restoreAllMocks());

/** A client on a mock server whose nth transport start runs `onStart(n)` first. */
function rig(onStart: (n: number) => unknown) {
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
          t.close = async () => (open.delete(t), close());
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
