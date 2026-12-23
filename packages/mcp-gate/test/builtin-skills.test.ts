// The gate's own skills (`io.modelcontextprotocol/skills`): short guides on USING a governed endpoint, served as a
// built-in upstream named "mcp-gate". They go through the same policy / audit path as any upstream's skills.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { MCPClient, type CallAuditEntry } from "@johnhenry/mcp-query";
import { MockMCPServer } from "@johnhenry/mcp-query/testing";
import { createGate, validateGateConfig, type GateConfig } from "../src/index.js";
import { builtinSkillsSupported } from "../src/skills.js";
import { captureSurface } from "./builtin-skills.baseline.js";

vi.setConfig({ testTimeout: 60_000 });

// The skills extension ships from SDK 2.4.0; the floor CI leg installs 2.0.0, where these tests cannot run.
const SUPPORTED = await builtinSkillsSupported();
const needsSkillsSdk = describe.skipIf(!SUPPORTED);

const SKILLS = "io.modelcontextprotocol/skills";
const SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));
// Served always with `builtinSkills`; `gate-code-mode` is also in the directory but served only while `codeMode` is on (code-mode-skill.test.ts).
const EXPECTED = ["configuring-mcp-gate", "using-mcp-gate"];
const ALL_DIRS = [...EXPECTED, "gate-code-mode"].sort();
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => {});
});

const sha = (b: Uint8Array) => "sha256:" + createHash("sha256").update(b).digest("hex");
function filesOf(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: false })
    .map(String)
    .filter((p) => statSync(join(dir, p)).isFile())
    .sort();
}

async function rig(config: Partial<GateConfig> = {}, upstreams: GateConfig["upstreams"] = {}) {
  const audit: CallAuditEntry[] = [];
  const gate = await createGate({ audit: (e) => audit.push(e), upstreams, builtinSkills: true, ...config });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await gate.server.connect(st);
  const consumer = new MCPClient({ servers: { gw: { transport: () => ct } }, extensions: { [SKILLS]: {} } });
  await consumer.connect();
  closers.push(async () => {
    await consumer.close();
    await gate.close();
  });
  return { gate, consumer, audit };
}

describe("the shipped skills directory", () => {
  it("holds exactly the expected skills, each with a SKILL.md under 200 lines", () => {
    const dirs = readdirSync(SKILLS_DIR).filter((d) => statSync(join(SKILLS_DIR, d)).isDirectory()).sort();
    expect(dirs).toEqual(ALL_DIRS);
    for (const d of dirs) {
      const md = readFileSync(join(SKILLS_DIR, d, "SKILL.md"), "utf8");
      expect(md.split("\n").length).toBeLessThan(200);
      expect(md).toMatch(new RegExp(`^---\\nname: ${d}\\ndescription: `));
    }
  });
});

describe("built-in skills: tools stay identical", () => {
  const baseline = JSON.parse(readFileSync(new URL("./fixtures/baseline-surface.json", import.meta.url), "utf8"));

  it("a default gate lists and calls exactly as the baseline captured before skills existed", async () => {
    expect(await captureSurface()).toEqual(baseline);
  });
  it("builtinSkills: false is also identical", async () => {
    expect(await captureSurface({ builtinSkills: false })).toEqual(baseline);
  });
  it("builtinSkills: true leaves tools, resources, resource templates and prompts as the baseline too", async () => {
    expect(await captureSurface({ builtinSkills: true })).toEqual(baseline);
  });
  it("a default gate advertises no skills and adds no upstream", async () => {
    const gate = await createGate({ audit: () => {}, upstreams: {} });
    expect(gate.client.connections().map((c) => c.name)).toEqual([]);
    await gate.close();
  });
});

