// The gate's own skills: short guides on USING a governed endpoint, shipped in the package (`skills/`) and
// served through the Skills extension (`io.modelcontextprotocol/skills`) as a built-in upstream named "mcp-gate".
//
// Why an upstream and not a second skills server on the gateway: the gateway already aggregates skills from
// every upstream and routes `skills/list` / `skills/get` / file reads through the policy + audit chain, and the
// SDK allows one skills extension per server. Serving ours as one more upstream means `policy.skills`
// (deny / allow / approve) governs them like anyone's, nothing in the gateway changes, and tools, prompts and
// resources are untouched (the built-in server has no tools).
//
// Node only (it reads the package's own files). It is imported by `index.ts`, never by the browser entry, and it
// pulls in `node:url` and the SDK's Node file adapter lazily, so a bundle that merely resolves `index.ts` does not
// need them. Anything that goes wrong (no file: URL, missing or malformed skills directory) degrades to "no skills".

import type { ConnectionConfig } from "@johnhenry/mcp-query";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";

/** The built-in upstream's name, and so the namespace of its skills (`skill://mcp-gate/<skill>/SKILL.md`). */
export const BUILTIN_SKILLS_SERVER = "mcp-gate";

// The SDK subpaths are imported through variables: SDKs before 2.4.0 do not export them, and a literal specifier would
// fail their type-check and bundling even though a gate that never turns `builtinSkills` on does not need them.
interface SkillsCatalog { attach(server: McpServer): void }
interface SdkSkills {
  SkillsExtension: { load(files: unknown, options: { strict: boolean }): Promise<SkillsCatalog> };
  nodeSkillFiles: (dir: string) => unknown;
}
const SERVER_SKILLS = "@modelcontextprotocol/server/ext/skills";
const SERVER_SKILLS_NODE = "@modelcontextprotocol/server/ext/skills/node";
const CLIENT_SKILLS = "@modelcontextprotocol/client/ext/skills";
const load = (spec: string): Promise<Record<string, unknown>> => import(/* @vite-ignore */ spec);

/** The first SDK release with the skills extension (`@modelcontextprotocol/server/ext/skills`). Everything else in the gate works on older SDKs. */
export const BUILTIN_SKILLS_MIN_SDK = "2.4.0";

/** True when the installed SDK exposes the skills extension the built-in upstream is served with (a feature probe, not a version check). */
export async function builtinSkillsSupported(): Promise<boolean> {
  try {
    // The gate's own client reads skills through the client subpath (see mcp-query's skillsSdkAvailable); the built-in upstream serves through the server's.
    await Promise.all([SERVER_SKILLS, SERVER_SKILLS_NODE, CLIENT_SKILLS].map(load));
    return true;
  } catch {
    return false;
  }
}

/** The skill that is only served while code mode is on: a guide to a feature that is off would be noise. */
export const CODE_MODE_SKILL = "gate-code-mode";

/** Build the built-in skills upstream, or `undefined` when the skills cannot be loaded (never throws). `codeMode`: this gate has code mode on, so its skill is served too. */
export async function builtinSkillsUpstream(opts: { codeMode?: boolean } = {}): Promise<ConnectionConfig | undefined> {
  try {
    if (!import.meta.url.startsWith("file:")) return undefined;
    const { fileURLToPath } = await import("node:url");
    if (!(await builtinSkillsSupported())) {
      console.error(`[mcp-gate] built-in skills need @modelcontextprotocol/server >= ${BUILTIN_SKILLS_MIN_SDK} (@modelcontextprotocol/client too; the installed SDK has no skills extension); starting without them`);
      return undefined;
    }
    const dir = fileURLToPath(new URL("../skills/", import.meta.url));
    const [a, b] = await Promise.all([load(SERVER_SKILLS), load(SERVER_SKILLS_NODE)]);
    const { SkillsExtension } = a as unknown as Pick<SdkSkills, "SkillsExtension">;
    const { nodeSkillFiles } = b as unknown as Pick<SdkSkills, "nodeSkillFiles">;
    const files = nodeSkillFiles(dir) as { list(dir: string): Promise<Array<{ name: string; kind: string }>>; read(path: string): Promise<Uint8Array> };
    const served = opts.codeMode ? files : { ...files, list: async (d: string) => (await files.list(d)).filter((e) => d !== "" || e.name !== CODE_MODE_SKILL) };
    const catalog = await SkillsExtension.load(served, { strict: true });
    return {
      // One catalog, one McpServer per (re)connect: the SDK allows a single skills extension per server.
      transport: () => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        const mcp = new McpServer({ name: "mcp-gate-skills", version: "1.0.0" });
        catalog.attach(mcp);
        void mcp.connect(serverSide);
        return clientSide;
      },
    };
  } catch (e) {
    console.error("[mcp-gate] built-in skills unavailable:", e instanceof Error ? e.message : e);
    return undefined;
  }
}
