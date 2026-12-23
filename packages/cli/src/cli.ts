#!/usr/bin/env node
// mcp-query — the unified MCP CLI. One umbrella over three families of verbs:
//
//   Tools     codegen · inspect · contract · lint · docs · bench · record · gate
//             → delegate to the existing per-tool CLI (lazy-loaded).
//   Registry  add · servers(ls) · remove(rm) · get · import · login · logout
//             → a named catalog of MCP servers (.mcp.json / ~/.mcp-query/servers.json).
//   Client    tools · call · read · prompt · ping · skills · skill · tasks · events
//             → drive a live server (registered name | URL | inline flags).
//
//   mcp-query lint everything                     # tool verb, by registered name
//   mcp-query add linear https://mcp.linear.app/sse
//   mcp-query tools linear                        # list a live server's tools
//   mcp-query call linear 'create_issue(title: "Bug", team: "ENG")'

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  addServer,
  removeServer,
  getServer,
  listServers,
  importFrom,
  resolveServer,
  authenticate,
  hasCachedAuth,
  tokenCachePath,
  rejectUnknownFlags,
  parseEra,
  type RegistryEntry,
  type Scope,
} from "../../mcp-contract/src/index.js";
import { registryVerbs, subcommandVerbs } from "./registry-verbs.js";
import { formatResult, toolSignature, type OutputMode, type ToolLike } from "./format.js";
import * as client from "./invoke.js";
import { resolveInvoke, parseCallArgs, eraFor, type InvokeFlags } from "./invoke.js";
import { session } from "./session.js";
import { addFromCard, addFromDomain, showCard } from "./discovery-verbs.js";
import { request, daemonStatus, daemonStop, daemonStart } from "./daemon/client.js";
import type { DaemonRequest } from "./daemon/protocol.js";

const CLIENT_VERBS = ["tools", "call", "read", "prompt", "ping", "skills", "skill", "tasks", "events", "session"] as const;
const REGISTRY_VERBS: Record<string, string> = {
  add: "Register a server (stdio command or http/sse url)",
  servers: "List registered servers (alias: ls)",
  remove: "Remove a registered server (alias: rm)",
  get: "Show a registered server's entry",
  import: "Import servers from claude | cursor | vscode | <path>",
  login: "OAuth-authenticate a registered server or url",
  logout: "Forget cached OAuth tokens for a server or url",
  card: "Show a server's Server Card and compare it with the live server (--era auto|legacy picks the handshake)",
};
const CLIENT_DESCRIBE: Record<string, string> = {
  tools: "List a live server's tools (--resources / --prompts / --schema / --json)",
  call: "Call a tool (flags or a function-call string; coerced by inputSchema; --answer key=value for input_required rounds)",
  read: "Read a resource by URI",
  prompt: "Get a prompt by name (--answer key=value for input_required rounds)",
  ping: "Check that a server is reachable",
  skills: "List a server's skills (io.modelcontextprotocol/skills)",
  skill: "Read a skill file, verified against its manifest (<server> <uri> [--file <ref>])",
  tasks: "Inspect or cancel a task: tasks get|cancel <server> <taskId>",
  events: "List a server's event types, or poll one once: events <server> [<name> [key=value …] [--cursor <c>]]",
  session: "Open an interactive REPL holding one live connection",
};

// ── generic flag parsing for the registry/client layers ─────────────────────────
// Collects --flags (value or boolean), repeated --header, and leftover positionals.

interface Parsed {
  positionals: string[];
  flags: Record<string, string | true>;
  headers: string[];
}

const BOOLEAN_FLAGS = new Set(["json", "raw", "schema", "yes", "resources", "prompts", "force", "allow-insecure-localhost", "no-live", "strict", "dpop"]);

function parse(argv: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Record<string, string | true> = {};
  const headers: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--header") {
      headers.push(argv[++i] ?? "");
    } else if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      // Known boolean flags never consume the next token (so it stays a positional).
      if (BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags, headers };
}

const str = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

// ── help ─────────────────────────────────────────────────────────────────────

