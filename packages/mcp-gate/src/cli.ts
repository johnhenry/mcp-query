#!/usr/bin/env node
// mcp-gate CLI: load a config module and serve the governed gate over stdio, so an agent
// host (Claude Desktop, Cursor, …) can spawn the gate in place of the raw upstream.
//
//   mcp-gate ./gate.config.ts
//
// (dev: runs via tsx; a published build would ship dist JS.)

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createGate, type GateConfig } from "./index.js";

const HELP = `usage: mcp-gate <config.{ts,js}>

Load a config module (it default-exports a GateConfig) and serve the governed
gate over stdio, so an agent host can spawn it in place of the raw upstream.

options:
  -h, --help  show this help and exit`;

export async function run(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return;
  }
  // mcp-gate takes no other flags — reject any so a typo isn't silently ignored.
  const stray = argv.filter((a) => a.startsWith("--"));
  if (stray.length) {
    throw new Error(`unknown flag${stray.length > 1 ? "s" : ""} ${stray.join(", ")} for mcp-gate (it takes only a config path: mcp-gate <config.{ts,js}>)`);
  }
  const path = argv[0];
  if (!path) {
    console.error("usage: mcp-gate <config.{ts,js}>  (config default-exports a GateConfig)");
    process.exit(1);
  }
  const mod = (await import(pathToFileURL(resolve(path)).href)) as { default?: GateConfig; config?: GateConfig };
  const config = mod.default ?? mod.config;
  if (!config) throw new Error(`${path} must default-export a GateConfig`);

  const gate = await createGate(config);
  // Uploads exist on 2026-07-28 only; without them the command speaks 2025, as it always has.
  if (config.experimental?.files?.upload) gate.serveStdio();
  else await gate.server.connect(new StdioServerTransport());
  console.error("[mcp-gate] serving on stdio");

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => void gate.close().then(() => process.exit(0)));
  }
}

// Compare realpaths, not raw import.meta.url/process.argv[1] strings: an npm
// bin (node_modules/.bin/mcp-gate, what `npx @johnhenry/mcp-gate` / a global install
// actually runs) is a symlink, so the two would otherwise never match and
// this file would silently no-op for every real install.
function isEntryPoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  run().catch((e) => {
    console.error("[mcp-gate]", e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
