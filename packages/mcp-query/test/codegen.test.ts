import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { jsonSchemaToTS, generateEventTypes, generateToolTypes, generatePromptTypes, generateTemplateTypes } from "../src/codegen/generate.js";
import { generateFromClient } from "../src/codegen/cli.js";
import { Client } from "@modelcontextprotocol/client";
import { MockMCPServer } from "../src/testing/mockServer.js";

describe("jsonSchemaToTS", () => {
  it("maps primitives", () => {
    expect(jsonSchemaToTS({ type: "string" })).toBe("string");
    expect(jsonSchemaToTS({ type: "integer" })).toBe("number");
    expect(jsonSchemaToTS({ type: "boolean" })).toBe("boolean");
  });

  it("maps enums to string literal unions", () => {
    expect(jsonSchemaToTS({ enum: ["a", "b"] })).toBe('"a" | "b"');
  });

  it("maps arrays", () => {
    expect(jsonSchemaToTS({ type: "array", items: { type: "string" } })).toBe("Array<string>");
  });

  it("maps objects with required/optional fields", () => {
    const out = jsonSchemaToTS({
      type: "object",
      properties: { title: { type: "string" }, count: { type: "number" } },
      required: ["title"],
    });
    expect(out).toContain("title: string;");
    expect(out).toContain("count?: number;");
  });

  it("maps a list of types to a union, and const to its literal", () => {
    expect(jsonSchemaToTS({ type: ["string", "null"] })).toBe("string | null");
    expect(jsonSchemaToTS({ type: ["integer", "number"] })).toBe("number");
    expect(jsonSchemaToTS({ const: "P1" })).toBe('"P1"');
    expect(jsonSchemaToTS({ type: ["array", "null"], items: { type: "string" } })).toBe("Array<string> | null");
  });

  it("a schema that says nothing usable is unknown, and never breaks the module", () => {
    expect(jsonSchemaToTS({ anyOf: [] })).toBe("unknown");
    const odd = { type: "object", properties: { a: null, b: true, c: false, d: { type: "string", description: 7 } }, required: null } as never;
    expect(jsonSchemaToTS(odd)).toBe("{\n  a?: unknown;\n  b?: unknown;\n  c?: never;\n  d?: string;\n}");
  });

  it("maps anyOf to a union", () => {
    expect(jsonSchemaToTS({ anyOf: [{ type: "string" }, { type: "number" }] })).toBe("string | number");
  });
});

describe("generateToolTypes", () => {
  const code = generateToolTypes([
    {
      name: "github.create_issue",
      description: "Create an issue",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          labels: { type: "array", items: { type: "string" } },
          priority: { enum: ["low", "high"] },
        },
        required: ["title"],
      },
    },
    { name: "fs.read", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    {
      name: "get-structured-content",
      description: "Returns structured weather data",
      inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      outputSchema: {
        type: "object",
        properties: {
          temperature: { type: "number", description: "Temperature in celsius" },
          conditions: { type: "string" },
        },
        required: ["temperature", "conditions"],
      },
    },
  ]);

  it("emits a tool map, a name union, and arg helpers", () => {
    expect(code).toContain("export interface GeneratedToolMap");
    expect(code).toContain('"github.create_issue"');
    expect(code).toContain("export type ToolName =");
    expect(code).toContain("export type ToolArgs<N extends ToolName>");
  });

  it("keeps result: unknown for tools without an outputSchema", () => {
    expect(code).toContain("result: unknown;");
  });

  it("types result.structuredContent from the tool's outputSchema", () => {
    expect(code).toContain("structuredContent: {");
    expect(code).toContain("/** Temperature in celsius */");
    expect(code).toContain("temperature: number;");
    expect(code).toContain("conditions: string;");
    // structuredContent sits alongside content on a CallToolResult, so the full
    // result shape is emitted (with extra fields still reachable as unknown).
    expect(code).toContain("content: unknown[];");
    expect(code).toContain("isError?: boolean;");
    expect(code).toContain("} & Record<string, unknown>;");
  });

  it("produces output that compiles as valid TypeScript under --strict", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-query-gen-"));
    const file = join(dir, "gen.ts");
    writeFileSync(file, code, "utf8");
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      module: ts.ModuleKind.NodeNext,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program).filter((d) => d.file?.fileName === file);
    const messages = diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    expect(messages).toEqual([]);
  }, 120_000); // a full TS program compile; extra slow under coverage instrumentation
});

describe("generatePromptTypes", () => {
  it("emits a prompt map with required/optional string args", () => {
    const out = generatePromptTypes([
      { name: "greet", arguments: [{ name: "name", required: true }, { name: "lang" }] },
    ]);
    expect(out).toContain("GeneratedPromptMap");
    expect(out).toContain("name: string;");
    expect(out).toContain("lang?: string;");
    expect(out).toContain("export type PromptName =");
  });
});