export function helpText(): string {
  const section = (title: string, rows: Array<[string, string]>): string => {
    const w = Math.max(...rows.map(([k]) => k.length));
    const lines = rows.map(([k, d]) => `  ${k.padEnd(w)}  ${d}`);
    return `${title}\n${lines.join("\n")}`;
  };
  return [
    "mcp-query — the unified MCP CLI",
    "",
    "Usage: mcp-query <verb> [args] [--json|--raw]",
    "",
    section(
      "Tools",
      Object.entries(registryVerbs).map(([k, v]) => [k, v.describe] as [string, string]),
    ),
    "",
    section(
      "Registry",
      Object.entries(REGISTRY_VERBS).map(([k, d]) => [k, d] as [string, string]),
    ),
    "",
    section(
      "Client",
      CLIENT_VERBS.map((k) => [k, CLIENT_DESCRIBE[k]!] as [string, string]),
    ),
    "",
    section("Client flags", [
      ["--answer key=value", "call/prompt: answer an input_required round (repeatable; key = request key or form field). Needs a 2026-07-28 server; without it, pending requests are printed and the exit code is 1"],
      ["--file <ref>", "skill: file within the skill to read (default SKILL.md)"],
      ["--cursor <c>", "events: poll from the cursor a previous poll printed (without it the server starts from now and returns only a cursor)"],
      ["--era auto|legacy", "auto (default): probe server/discover first, fall back to initialize (the probe is bounded; a stdio server is spawned one extra time). legacy: initialize only, no probe. A registry entry's `era` applies when unset"],
    ]),
    "",
    section("Daemon", [
      ["daemon start|status|stop|logs", "Keep-alive daemon: reuse live upstreams across `--daemon` calls"],
      ["<client verb> --daemon", "Route a tools/call/read/prompt/ping through the daemon"],
    ]),
    "",
    "Examples:",
    '  mcp-query add linear https://mcp.linear.app/sse',
    "  mcp-query add --from-domain example.com                 # list advertised servers",
    "  mcp-query add weather --from-domain example.com         # add one (never prompts)",
    "  mcp-query servers --json",
    "  mcp-query tools linear",
    '  mcp-query call linear \'create_issue(title: "Bug", team: "ENG")\'',
    "  mcp-query lint everything            # tool verb by registered name",
    "  mcp-query skills docs-server",
    "  mcp-query skill docs-server skill://pdf-tools/SKILL.md --file references/GUIDE.md",
    "  mcp-query tasks get linear task-1",
    "  mcp-query events ops                                     # event types (events/list)",
    "  mcp-query events ops incident.created severity=P1 --cursor c42   # one events/poll",
    "  mcp-query call linear delete_repo --answer confirm=true   # answer an input_required round (name or form field)",
    "",
  ].join("\n");
}

// ── registry verbs ─────────────────────────────────────────────────────────────

// Flags each registry verb accepts (`header` is collected separately but listed for the
// error message). Client verbs are exempt: `call`/`prompt` pass unknown flags through
// as tool arguments by design.
const REGISTRY_VERB_FLAGS: Record<string, string[]> = {
  add: ["scope", "config", "description", "url", "command", "args", "header", "from-card", "from-domain", "pick", "var", "force", "allow-insecure-localhost", "json", "era"],
  servers: ["json", "config"],
  ls: ["json", "config"],
  remove: ["scope", "config"],
  rm: ["scope", "config"],
  get: ["json", "config"],
  import: ["scope", "config"],
  login: ["scope", "config"],
  logout: ["config"],
  card: ["from-card", "config", "json", "no-live", "strict", "allow-insecure-localhost", "era"],
};