needsSkillsSdk("built-in skills at the gate (needs SDK >= 2.4.0)", () => {
  it("skills/list returns the built-in skills, namespaced under mcp-gate", async () => {
    const { consumer } = await rig();
    const skills = await consumer.listSkills("gw");
    expect(skills.map((s) => s.uri).sort()).toEqual(EXPECTED.map((n) => `skill://mcp-gate/${n}/SKILL.md`));
    for (const s of skills) expect(s.frontmatter.name).toBe(s.uri.split("/")[3]);
  });

  it("each manifest covers every file on disk and its digests match the bytes", async () => {
    const { consumer } = await rig();
    for (const s of await consumer.listSkills("gw")) {
      const name = s.frontmatter.name as string;
      const dir = join(SKILLS_DIR, name);
      expect(s.resources).not.toBe("dynamic");
      const manifest = s.resources as Array<{ uri: string; digest: string; size: number }>;
      expect(manifest.map((m) => m.uri.replace(`skill://mcp-gate/${name}/`, "")).sort()).toEqual(filesOf(dir));
      for (const m of manifest) {
        const bytes = readFileSync(join(dir, m.uri.replace(`skill://mcp-gate/${name}/`, "")));
        expect(m.digest).toBe(sha(bytes));
        expect(m.size).toBe(bytes.byteLength);
      }
    }
  });

  it("skills/get works and every file reads back identical to disk (SDK-verified)", async () => {
    const { consumer } = await rig();
    const entry = (await consumer.listSkills("gw"))[0]!;
    const got = await consumer.getSkill(entry.uri, "gw");
    expect(got.uri).toBe(entry.uri);
    for (const s of await consumer.listSkills("gw")) {
      const name = s.frontmatter.name as string;
      for (const rel of filesOf(join(SKILLS_DIR, name))) {
        const file = await consumer.readSkillFile(s, rel === "SKILL.md" ? undefined : rel);
        expect(file.verified).toBe(true);
        expect(Buffer.from(file.bytes).equals(readFileSync(join(SKILLS_DIR, name, rel)))).toBe(true);
      }
    }
  });

  it("resources/read from a plain modern client returns the file as on disk", async () => {
    const gate = await createGate({ audit: () => {}, upstreams: {}, builtinSkills: true });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await gate.server.connect(st);
    const c = new Client({ name: "c", version: "1" }, { capabilities: { extensions: { [SKILLS]: {} } } } as never);
    await c.connect(ct);
    closers.push(async () => { await c.close(); await gate.close(); });
    const uri = "skill://mcp-gate/using-mcp-gate/SKILL.md";
    const r = await c.readResource({ uri });
    const first = r.contents[0] as { text?: string };
    expect(first.text).toBe(readFileSync(join(SKILLS_DIR, "using-mcp-gate", "SKILL.md"), "utf8"));
  });

  it("reads are audited as kind skill, and policy.skills.deny hides them", async () => {
    const { consumer, audit } = await rig();
    const [s] = await consumer.listSkills("gw");
    await consumer.readSkillFile(s!);
    expect(audit.some((e) => e.kind === "skill" && e.server === "mcp-gate" && e.outcome !== "denied")).toBe(true);

    const hidden = await rig({ policy: { skills: { deny: ["mcp-gate.*"] } } });
    expect(await hidden.consumer.listSkills("gw")).toEqual([]);
  });

  it("an allow list that does not name mcp-gate hides them; one that does keeps just those", async () => {
    const none = await rig({ policy: { skills: { allow: ["other.*"] } } });
    expect(await none.consumer.listSkills("gw")).toEqual([]);
    const one = await rig({ policy: { skills: { allow: ["mcp-gate.using-mcp-gate"] } } });
    expect((await one.consumer.listSkills("gw")).map((s) => s.uri)).toEqual(["skill://mcp-gate/using-mcp-gate/SKILL.md"]);
  });

  it("builtinSkills: false serves no skills", async () => {
    const { consumer } = await rig({ builtinSkills: false });
    await expect(consumer.listSkills("gw")).rejects.toThrow(/does not advertise the skills extension/); // nothing to serve, nothing advertised
  });

  it("an operator upstream named mcp-gate wins; no built-in is added", async () => {
    const mock = new MockMCPServer({ tools: [{ name: "t", handler: () => ({ content: [{ type: "text", text: "mine" }] }) }] });
    const { gate, consumer } = await rig({}, { "mcp-gate": { transport: mock.transport } });
    await expect(consumer.listSkills("gw")).rejects.toThrow(/does not advertise the skills extension/);
    expect(gate.client.listTools("mcp-gate").map((t) => t.name)).toEqual(["t"]);
  });

  it("an operator upstream swapped in for the built-in at runtime keeps its resources", async () => {
    const gate = await createGate({ audit: () => {}, upstreams: {}, builtinSkills: true });
    closers.push(() => gate.close());
    const mock = new MockMCPServer({ resources: [{ uri: "mem://doc", name: "doc", text: "hello" }] } as never);
    await gate.updateUpstream("mcp-gate", { transport: mock.transport });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await gate.server.connect(st);
    const c = new Client({ name: "c", version: "1" }, { capabilities: {} });
    await c.connect(ct);
    closers.push(() => c.close());
    expect((await c.listResources()).resources.map((r) => r.uri)).toEqual(["mem://doc"]);
  });

  it("sits beside an upstream's own skills without disturbing them", async () => {
    const up = new MockMCPServer({ skills: [{ name: "deploy", description: "Deploy" }] });
    const { consumer } = await rig({}, { up: { transport: up.transport } });
    const uris = (await consumer.listSkills("gw")).map((s) => s.uri).sort();
    expect(uris).toEqual(["skill://mcp-gate/configuring-mcp-gate/SKILL.md", "skill://mcp-gate/using-mcp-gate/SKILL.md", "skill://up/deploy/SKILL.md"]);
  });

  it("builtinSkills must be a boolean", () => {
    expect(() => validateGateConfig({ upstreams: {}, builtinSkills: "yes" })).toThrow(/builtinSkills/);
    expect(() => validateGateConfig({ upstreams: {}, builtinSkills: false })).not.toThrow();
  });
});

// Runs on every SDK: with the skills extension the built-in upstream appears; without it the gate starts anyway,
// adds nothing and says so in one line.
describe("builtinSkills on any SDK", () => {
  it("serves them when the SDK has the skills extension, else starts without them and warns once", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const gate = await createGate({ audit: () => {}, upstreams: {}, builtinSkills: true });
    closers.push(() => gate.close());
    const names = gate.client.connections().map((c) => c.name);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("built-in skills"));
    warn.mockRestore();
    if (SUPPORTED) {
      expect(names).toEqual(["mcp-gate"]);
      expect(lines).toEqual([]);
    } else {
      expect(names).toEqual([]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/>= 2\.4\.0/);
    }
  });
});
