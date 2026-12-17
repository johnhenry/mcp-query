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

/** Build the built-in skills upstream, or `undefined` when the skills cannot be loaded (never throws). */
export async function builtinSkillsUpstream(): Promise<ConnectionConfig | undefined> {
  try {
    if (!import.meta.url.startsWith("file:")) return undefined;
    const { fileURLToPath } = await import("node:url");
    const dir = fileURLToPath(new URL("../skills/", import.meta.url));
    const [{ SkillsExtension }, { nodeSkillFiles }] = await Promise.all([import("@modelcontextprotocol/server/ext/skills"), import("@modelcontextprotocol/server/ext/skills/node")]);
    const catalog = await SkillsExtension.load(nodeSkillFiles(dir), { strict: true });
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
