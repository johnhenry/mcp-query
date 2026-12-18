// skills/gate-code-mode/SKILL.md: every program and every output block in it is RUN against a real gate with a
// mock upstream (test/helpers/skillScenario.ts), and must produce exactly the text the skill shows. The skill is the
// source of truth; this test fails when what it says stops being what the gate does.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MCPClient } from "@johnhenry/mcp-query";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createGate, type GateConfig } from "../src/index.js";
import { builtinSkillsSupported } from "../src/skills.js";
import { CODE_MODE_DEFAULTS } from "../src/code-mode/config.js";
import { skillRig, type SkillRig } from "./helpers/skillScenario.js";

vi.setConfig({ testTimeout: 60_000 });

// Starting a sandbox process takes a moment, more on a busy machine: wait for conditions generously.
const until = (f: () => void) => vi.waitFor(f, { timeout: 20_000, interval: 25 });

const SKILL_PATH = fileURLToPath(new URL("../skills/gate-code-mode/SKILL.md", import.meta.url));
const skill = readFileSync(SKILL_PATH, "utf8");
const blocks = [...skill.matchAll(/```(\w*)\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1]!, body: m[2]!.replace(/\n$/, "") }));

const rigs: SkillRig[] = [];
const open = async (extra?: Parameters<typeof skillRig>[0]) => {
  const r = await skillRig(extra);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  while (rigs.length) await rigs.pop()!.close().catch(() => {});
});
const poll = async (r: SkillRig) => {
  await until(() => expect(r.pending().length).toBeGreaterThan(0));
};

describe("every example in the skill is what the gate really does", () => {
  const programs = blocks.map((b, i) => ({ b, next: blocks[i + 1] })).filter((x) => x.b.lang === "js" && x.next && x.next.lang === "");

  it("the skill has the examples this test expects (so a rewrite cannot silently drop them)", () => {
    expect(programs.length).toBe(4);
    expect(blocks.filter((b) => b.lang === "").length).toBe(6); // the search answer, the outputs of the three programs, the refused approval, the injected body
  });

  it("runs each program block and gets exactly the output block that follows it", async () => {
    for (const { b, next } of programs) {
      const r = await open();
      expect(await r.execute(b.body), b.body).toBe(next!.body);
      await rigs.pop()!.close();
    }
  });

  it("the search block is gate_search_api's real answer for { query: \"issues\" }", async () => {
    const r = await open();
    const shown = blocks.find((b) => b.body.startsWith('// 1 match for "issues"'))!;
    expect(await r.search({ query: "issues" })).toBe(shown.body);
  });

  it("the single-expression form returns 1", async () => {
    const r = await open();
    expect(skill).toContain('(await gate.tracker.list_issues({ repo: "a", label: "docs" })).items.length');
    expect(await r.execute('(await gate.tracker.list_issues({ repo: "a", label: "docs" })).items.length')).toContain('"result":1,');
  });

  it("the denied-approval block is what a refused approval returns", async () => {
    const r = await open();
    const shown = blocks.find((b) => b.body.includes('"code":"denied"'))!;
    const running = r.execute('return await gate.tracker.comment_issue({ repo: "acme/app", id: 101, body: "On it." })');
    await poll(r);
    r.approve("deny");
    expect(await running).toBe(shown.body);
  });

  it("waits for a person: nothing runs until they answer, and a timeout withdraws the question", async () => {
    const r = await open();
    const running = r.execute('return await gate.tracker.comment_issue({ repo: "acme/app", id: 101, body: "x" })', { timeoutMs: 1200 });
    await poll(r);
    expect(r.pending()).toHaveLength(1);
    expect(JSON.parse(await running).error.code).toBe("timeout");
    await until(() => expect(r.pending()).toHaveLength(0));
    const again = r.execute('return await gate.tracker.comment_issue({ repo: "acme/app", id: 101, body: "x" })');
    await poll(r);
    r.approve("approve");
    expect(JSON.parse(await again).result).toEqual({ posted: true, id: 101 });
  });

  it("the delete tool the skill talks about is hidden: the program is told it is not available", async () => {
    const r = await open();
    const out = JSON.parse(await r.execute('return await gate.tracker.delete_issue({ repo: "a", id: 1 })'));
    expect(out.error.code).toBe("unknown_tool");
    expect(out.error.message).toMatch(/^gate\.tracker\.delete_issue is not available: it does not exist, or the gate does not offer it to you\. Tools on tracker: comment_issue, get_issue, list_issues \(gate_search_api shows signatures\)\./);
    expect(await r.listTools()).toEqual(["gate_search_api", "gate_execute", "tracker.comment_issue", "tracker.get_issue", "tracker.list_issues"]);
  });

  it("the error table's quoted messages are the real ones", async () => {
    const r = await open();
    const run = async (code: string, extra?: Record<string, unknown>) => JSON.parse(await r.execute(code, extra)).error as { code: string; message: string };
    expect(await run("const x = ;")).toMatchObject({ code: "syntax", message: expect.stringMatching(/^SyntaxError: .* \(line 1, column \d+\)$/) });
    expect(await run("const n: number = 1; return n")).toMatchObject({ code: "syntax" }); // TypeScript is a syntax error
    expect(await run('return await fetch("http://example.com")')).toMatchObject({ code: "error", message: expect.stringMatching(/^ReferenceError: 'fetch' is not defined \(line 1, column \d+\)$/) });
    expect(await run("await new Promise((r) => setTimeout(r, 10))")).toMatchObject({ code: "error", message: expect.stringMatching(/'setTimeout' is not defined/) });
    expect(await run("await new Promise(() => {})")).toMatchObject({ code: "stalled" });
    expect(await run('for (let i = 0; i < 20; i++) await gate.tracker.list_issues({ repo: "a" }); return 1')).toEqual({ code: "limit_calls", message: "a run may make at most 8 tool calls" });
    expect(await run('return await gate.tracker.list_issues("acme/app")')).toMatchObject({ code: "invalid", message: expect.stringMatching(/^the arguments of tracker\.list_issues must be an object/) });
    expect(await run('await gate.tracker.get_issue({ repo: "a", id: 999 })')).toMatchObject({ code: "tool_error", message: expect.stringContaining("no issue 999") });
    expect(await run("return 1; ".repeat(3000))).toMatchObject({ code: "too_large" });
  });

  it("the limits the skill states are the defaults", () => {
    const d = CODE_MODE_DEFAULTS;
    expect(skill).toContain(`${d.timeoutMs / 1000} s of wall clock`);
    expect(skill).toContain(`${d.cpuMs / 1000} s of the\nprogram's own computing`);
    expect(skill).toContain(`${d.memoryBytes / 1024 / 1024} MiB of memory`);
    expect(skill).toContain(`${d.maxCalls} tool calls`);
    expect(skill).toContain(`about ${d.maxResultBytes.toLocaleString("en-US")} bytes of result`);
    expect(skill).toContain(`${d.maxSourceBytes.toLocaleString("en-US")} bytes of\nsource`);
  });

  it("the document is under 200 lines with the frontmatter the loader needs", () => {
    expect(skill.split("\n").length).toBeLessThan(200);
    expect(skill).toMatch(/^---\nname: gate-code-mode\ndescription: /);
  });
});