async function runRegistry(verb: string, p: Parsed): Promise<void> {
  rejectUnknownFlags(`mcp-query ${verb}`, p.flags, REGISTRY_VERB_FLAGS[verb] ?? []);
  const scope = (str(p.flags.scope) as Scope | undefined) ?? "home";
  switch (verb) {
    case "add": {
      if (p.flags["from-card"] || p.flags["from-domain"]) {
        if (p.flags.era !== undefined) throw new Error("--era is not supported with --from-card/--from-domain; edit the entry afterwards or add the server directly");
        if ((p.flags["from-card"] && !str(p.flags["from-card"])) || (p.flags["from-domain"] && !str(p.flags["from-domain"]))) throw new Error("--from-card needs a URL and --from-domain needs a domain");
        if (p.flags["from-card"] && p.flags["from-domain"]) throw new Error("use either --from-card or --from-domain, not both");
        if (p.flags.url || p.flags.command || p.positionals[1]) throw new Error("--from-card/--from-domain take their connection from the card; drop the url/--command");
        const flags = {
          name: p.positionals[0],
          fromCard: str(p.flags["from-card"]),
          fromDomain: str(p.flags["from-domain"]),
          pick: str(p.flags.pick),
          vars: str(p.flags.var),
          headers: headersToRecord(p.headers),
          scope,
          config: str(p.flags.config),
          description: str(p.flags.description),
          json: !!p.flags.json,
          force: !!p.flags.force,
          allowInsecureLocalhost: !!p.flags["allow-insecure-localhost"],
        };
        return flags.fromCard ? addFromCard(flags) : addFromDomain(flags);
      }
      const [name, maybeUrl] = p.positionals;
      if (!name) throw new Error("usage: mcp-query add <name> (<url> | --command <c> [--args <a>] | --url <u>) [--header \"K: V\"]…");
      const headers = headersToRecord(p.headers);
      const entry: RegistryEntry = {};
      if (str(p.flags.description)) entry.description = str(p.flags.description);
      if (p.flags.era !== undefined) entry.era = parseEra(str(p.flags.era)) as RegistryEntry["era"]; // pin: a legacy-only server skips the probe on every connect
      const url = maybeUrl && /^https?:\/\//i.test(maybeUrl) ? maybeUrl : str(p.flags.url);
      if (url) {
        entry.url = url;
        entry.type = "http";
        if (Object.keys(headers).length) entry.headers = headers;
      } else if (str(p.flags.command)) {
        entry.command = str(p.flags.command);
        const args = str(p.flags.args);
        if (args) entry.args = args.split(" ").filter(Boolean);
        entry.type = "stdio";
      } else {
        throw new Error("provide a <url> positional, --url <u>, or --command <c> [--args <a>]");
      }
      const path = addServer(name, entry, scope, { config: str(p.flags.config) });
      console.log(`added "${name}" → ${path}`);
      return;
    }
    case "servers":
    case "ls": {
      const list = listServers({ config: str(p.flags.config) });
      if (p.flags.json) {
        console.log(JSON.stringify(list, null, 2));
        return;
      }
      if (!list.length) {
        console.log("no servers registered — add one:  mcp-query add <name> <url|--command …>");
        return;
      }
      const rows = list.map((s) => ({
        name: s.name,
        kind: s.kind,
        entry: s.entry.url ?? `${s.entry.command ?? ""} ${(s.entry.args ?? []).join(" ")}`.trim(),
        era: s.entry.era ?? "auto",
        source: s.source,
      }));
      console.log(formatResult(rows, "human"));
      return;
    }
    case "remove":
    case "rm": {
      const [name] = p.positionals;
      if (!name) throw new Error("usage: mcp-query remove <name>");
      // removeServer only honors `--config` when a scope is given (scope picks the config path);
      // default to "home" so an explicit --config is targeted rather than ignored.
      const rmScope = (str(p.flags.scope) as Scope | undefined) ?? (str(p.flags.config) ? "home" : undefined);
      const path = removeServer(name, rmScope, { config: str(p.flags.config) });
      console.log(path ? `removed "${name}" from ${path}` : `"${name}" not found`);
      return;
    }
    case "get": {
      const [name] = p.positionals;
      if (!name) throw new Error("usage: mcp-query get <name>");
      const entry = getServer(name, { config: str(p.flags.config) });
      if (!entry) {
        console.error(`"${name}" not found`);
        process.exit(1);
      }
      console.log(p.flags.json ? JSON.stringify(entry, null, 2) : formatResult([{ name, ...flatEntry(entry) }], "human"));
      return;
    }
    case "import": {
      const [source] = p.positionals;
      if (!source) throw new Error("usage: mcp-query import <claude|cursor|vscode|path>");
      const servers = importFrom(source);
      let count = 0;
      for (const [name, entry] of Object.entries(servers)) {
        addServer(name, entry, scope, { config: str(p.flags.config) });
        count++;
      }
      console.log(`imported ${count} server${count === 1 ? "" : "s"} from ${source}`);
      return;
    }
    case "login": {
      const [ref] = p.positionals;
      if (!ref) throw new Error("usage: mcp-query login <name|url> [--scope home|project] [--dpop] [--client-metadata-url <url|off>] [--expected-issuer <iss>]");
      const opts = resolveServer(ref, { config: str(p.flags.config) });
      if (!opts.url) throw new Error(`"${ref}" is not an http/sse server (OAuth applies to remote servers only)`);
      console.error(`authenticating ${opts.url} …`);
      await authenticate(opts.url, { dpop: !!p.flags.dpop, expectedIssuer: str(p.flags["expected-issuer"]), clientMetadataUrl: str(p.flags["client-metadata-url"]) });
      console.log(`logged in — tokens cached at ${tokenCachePath(opts.url)}`);
      return;
    }
    case "logout": {
      const [ref] = p.positionals;
      if (!ref) throw new Error("usage: mcp-query logout <name|url>");
      const opts = resolveServer(ref, { config: str(p.flags.config) });
      if (!opts.url) throw new Error(`"${ref}" is not an http/sse server`);
      const path = tokenCachePath(opts.url);
      if (hasCachedAuth(opts.url)) {
        const { unlink } = await import("node:fs/promises");
        await unlink(path).catch(() => {});
        console.log(`logged out — removed ${path}`);
      } else {
        console.log(`no cached tokens for ${opts.url}`);
      }
      return;
    }
    case "card": {
      return showCard({
        ref: p.positionals[0],
        fromCard: str(p.flags["from-card"]),
        config: str(p.flags.config),
        json: !!p.flags.json,
        noLive: !!p.flags["no-live"],
        strict: !!p.flags.strict,
        allowInsecureLocalhost: !!p.flags["allow-insecure-localhost"],
        era: str(p.flags.era),
      });
    }
    default:
      throw new Error(`unknown registry verb "${verb}"`);
  }
}

