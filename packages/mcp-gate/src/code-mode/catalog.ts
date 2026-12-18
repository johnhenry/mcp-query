// What `gate_search_api` answers: a ranked, bounded view of the tools a caller may see, as TypeScript declarations.
// It reads the same list `tools/list` would show (see GatewayLocalToolContext.listTools), so a tool the gateway
// hides is not here either. Pure: no Node imports.

import { oneLine, propName, toolDeclaration, type DeclTool } from "./dts.js";

export interface CatalogEntry {
  /** The upstream's name for the server and the tool (what `gate.<server>.<tool>` uses). */
  server: string;
  name: string;
  tool: DeclTool;
}

export interface SearchOptions {
  query?: string;
  server?: string;
  /** How many declarations to return at most (the caller's `limit`, already clamped). */
  limit: number;
  offset: number;
  detail: "full" | "brief";
  /** Hard cap on the answer, in characters. */
  maxChars: number;
}

const tokens = (s: string): string[] =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const MAX_RANKED_DESCRIPTION = 2000;

const propertyNames = (schema: unknown): string[] =>
  typeof schema === "object" && schema !== null && typeof (schema as { properties?: unknown }).properties === "object" && (schema as { properties?: unknown }).properties !== null
    ? Object.keys((schema as { properties: Record<string, unknown> }).properties)
    : [];

/** Relevance of one tool to a query: 0 means no match. Name beats server beats description beats argument names; matching every word earns a bonus. */
export function scoreEntry(e: CatalogEntry, query: string): number {
  const q = tokens(query);
  if (!q.length) return 0;
  const full = query.trim().toLowerCase();
  if (full === e.name.toLowerCase() || full === `${e.server}.${e.name}`.toLowerCase()) return 1000;
  const nameTokens = tokens(e.name);
  const nameLower = e.name.toLowerCase();
  const serverTokens = tokens(e.server);
  // Only the start of a description is ranked: an upstream's multi-megabyte description must not make every search slow.
  const descTokens = tokens((e.tool.description ?? "").slice(0, MAX_RANKED_DESCRIPTION)).slice(0, 400);
  const propTokens = propertyNames(e.tool.inputSchema).slice(0, 200).flatMap(tokens);
  let total = 0;
  let matched = 0;
  for (const t of q) {
    let s = 0;
    if (nameTokens.includes(t)) s += 6;
    else if (nameLower.includes(t)) s += 4;
    if (serverTokens.includes(t)) s += 2;
    if (descTokens.includes(t)) s += 2;
    else if (descTokens.some((d) => d.startsWith(t) || (t.length > 3 && d.includes(t)))) s += 1;
    if (propTokens.includes(t)) s += 1;
    if (s > 0) matched++;
    total += s;
  }
  return total === 0 ? 0 : total + (matched === q.length ? 5 : 0);
}

const firstSentence = (text: string | undefined, max = 90): string => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  const end = t.search(/[.!?](\s|$)/);
  return oneLine(end > 0 ? t.slice(0, end + 1) : t, max);
};

/** A server name as it appears in a `//` line or a sentence: one line, so a name with a newline cannot start a line of its own. */
const label = (name: string): string => name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");

const plural = (n: number, word: string) => `${n} ${n === 1 ? word : word.endsWith("ch") ? `${word}es` : `${word}s`}`;

/** `gate.server.tool` as written in code: dot access when both are identifiers, brackets otherwise. */
export const accessPath = (server: string, tool: string): string => {
  const ident = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  return `gate${ident.test(server) ? `.${server}` : `[${JSON.stringify(server)}]`}${ident.test(tool) ? `.${tool}` : `[${JSON.stringify(tool)}]`}`;
};

function overview(entries: CatalogEntry[]): string {
  const by = new Map<string, number>();
  for (const e of entries) by.set(e.server, (by.get(e.server) ?? 0) + 1);
  if (!by.size) return "No tools are available.";
  return [
    `${plural(entries.length, "tool")} on ${plural(by.size, "server")}: ${[...by].map(([s, n]) => `${label(s)} (${n})`).join(", ")}.`,
    "Search with { query } for signatures (add { server } to narrow), or browse one server with { server }.",
  ].join("\n");
}

