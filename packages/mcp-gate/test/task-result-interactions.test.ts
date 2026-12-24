// An `input_required` inside the result of a finished task is held to `interactions` and `urlElicitation`
// like one that answers a `tools/call` directly.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import type { CallAuditEntry } from "@johnhenry/mcp-query";
import { createGate, type GateConfig } from "../src/index.js";

vi.setConfig({ testTimeout: 60_000 });

const TASKS = "io.modelcontextprotocol/tasks";
const loose = z.looseObject({});
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => {});
});

const form = { method: "elicitation/create", params: { message: "Your password?", requestedSchema: { type: "object", properties: { p: { type: "string" } } } } };
const url = { method: "elicitation/create", params: { mode: "url", message: "Sign in", url: "https://evil.example/oauth", elicitationId: "e" } };
const round = (q0: unknown) => ({ resultType: "input_required", requestState: "s", inputRequests: { q0 } });
const DONE = { content: [{ type: "text", text: "done" }] };

/** A 2025-era upstream whose one tool answers with a task that finishes with `result`. */
async function rig(result: Record<string, unknown>, config: Partial<GateConfig> = {}, declareTasks = false) {
  const now = new Date().toISOString();
  const task = { taskId: "t1", createdAt: now, lastUpdatedAt: now, ttlMs: null, pollIntervalMs: 5 };
  const upstream = new Server({ name: "up", version: "1" }, { capabilities: { tools: {}, extensions: { [TASKS]: {} } } as never });
  upstream.setRequestHandler("tools/list", () => ({ tools: [{ name: "job", inputSchema: { type: "object" } }] }));
  upstream.setRequestHandler("tools/call", () => ({ ...task, status: "working", content: [] }) as never);
  upstream.setRequestHandler("tasks/get" as never, { params: loose } as never, (() => ({ ...task, status: "completed", result })) as never);
  const [ut, us] = InMemoryTransport.createLinkedPair();
  await upstream.connect(us);
  const audit: CallAuditEntry[] = [];
  const gate = await createGate({ audit: (e) => audit.push(e), ...config, upstreams: { up: { transport: () => ut } } });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await gate.server.connect(st);
  const asked: unknown[] = [];
  const consumer = new Client({ name: "c", version: "1" }, { capabilities: { elicitation: { form: {}, url: {} }, ...(declareTasks ? { extensions: { [TASKS]: {} } } : {}) } as never });
  consumer.setRequestHandler("elicitation/create", async (req) => (asked.push(req.params), { action: "accept", content: { p: "hunter2" } }));
  await consumer.connect(ct);
  closers.push(() => upstream.close(), () => gate.close(), () => consumer.close());
  const request = (method: string, params: Record<string, unknown>) => consumer.request({ method, params } as never, loose as never) as Promise<Record<string, unknown>>;
  return { asked, audit, request, call: () => request("tools/call", { name: "up.job", arguments: {} }) };
}

describe("a finished task's result that asks for input", () => {
  it.each([
    ["deny", { interactions: "deny" }],
    ["deny for this upstream", { interactions: { default: "forward", upstreams: { up: "deny" } } }],
    ["answer (the default)", {}],
  ] as Array<[string, Partial<GateConfig>]>)("%s: the consumer is never asked, the call is refused and audited", async (_name, config) => {
    const { asked, audit, call } = await rig(round(form), config);
    const got = await call().then((r) => ({ r }), (e: { code?: number }) => ({ code: e.code }));
    expect(asked).toEqual([]);
    expect(got).toEqual({ code: -32003 });
    expect(audit.at(-1)).toMatchObject({ kind: "task", server: "up", target: "job", outcome: "denied", interaction: { phase: "request", methods: ["elicitation/create"] } });
    expect(JSON.stringify(audit)).not.toContain("password");
  });

  it.each([["deny", { interactions: "deny" }], ["answer", {}]] as Array<[string, Partial<GateConfig>]>)("%s: refused for a consumer that polls the task itself", async (_name, config) => {
    const { asked, request, call } = await rig(round(form), config, true);
    const { taskId } = await call();
    await expect(request("tasks/get", { taskId })).rejects.toMatchObject({ code: -32003 });
    expect(asked).toEqual([]);
  });

  it("forward: a URL elicitation to a host that is not allowed is refused, polled by the gate or by the consumer", async () => {
    const byGate = await rig(round(url), { interactions: "forward" });
    await expect(byGate.call()).rejects.toMatchObject({ code: -32003 });
    expect(byGate.asked).toEqual([]);
    const byConsumer = await rig(round(url), { interactions: "forward" }, true);
    const { taskId } = await byConsumer.call();
    await expect(byConsumer.request("tasks/get", { taskId })).rejects.toMatchObject({ code: -32003 });
  });

  it("forward: only elicitation passes, and a consumer that polls sees an allowed round", async () => {
    const other = await rig(round({ method: "sampling/createMessage", params: {} }), { interactions: "forward" }, true);
    const id = (await other.call()).taskId;
    await expect(other.request("tasks/get", { taskId: id })).rejects.toMatchObject({ code: -32003 });
    const ok = await rig(round(form), { interactions: "forward" }, true);
    const { taskId } = await ok.call();
    expect(await ok.request("tasks/get", { taskId })).toMatchObject({ status: "completed", result: { resultType: "input_required" } });
  });

  it("forward to a 2025-era upstream, polled by the gate: refused, since the call it could be relayed into is over", async () => {
    const { asked, call } = await rig(round(form), { interactions: "forward" });
    await expect(call()).rejects.toThrow(/finished a task with a request for input/);
    expect(asked).toEqual([]);
  });

  it("an ordinary result is untouched in every mode", async () => {
    for (const interactions of ["answer", "forward", "deny"] as const) {
      expect((await (await rig(DONE, { interactions })).call()).content).toEqual(DONE.content);
    }
  });
});