function headersToRecord(headers: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of headers) {
    const i = item.indexOf(":");
    if (i > 0) out[item.slice(0, i).trim()] = item.slice(i + 1).trim();
  }
  return out;
}

function flatEntry(entry: RegistryEntry): Record<string, string> {
  return {
    kind: entry.url ? (entry.type === "sse" ? "sse" : "http") : "stdio",
    entry: entry.url ?? `${entry.command ?? ""} ${(entry.args ?? []).join(" ")}`.trim(),
    era: entry.era ?? "",
    description: entry.description ?? "",
  };
}

// ── client verbs ────────────────────────────────────────────────────────────────
//
// Client verbs need a different split from registry verbs: only the *connection/output*
// flags are ours to consume — everything else (positionals AND tool-arg flags like
// `--title "Bug"`) must pass through untouched to `call`/`prompt`. So we strip the known
// flags and keep the remaining tokens verbatim (preserving their order).

// Connection + output flags we own. The boolean ones never consume a following token.
const CLIENT_VALUE_FLAGS = new Set(["command", "args", "url", "bearer", "config", "era"]);
const CLIENT_BOOL_FLAGS = new Set(["json", "raw", "schema", "yes", "resources", "prompts", "daemon"]);

interface ClientParse {
  flags: InvokeFlags;
  rest: string[]; // positionals + passthrough tool-arg tokens, in original order
}

export function parseClient(argv: string[], verb?: string): ClientParse {
  const f: InvokeFlags = { headers: [] };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--header") {
      f.headers!.push(argv[++i] ?? "");
    } else if (a === "--answer" && (verb === "call" || verb === "prompt")) {
      // Repeatable; only reserved on the verbs that run input_required rounds, so other verbs keep it as a tool arg.
      (f.answers ??= []).push(argv[++i] ?? "");
    } else if (a === "--file" && verb === "skill") {
      f.file = argv[++i] ?? "";
    } else if (a === "--cursor" && verb === "events") {
      f.cursor = argv[++i] ?? "";
    } else if (a.startsWith("--") && CLIENT_BOOL_FLAGS.has(a.slice(2))) {
      const key = a.slice(2);
      if (key === "json") f.json = true;
      else if (key === "raw") f.raw = true;
      else if (key === "schema") f.schema = true;
      else if (key === "yes") f.yes = true;
      else if (key === "resources") f.resources = true;
      else if (key === "prompts") f.prompts = true;
      else if (key === "daemon") f.daemon = true;
    } else if (a.startsWith("--") && CLIENT_VALUE_FLAGS.has(a.slice(2))) {
      const key = a.slice(2);
      const val = argv[++i] ?? "";
      if (key === "command") f.command = val;
      else if (key === "args") f.args = val;
      else if (key === "url") f.url = val;
      else if (key === "bearer") f.bearer = val;
      else if (key === "config") f.config = val;
      else if (key === "era") f.era = val;
    } else {
      rest.push(a); // positional, or a tool-arg flag like `--title` (kept verbatim)
    }
  }
  return { flags: f, rest };
}