describe("generateTemplateTypes", () => {
  it("emits a union of template URIs", () => {
    expect(generateTemplateTypes([{ name: "t", uriTemplate: "db://{table}" }])).toContain('"db://{table}"');
  });
});

/** Compile `source` under --strict, next to the package so its imports resolve; returns the error messages. */
function compile(source: string): string[] {
  const file = fileURLToPath(new URL("./__generated-events.ts", import.meta.url)); // never written: served from memory
  const options: ts.CompilerOptions = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, lib: ["lib.es2023.d.ts", "lib.dom.d.ts"], jsx: ts.JsxEmit.ReactJSX, moduleResolution: ts.ModuleResolutionKind.NodeNext, module: ts.ModuleKind.NodeNext };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists } = host;
  host.fileExists = (f) => f === file || fileExists(f);
  host.getSourceFile = (f, ...rest) => (f === file ? ts.createSourceFile(f, source, ts.ScriptTarget.ES2022) : getSourceFile(f, ...rest));
  return ts
    .getPreEmitDiagnostics(ts.createProgram([file], options, host))
    .filter((d) => d.file?.fileName === file)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

const EVENT_TYPES = [
  {
    name: "incident.created",
    description: "An incident */ was opened",
    inputSchema: { type: "object", properties: { severity: { enum: ["P1", "P2"] } } },
    payloadSchema: { type: "object", properties: { id: { type: "string" }, owner: { type: ["string", "null"] } }, required: ["id", "owner"] },
  },
  { name: "deploy.done" },
];

describe("generateEventTypes", () => {
  const code = generateEventTypes(EVENT_TYPES as never);

  it("emits args from inputSchema and data from payloadSchema, and nothing without event types", () => {
    expect(code).toContain('export type EventName = "deploy.done" | "incident.created";');
    expect(code).toContain("owner: string | null;");
    expect(code).toMatch(/"deploy\.done": \{\n {4}args: Record<string, unknown>;\n {4}data: Record<string, unknown>;/);
    expect(generateEventTypes([])).toBe("");
  });

  it("takes the first of two events with one name, and a description only if it is a string", () => {
    const two = generateEventTypes([{ name: "e", description: { x: 1 }, payloadSchema: { type: "object", properties: { a: { anyOf: [] } } } }, { name: "e", description: "second" }] as never);
    expect(two).toContain('export type EventName = "e";');
    expect(two).toContain("a?: unknown;");
    expect(two).not.toMatch(/second|\/\*\*/);
  });

  it("types the data of an event through createTypedHooks, and refuses a wrong field", () => {
    const use = (body: string) => `${code}
import { createTypedHooks } from "../src/react/index.js";
const { useEvents } = createTypedHooks<Record<never, never>, GeneratedEventMap>();
export function use() {
  const r = useEvents("ops", "incident.created", { severity: "P1" }, { onEvent: (e) => void (e.data.owner satisfies string | null) });
  const first = r.events[0]!;
  ${body}
}
export const d: EventData<"incident.created"> = { id: "a", owner: null };
`;
    expect(compile(use("return first.data.id satisfies string;"))).toEqual([]);
    expect(compile(use("return first.data.nope;")).join()).toContain("nope");
    expect(compile(use('return useEvents("ops", "incident.created", { severity: "P9" });')).join()).toContain("P9");
  }, 120_000);
});

describe("generateFromClient", () => {
  it("adds the event types of every events/list page on a 2026-07-28 connection", async () => {
    const mock = new MockMCPServer({ tools: [{ name: "t" }], events: { types: EVENT_TYPES as never, listPageSize: 1 } });
    const client = new Client({ name: "t", version: "0" }, { capabilities: {}, versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(mock.transport());
    const code = await generateFromClient(client);
    expect(code).toContain("GeneratedEventMap");
    expect(code).toContain('"incident.created"');
    expect(code).toContain('"deploy.done"');
    expect(mock.events!.listCalls).toBe(2);
    await client.close();
  });

  it("leaves event types out with a note when events/list fails", async () => {
    const note = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = () => Promise.reject(new Error("no such method"));
    const code = await generateFromClient({ getServerCapabilities: () => ({ extensions: { "io.modelcontextprotocol/events": {} } }), request } as never);
    expect(code).not.toContain("GeneratedEventMap");
    expect(note.mock.calls.join()).toMatch(/events\/list failed \(no such method\).*--negotiate auto/);
    note.mockRestore();
  });

  it("drains a paginated tools/list and generates all tool names", async () => {
    const mock = new MockMCPServer({
      tools: Array.from({ length: 12 }, (_, i) => ({
        name: `tool_${i}`,
        inputSchema: { type: "object", properties: { x: { type: "number" } } },
      })),
      pageSize: 5,
    });
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    await client.connect(mock.transport());
    const code = await generateFromClient(client);
    for (let i = 0; i < 12; i++) expect(code).toContain(`"tool_${i}"`);
    await client.close();
  });
});