function brief(list: CatalogEntry[], o: SearchOptions): { lines: string[]; shown: number } {
  const lines: string[] = [];
  let used = 0;
  for (const e of list.slice(o.offset, o.offset + Math.max(o.limit, 1))) {
    const line = `${accessPath(e.server, e.name)} - ${firstSentence(e.tool.description)}`;
    if (used + line.length > o.maxChars && lines.length) break;
    lines.push(line);
    used += line.length + 1;
  }
  return { lines, shown: lines.length };
}

/** Declarations for `list[offset..]`, grouped by server in rank order, stopping before `maxChars`. */
function declare(list: CatalogEntry[], o: SearchOptions): { text: string; shown: number } {
  const groups = new Map<string, string[]>();
  let used = 0;
  let shown = 0;
  for (const e of list.slice(o.offset, o.offset + o.limit)) {
    const decl = toolDeclaration(e.name, e.tool);
    if (used + decl.length + 8 > o.maxChars && shown > 0) break;
    used += decl.length + 8;
    shown++;
    const g = groups.get(e.server) ?? [];
    g.push(decl);
    groups.set(e.server, g);
  }
  const body = [...groups].map(([server, decls]) => `  ${propName(server)}: {\n${decls.map((d) => `    ${d}`).join("\n")}\n  };`).join("\n");
  return { text: `declare const gate: {\n${body}\n};`, shown };
}

/** The text `gate_search_api` returns. Never longer than `maxChars` plus a short header and footer. */
export function searchCatalog(entries: CatalogEntry[], o: SearchOptions): string {
  const servers = [...new Set(entries.map((e) => e.server))];
  if (o.server !== undefined && !servers.includes(o.server)) {
    return `No server named ${JSON.stringify(o.server)}. Servers: ${servers.map(label).join(", ") || "none"}.`;
  }
  const pool = o.server === undefined ? entries : entries.filter((e) => e.server === o.server);
  const q = (o.query ?? "").trim();
  if (!q && o.server === undefined) return overview(entries);

  let ranked: CatalogEntry[];
  if (q) {
    const scored = pool.map((e) => ({ e, s: scoreEntry(e, q) }));
    ranked = scored
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || (a.e.server < b.e.server ? -1 : a.e.server > b.e.server ? 1 : a.e.name < b.e.name ? -1 : 1))
      .map((x) => x.e);
    // A query that is exactly one tool's name (or `server.tool`) means that tool; the looser matches are noise.
    if (ranked.length > 1 && scored.some((x) => x.s >= 1000)) ranked = scored.filter((x) => x.s >= 1000).map((x) => x.e);
    if (!ranked.length) return `No tools match ${JSON.stringify(q)}${o.server ? ` on ${label(o.server)}` : ""}. Try other or fewer words, or browse a server with { server }. Servers: ${servers.map(label).join(", ")}.`;
  } else {
    ranked = [...pool].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  const detail = o.detail;
  let body: string;
  let shown: number;
  if (detail === "brief") {
    const b = brief(ranked, o);
    body = b.lines.join("\n");
    shown = b.shown;
  } else {
    const d = declare(ranked, o);
    body = d.text;
    shown = d.shown;
  }
  const first = o.offset + 1;
  const last = o.offset + shown;
  const counts = new Map<string, number>();
  for (const e of ranked) counts.set(e.server, (counts.get(e.server) ?? 0) + 1);
  const head = `// ${q ? `${plural(ranked.length, "match")} for ${JSON.stringify(q)}` : `${plural(ranked.length, "tool")} on ${label(o.server ?? "")}`}${counts.size > 1 ? ` (${[...counts].map(([s, n]) => `${label(s)}: ${n}`).join(", ")})` : ""}; showing ${first}-${last}.`;
  const more = last < ranked.length ? `\n// ${ranked.length - last} more: pass { offset: ${last} }, or narrow the query.` : "";
  const how = detail === "brief" ? "\n// Add { detail: \"full\" } for signatures." : "";
  return `${head}\n${body}${more}${how}`;
}