async function runClient(verb: string, argv: string[]): Promise<void> {
  const { flags: f, rest } = parseClient(argv, verb);
  // The first leftover token is the server ref (name | url) UNLESS the connection was given
  // inline via --command/--url. Everything after that is the verb's own arguments.
  const hasInline = !!(f.command || f.url);
  const tokens = [...rest];
  // `tasks get|cancel <server> <taskId>`: the subcommand comes before the server ref.
  const taskSub = verb === "tasks" ? tokens.shift() : undefined;
  let serverRef: string | undefined;
  if (!hasInline && tokens.length) serverRef = tokens.shift();

  // `--daemon` routes tools/call/read/prompt/ping through the keep-alive daemon (session
  // and one-shot stay as they are).
  if (f.daemon && f.answers?.length) throw new Error("--answer is not supported with --daemon (the daemon cannot answer an input_required round)");
  if (f.daemon && verb !== "session") {
    return runClientViaDaemon(verb, serverRef, tokens, f);
  }

  switch (verb) {
    case "tools":
      return client.tools(serverRef, f);
    case "ping":
      return client.ping(serverRef, f);
    case "session":
      return session(serverRef, f);
    case "call": {
      // For a function-call string `'tool(args)'` the tool name comes from the expr, so the
      // single token is BOTH the name source and arg source → leave it in argTokens.
      if (tokens.length === 1 && /^[A-Za-z_][\w.-]*\s*\(/.test(tokens[0]!)) {
        return client.call(serverRef, undefined, tokens, f);
      }
      const toolName = tokens.shift();
      return client.call(serverRef, toolName, tokens, f);
    }
    case "read": {
      const uri = tokens.shift();
      if (!uri) throw new Error("usage: mcp-query read <server> <uri>");
      return client.read(serverRef, uri, f);
    }
    case "skills":
      return client.skills(serverRef, f);
    case "skill": {
      const uri = tokens.shift();
      if (!uri) throw new Error("usage: mcp-query skill <server> <uri> [--file <ref>]");
      return client.skill(serverRef, uri, f);
    }
    case "tasks": {
      const taskId = tokens.shift();
      if ((taskSub !== "get" && taskSub !== "cancel") || !taskId) throw new Error("usage: mcp-query tasks get|cancel <server> <taskId>");
      return client.tasks(serverRef, taskSub, taskId, f);
    }
    case "prompt": {
      const name = tokens.shift();
      if (!name) throw new Error("usage: mcp-query prompt <server> <name> [args…]");
      return client.prompt(serverRef, name, tokens, f);
    }
    case "events":
      return client.events(serverRef, tokens.shift(), tokens, f);
    default:
      throw new Error(`unknown client verb "${verb}"`);
  }
}

// ── daemon ────────────────────────────────────────────────────────────────────────
//
// `mcp-query daemon start|status|stop|logs` manages the keep-alive daemon directly; the
// per-call `--daemon` flag on a client verb routes that one invocation through it.

function modeOf(f: InvokeFlags): OutputMode {
  if (f.raw) return "raw";
  if (f.json) return "json";
  return "human";
}

async function runDaemonVerb(sub: string | undefined, p: Parsed): Promise<void> {
  rejectUnknownFlags(`mcp-query daemon ${sub ?? "status"}`, p.flags, ["json"]);
  switch (sub ?? "status") {
    case "start": {
      await daemonStart();
      console.log("daemon running");
      return;
    }
    case "status": {
      const s = await daemonStatus();
      if (!s.running) {
        console.log(p.flags.json ? JSON.stringify({ running: false }, null, 2) : "daemon not running");
        return;
      }
      if (p.flags.json) {
        console.log(JSON.stringify({ running: true, ...s.status }, null, 2));
        return;
      }
      if (s.error) {
        console.log(`daemon running, but status failed: ${s.error}`);
        return;
      }
      const st = s.status!;
      console.log(`daemon running — uptime ${Math.round(st.uptimeMs / 1000)}s, ${st.servers.length} upstream(s)`);
      if (st.servers.length) {
        console.log(formatResult(st.servers.map((u) => ({ server: u.key, idle: `${Math.round(u.idleMs / 1000)}s` })), "human"));
      }
      return;
    }
    case "stop": {
      const r = await daemonStop();
      console.log(r.stopped ? "daemon stopped" : "daemon not running");
      return;
    }
    case "logs": {
      const { LOG } = await import("./daemon/protocol.js");
      const { existsSync, readFileSync } = await import("node:fs");
      if (!existsSync(LOG)) {
        console.log(`no log yet at ${LOG}`);
        return;
      }
      process.stdout.write(readFileSync(LOG, "utf8"));
      return;
    }
    default:
      throw new Error(`unknown daemon subcommand "${sub}" (use: start | status | stop | logs)`);
  }
}

/** Build the DaemonRequest for a `--daemon` client verb, send it, and render the result. */
async function runClientViaDaemon(verb: string, serverRef: string | undefined, tokens: string[], f: InvokeFlags): Promise<void> {
  const resolved = resolveInvoke(serverRef, f, "mcp-query-daemon");
  // The era travels with the connection options: the daemon keys its upstreams on it.
  const opts = { ...resolved, era: eraFor(f, resolved.era) };
  let req: DaemonRequest;
  switch (verb) {
    case "tools":
      req = { op: "tools", opts };
      break;
    case "ping":
      req = { op: "ping", opts };
      break;
    case "call": {
      // Same name/args split as the one-shot path (function-call string vs flag stream).
      const isExpr = tokens.length === 1 && /^[A-Za-z_][\w.-]*\s*\(/.test(tokens[0]!);
      const explicit = isExpr ? undefined : tokens.shift();
      const parsed = parseCallArgs(explicit, tokens);
      if (!parsed.tool) throw new Error("no tool name — pass `<tool>` or a function-call string `tool(arg: …)`");
      req = { op: "call", opts, tool: parsed.tool, args: parsed.args };
      break;
    }
    case "read": {
      const uri = tokens.shift();
      if (!uri) throw new Error("usage: mcp-query read <server> <uri> --daemon");
      req = { op: "read", opts, uri };
      break;
    }
    case "prompt": {
      const name = tokens.shift();
      if (!name) throw new Error("usage: mcp-query prompt <server> <name> [args…] --daemon");
      const parsed = parseCallArgs(name, tokens);
      req = { op: "prompt", opts, name, args: parsed.args };
      break;
    }
    default:
      throw new Error(`"${verb}" cannot be routed through the daemon`);
  }

  const res = await request(req);
  if (!res.ok) throw new Error(res.error);
  renderDaemonResult(verb, res.result, f);
}

/** Render a daemon op result client-side, honoring --json/--raw, matching the op* renderers. */
function renderDaemonResult(verb: string, result: unknown, f: InvokeFlags): void {
  const mode = modeOf(f);
  switch (verb) {
    case "tools": {
      const list = (result as ToolLike[]) ?? [];
      if (f.schema) return void console.log(JSON.stringify(list, null, 2));
      if (mode === "json" || mode === "raw") return void console.log(JSON.stringify(list.map((t) => ({ name: t.name, description: (t as { description?: string }).description })), null, 2));
      return void console.log(list.map((t) => toolSignature(t)).join("\n\n"));
    }
    case "call": {
      const r = result as { content?: unknown };
      if (mode === "raw") return void console.log(formatResult(r, "raw"));
      if (mode === "json") return void console.log(formatResult(r.content, "json"));
      return void console.log(formatResult(r.content, "human"));
    }
    case "read": {
      const r = result as { contents: Array<{ text?: string; mimeType?: string }> };
      if (mode === "raw") return void console.log(formatResult(r, "raw"));
      if (mode === "json") return void console.log(formatResult(r.contents, "json"));
      return void console.log(r.contents.map((c) => (c.text !== undefined ? c.text : `[blob: ${c.mimeType ?? "binary"}]`)).join("\n"));
    }
    case "prompt": {
      const r = result as { messages: Array<{ role: string; content: { type: string; text?: string } }> };
      if (mode === "raw") return void console.log(formatResult(r, "raw"));
      if (mode === "json") return void console.log(formatResult(r.messages, "json"));
      return void console.log(r.messages.map((m) => `${m.role}: ${m.content.type === "text" ? (m.content.text ?? "") : `[${m.content.type}]`}`).join("\n"));
    }
    case "ping": {
      const { ms } = result as { ms: number };
      if (mode === "json") return void console.log(JSON.stringify({ ok: true, ms }, null, 2));
      return void console.log(`ok (${ms}ms)`);
    }
  }
}

// ── delegation to tool CLIs ──────────────────────────────────────────────────────

/**
 * Nicety: for tool verbs WITHOUT their own subcommands (lint/docs/bench/codegen/inspect),
 * if the first token is a bare word (not a `-flag`), rewrite it to `--server <word>` so
 * `mcp-query lint everything` works.
 *
 * contract/record own their subcommands, and their live-server subcommands take file
 * positionals too — so the bare word AFTER the subcommand is rewritten only when it
 * actually resolves (a registered name or a URL): `mcp-query contract snapshot everything`
 * becomes `snapshot --server everything`, while `mcp-query record inspect tape.json` and
 * `mcp-query contract diff old.json new.json` pass through untouched.
 */
const SERVER_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  contract: new Set(["snapshot", "verify", "diff"]),
  record: new Set(["record"]),
};

export function rewriteToolArgs(verb: string, rest: string[], isRegistered: (name: string) => boolean = (n) => !!getServer(n)): string[] {
  if (subcommandVerbs.has(verb)) {
    const subs = SERVER_SUBCOMMANDS[verb];
    const [sub, word] = rest;
    if (subs && sub && subs.has(sub) && word && !word.startsWith("-") && (/^https?:\/\//i.test(word) || isRegistered(word))) {
      return [sub, "--server", word, ...rest.slice(2)];
    }
    return rest;
  }
  const first = rest[0];
  if (first && !first.startsWith("-")) return ["--server", first, ...rest.slice(1)];
  return rest;
}

async function runTool(verb: string, rest: string[]): Promise<void> {
  // `mcp-query <tool> --help` used to fall through to the tool CLI, which errored with
  // "provide --url or --command" — answer it at the umbrella instead.
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(`mcp-query ${verb} — ${registryVerbs[verb]!.describe}\n`);
    console.log(
      subcommandVerbs.has(verb)
        ? `usage: mcp-query ${verb} <subcommand> [<registered-name> | --command <c> [--args <a>] | --url <u>] [flags]`
        : `usage: mcp-query ${verb} (<registered-name> | --command <c> [--args <a>] | --url <u>) [flags]`,
    );
    return;
  }
  const mod = await registryVerbs[verb]!.load();
  await mod.run(rewriteToolArgs(verb, rest));
}

// ── entry ─────────────────────────────────────────────────────────────────────

export async function run(argv: string[] = process.argv.slice(2)): Promise<void> {
  process.env.MCPQ_UMBRELLA = "1"; // delegated tool CLIs word their hints as mcp-query verbs
  const verb = argv[0];
  const rest = argv.slice(1);

  if (!verb || verb === "help" || verb === "--help" || verb === "-h") {
    console.log(helpText());
    return;
  }

  if (verb === "daemon") return runDaemonVerb(rest[0], parse(rest.slice(1)));
  if (verb in registryVerbs) return runTool(verb, rest);
  if (verb === "servers" || verb === "ls" || verb === "remove" || verb === "rm" || verb in REGISTRY_VERBS) {
    return runRegistry(verb, parse(rest));
  }
  if ((CLIENT_VERBS as readonly string[]).includes(verb)) return runClient(verb, rest);

  console.error(`unknown verb "${verb}"\n`);
  console.error(helpText());
  process.exit(1);
}

// An installed bin is a symlink, so compare real paths (a plain string compare never matches there).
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
    const msg = e instanceof Error ? e.message : String(e);
    // Some servers put the SDK's "MCP error <code>: " prefix in their message and the
    // client-side McpError adds it again — collapse the duplicate for readable output.
    console.error("[mcp-query]", msg.replace(/^(MCP error -?\d+: )\1/, "$1"));
    process.exit(1);
  });
}
