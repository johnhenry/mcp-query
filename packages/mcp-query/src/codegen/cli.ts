#!/usr/bin/env node
// Codegen CLI. Connects to an MCP server (stdio), drains tools/list, and writes a
// typed module. Usage:
//   mcp-query-codegen --command mcp-server-filesystem --args "/work" --out src/mcp.gen.ts
//
// The pure generator (generate.ts) is what carries the test weight; this is the
// thin I/O wrapper around it.

import { isEntryPoint } from "../cli/entry.js";
import { writeFile } from "node:fs/promises";
import { CLIENT_CAPABILITIES_META_KEY, Client, type VersionNegotiationOptions } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { EVENTS_EXT, ListEventsResultSchema } from "../core/eventsExt.js";
import {
  generateEventTypes,
  generateToolTypes,
  generatePromptTypes,
  generateTemplateTypes,
  type ToolLike,
  type PromptLike,
  type TemplateLike,
  type EventLike,
} from "./generate.js";

/** Every page of `events/list`. The extension needs a 2026-07-28 connection: without one the types are left out, with a note. */
async function listEventTypes(client: Client): Promise<EventLike[]> {
  const out: EventLike[] = [];
  try {
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const _meta = { [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [EVENTS_EXT]: {} } } };
      const res = await client.request({ method: "events/list", params: { ...(cursor ? { cursor } : {}), _meta } } as never, ListEventsResultSchema as never) as { events: EventLike[]; nextCursor?: string };
      out.push(...res.events);
      cursor = res.nextCursor;
      if (!cursor) break;
    }
  } catch (e) {
    console.error(`no event types generated: events/list failed (${e instanceof Error ? e.message : String(e)}). Events need protocol 2026-07-28: try --negotiate auto`);
    return [];
  }
  return out;
}

/** Drain tools (and, when available, prompts, resource templates and event types) and generate types. */
export async function generateFromClient(client: Client): Promise<string> {
  const caps = client.getServerCapabilities() ?? {};
  // v2 listTools auto-aggregates every page when called without a cursor.
  const tools: ToolLike[] = caps.tools ? ((await client.listTools()).tools as ToolLike[]) : [];

  let prompts: PromptLike[] = [];
  if (caps.prompts) prompts = (await client.listPrompts().catch(() => ({ prompts: [] }))).prompts as PromptLike[];

  let templates: TemplateLike[] = [];
  if (caps.resources) {
    templates = (await client.listResourceTemplates().catch(() => ({ resourceTemplates: [] })))
      .resourceTemplates as TemplateLike[];
  }

  const events = caps.extensions?.[EVENTS_EXT] ? await listEventTypes(client) : [];

  return [generateToolTypes(tools), generatePromptTypes(prompts), generateTemplateTypes(templates), generateEventTypes(events)]
    .filter(Boolean)
    .join("\n");
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (k?.startsWith("--")) out[k.slice(2)] = argv[i + 1] ?? "";
  }
  return out;
}

export async function run(argv: string[] = process.argv.slice(2)): Promise<void> {
  const a = parseArgs(argv);
  if (!a.command) {
    console.error("usage: mcp-query-codegen --command <cmd> [--args <space-separated>] [--negotiate auto|legacy|pin:<rev>] --out <file.ts>");
    process.exit(1);
  }
  // CLIs keep the SDK's conservative 'legacy' negotiation default (spawn-per-invocation
  // stdio tools stall on the probe against servers that ignore pre-initialize requests);
  // opt in with --negotiate auto|legacy|pin:<revision>.
  const negotiate = a.negotiate ? parseNegotiate(a.negotiate) : undefined;
  const client = new Client(
    { name: "mcp-query-codegen", version: "0.1.0" },
    { capabilities: {}, ...(negotiate ? { versionNegotiation: negotiate } : {}) },
  );
  await client.connect(
    new StdioClientTransport({ command: a.command, args: a.args ? a.args.split(" ").filter(Boolean) : [] }),
  );
  const code = await generateFromClient(client);
  await client.close();
  if (a.out) {
    await writeFile(a.out, code, "utf8");
    console.error(`wrote ${a.out}`);
  } else {
    process.stdout.write(code);
  }
}

/** Parse --negotiate auto|legacy|pin:<revision>. */
export function parseNegotiate(v: string): VersionNegotiationOptions {
  if (v === "auto" || v === "legacy") return { mode: v };
  if (v.startsWith("pin:")) return { mode: { pin: v.slice(4) as "2026-07-28" } };
  throw new Error(`--negotiate: expected auto|legacy|pin:<revision>, got "${v}"`);
}

// Run only when invoked directly (not when imported by tests).
if (isEntryPoint(import.meta.url)) {
  run().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
