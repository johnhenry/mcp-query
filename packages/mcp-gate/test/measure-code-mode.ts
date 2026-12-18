// Measures what code mode saves, with real gates and a real sandbox (run: `npx tsx test/measure-code-mode.ts`).
// Sizes are bytes of JSON text; "tokens" are bytes / 4, the usual rough estimate (no tokenizer is involved).
//  1. the tool list a model is given: ~150 plain tools vs the two code-mode tools (and one typical search answer);
//  2. a chain of six dependent calls: what passes through the model with plain calls vs one gate_execute.
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createGate, type GateConfig } from "../src/index.js";
import { bigCatalogTools } from "./helpers/bigCatalog.js";
import { rawUpstream, type RawTool } from "./helpers/rawUpstream.js";

const bytes = (v: unknown) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v));
const tok = (n: number) => Math.round(n / 4);

// The six-call workflow's data: payloads of the size a code-hosting server really returns.
const lorem = (n: number, seed: string) => (seed + " lorem ipsum dolor sit amet consectetur ").repeat(Math.ceil(n / 40)).slice(0, n);
const changes = Array.from({ length: 50 }, (_, i) => ({
  id: `chg-${String(i).padStart(3, "0")}`,
  title: `Change ${i}: ${lorem(50, "t" + i)}`,
  author: `user${i % 7}`,
  state: i % 3 === 0 ? "open" : i % 3 === 1 ? "merged" : "draft",
  updated_at: "2026-12-1" + (i % 10) + "T10:00:00Z",
  files_changed: 3 + (i % 11),
  description: lorem(220, "d" + i),
}));
const WORKFLOW: RawTool[] = [
  { name: "list_changes", description: "List changes in a repository.", inputSchema: { type: "object", properties: { repo: { type: "string" }, state: { type: "string" } }, required: ["repo"] }, handler: () => ({ structuredContent: { items: changes } }) },
  { name: "get_change", description: "Fetch one change.", inputSchema: { type: "object", properties: { repo: { type: "string" }, change_id: { type: "string" } }, required: ["repo", "change_id"] }, handler: (a) => ({ structuredContent: { id: a.change_id, title: "T", body: lorem(2500, "body"), reviewers: ["a", "b", "c"], labels: ["x", "y"], base: "main" } }) },
  { name: "get_change_diff", description: "Fetch the diff of a change.", inputSchema: { type: "object", properties: { repo: { type: "string" }, change_id: { type: "string" } }, required: ["repo", "change_id"] }, handler: () => ({ structuredContent: { diff: lorem(14000, "+ added line\n- removed line\n"), files: 8 } }) },
  { name: "list_check_runs", description: "List CI check runs of a change.", inputSchema: { type: "object", properties: { repo: { type: "string" }, change_id: { type: "string" } }, required: ["repo", "change_id"] }, handler: () => ({ structuredContent: { runs: Array.from({ length: 12 }, (_, i) => ({ name: `check-${i}`, status: i === 7 ? "failed" : "passed", log_url: "https://ci.example/runs/" + i, summary: lorem(160, "run" + i) })) } }) },
  { name: "get_review_health", description: "Summarise review health of a change.", inputSchema: { type: "object", properties: { repo: { type: "string" }, change_id: { type: "string" } }, required: ["repo", "change_id"] }, handler: () => ({ structuredContent: { approvals: 1, requested: 2, blockers: ["check-7 failed"], stale_days: 3 } }) },
  { name: "post_review_comment", description: "Post a review comment on a change.", inputSchema: { type: "object", properties: { repo: { type: "string" }, change_id: { type: "string" }, body: { type: "string" } }, required: ["repo", "change_id", "body"] }, handler: () => ({ structuredContent: { posted: true, id: "c-1" } }) },
];

async function gateFor(codeMode: GateConfig["codeMode"]) {
  const up = rawUpstream([...bigCatalogTools().filter((t) => !WORKFLOW.some((w) => w.name === t.name)), ...WORKFLOW], "jj");
  const gate = await createGate({ audit: () => {}, upstreams: { jj: { transport: up.transport } }, codeMode });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await gate.server.connect(st);
  const consumer = new Client({ name: "measure", version: "1" }, { capabilities: {} });
  await consumer.connect(ct);
  return { gate, consumer, up, close: async () => { await consumer.close(); await gate.close(); await up.close(); } };
}
const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;