// The skill is served by the built-in skills upstream, but only while code mode is on (and builtinSkills is).
const SUPPORTED = await builtinSkillsSupported();
describe.skipIf(!SUPPORTED)("serving the skill (needs SDK >= 2.4.0)", () => {
  const SKILLS = "io.modelcontextprotocol/skills";
  const closers: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!().catch(() => {});
  });
  async function skillsOf(config: Partial<GateConfig>): Promise<string[]> {
    const gate = await createGate({ audit: () => {}, upstreams: {}, ...config });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await gate.server.connect(st);
    const consumer = new MCPClient({ servers: { gw: { transport: () => ct } }, extensions: { [SKILLS]: {} } });
    await consumer.connect();
    closers.push(async () => {
      await consumer.close();
      await gate.close();
    });
    return (await consumer.listSkills("gw")).map((s) => s.uri).sort();
  }
  const uri = (n: string) => `skill://mcp-gate/${n}/SKILL.md`;

  it("builtinSkills + codeMode: served beside the other two, byte for byte", async () => {
    const uris = await skillsOf({ builtinSkills: true, codeMode: true });
    expect(uris).toEqual(["configuring-mcp-gate", "gate-code-mode", "using-mcp-gate"].map(uri));
  });
  it("builtinSkills without codeMode: not served (a guide to a feature that is off is noise)", async () => {
    expect(await skillsOf({ builtinSkills: true })).toEqual(["configuring-mcp-gate", "using-mcp-gate"].map(uri));
    expect(await skillsOf({ builtinSkills: true, codeMode: false })).toEqual(["configuring-mcp-gate", "using-mcp-gate"].map(uri));
  });
  it("codeMode without builtinSkills: no skills at all (the opt-in still applies)", async () => {
    const gate = await createGate({ audit: () => {}, upstreams: {}, codeMode: "only" });
    closers.push(() => gate.close());
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await gate.server.connect(st);
    const c = new Client({ name: "c", version: "1" }, { capabilities: {} });
    await c.connect(ct);
    closers.push(() => c.close());
    expect(c.getServerCapabilities()?.extensions?.[SKILLS]).toBeUndefined();
  });
  it("policy.skills can hide it like any skill", async () => {
    expect(await skillsOf({ builtinSkills: true, codeMode: true, policy: { skills: { deny: ["mcp-gate.gate-code-mode"] } } })).toEqual(["configuring-mcp-gate", "using-mcp-gate"].map(uri));
  });
  it("the served file is the file on disk", async () => {
    const gate = await createGate({ audit: () => {}, upstreams: {}, builtinSkills: true, codeMode: true });
    closers.push(() => gate.close());
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await gate.server.connect(st);
    const c = new Client({ name: "c", version: "1" }, { capabilities: { extensions: { [SKILLS]: {} } } } as never);
    await c.connect(ct);
    closers.push(() => c.close());
    const r = await c.readResource({ uri: uri("gate-code-mode") });
    expect((r.contents[0] as { text?: string }).text).toBe(skill);
    // and the two tools are untouched by serving it
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual(["gate_search_api", "gate_execute"]);
  });
});