const plain = await gateFor(undefined);
const only = await gateFor("only");

// 1. the tool list
const plainList = (await plain.consumer.listTools()).tools;
const codeList = (await only.consumer.listTools()).tools;
const search = textOf(await only.consumer.callTool({ name: "gate_search_api", arguments: { query: "change diff review" } }));
const list = { plain: bytes(plainList), code: bytes(codeList), search: bytes(search) };

// 2. the workflow, as a model would run it: each call is one round trip. A model writes the arguments (output) and reads the result (input).
const call = async (c: Client, name: string, args: Record<string, unknown>) => {
  const out = bytes({ name, arguments: args });
  const res = textOf(await c.callTool({ name, arguments: args }));
  return { out, in: bytes(res), res: JSON.parse(res) };
};
let plainOut = 0;
let plainIn = 0;
const step = async (name: string, args: Record<string, unknown>) => {
  const r = await call(plain.consumer, `jj.${name}`, args);
  plainOut += r.out;
  plainIn += r.in;
  return r.res;
};
const repo = "acme/app";
const open = (await step("list_changes", { repo, state: "open" })).items.find((c: { state: string }) => c.state === "open");
await step("get_change", { repo, change_id: open.id });
await step("get_change_diff", { repo, change_id: open.id });
const checks = await step("list_check_runs", { repo, change_id: open.id });
await step("get_review_health", { repo, change_id: open.id });
const failed = checks.runs.filter((r: { status: string }) => r.status === "failed").map((r: { name: string }) => r.name);
await step("post_review_comment", { repo, change_id: open.id, body: `Blocked by failing checks: ${failed.join(", ")}` });

const program = `const repo = "acme/app";
const { items } = await gate.jj.list_changes({ repo, state: "open" });
const change = items.find((c) => c.state === "open");
const [detail, diff, checks, health] = await Promise.all([
  gate.jj.get_change({ repo, change_id: change.id }),
  gate.jj.get_change_diff({ repo, change_id: change.id }),
  gate.jj.list_check_runs({ repo, change_id: change.id }),
  gate.jj.get_review_health({ repo, change_id: change.id }),
]);
const failed = checks.runs.filter((r) => r.status === "failed").map((r) => r.name);
await gate.jj.post_review_comment({ repo, change_id: change.id, body: "Blocked by failing checks: " + failed.join(", ") });
return { change: change.id, files: diff.files, failed, blockers: health.blockers };`;
const exec = await call(only.consumer, "gate_execute", { code: program });
const code = { out: exec.out, in: exec.in, ok: exec.res.ok, calls: exec.res.calls };

const row = (label: string, v: number) => `| ${label} | ${v.toLocaleString("en-US")} | ~${tok(v).toLocaleString("en-US")} |`;
console.log(`tools in the gate: ${plainList.length} (plain list) vs ${codeList.length} (code mode only)\n`);
console.log("### What a model is sent at the start of every turn\n");
console.log("| | bytes | tokens (bytes/4) |\n|---|---:|---:|");
console.log(row(`plain tools/list (${plainList.length} tools)`, list.plain));
console.log(row("code mode tools/list (2 tools)", list.code));
console.log(row("one typical gate_search_api answer", list.search));
console.log(row("code mode, list + one search", list.code + list.search));
console.log(`\nsaving at the start: ${(100 - ((list.code + list.search) / list.plain) * 100).toFixed(1)}%\n`);
console.log("### A chain of six dependent calls (list -> get -> diff -> checks -> health -> comment)\n");
console.log("| | model writes | model reads | total through the model | tokens |\n|---|---:|---:|---:|---:|");
console.log(`| six plain tool calls | ${plainOut} | ${plainIn.toLocaleString("en-US")} | ${(plainOut + plainIn).toLocaleString("en-US")} | ~${tok(plainOut + plainIn).toLocaleString("en-US")} |`);
console.log(`| one gate_execute | ${code.out} | ${code.in} | ${(code.out + code.in).toLocaleString("en-US")} | ~${tok(code.out + code.in).toLocaleString("en-US")} |`);
console.log(`\nthe one program made ${code.calls} tool calls (ok: ${code.ok}); the upstream saw ${only.up.calls.length}, the plain run ${plain.up.calls.length}`);
console.log(`result returned to the model: ${JSON.stringify(exec.res.result)}`);
await plain.close();
await only.close();
