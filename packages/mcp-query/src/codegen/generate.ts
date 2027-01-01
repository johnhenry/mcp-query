// Codegen — turn a server's `tools/list` (each tool carries a JSON Schema input)
// into typed TypeScript. This is the MCP analog of OpenAPI/Connect codegen: since
// MCP servers are polyglot and decoupled, types come from the schema, not TS
// inference. Output is a `GeneratedToolMap` + a `ToolName` union that downstream
// typed hooks can key off.

export interface JSONSchema {
  type?: string | string[];
  properties?: Record<string, JSONSchema>;
  required?: string[];
  items?: JSONSchema;
  enum?: unknown[];
  const?: unknown;
  anyOf?: JSONSchema[];
  oneOf?: JSONSchema[];
  additionalProperties?: boolean | JSONSchema;
  description?: string;
}

export interface ToolLike {
  name: string;
  description?: string;
  inputSchema?: JSONSchema;
  outputSchema?: JSONSchema;
}

export interface PromptLike {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; required?: boolean; description?: string }>;
}

/** An entry of `events/list` (events extension). */
export interface EventLike {
  name: string;
  description?: string;
  /** The subscription arguments. */
  inputSchema?: JSONSchema;
  /** `data` of a delivered event. */
  payloadSchema?: JSONSchema;
}

export interface TemplateLike {
  name: string;
  uriTemplate: string;
}

/** Convert a single JSON Schema node to a TS type expression. */
export function jsonSchemaToTS(schema: JSONSchema | undefined, indent = 0): string {
  // A schema comes from the server: `true`, `null` or nonsense promises nothing.
  if (!schema || typeof schema !== "object") return (schema as unknown) === false ? "never" : "unknown";
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(" | ") || "never";
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) return schema.anyOf.map((s) => jsonSchemaToTS(s, indent)).join(" | ");
  if (Array.isArray(schema.oneOf) && schema.oneOf.length) return schema.oneOf.map((s) => jsonSchemaToTS(s, indent)).join(" | ");

  if (schema.type === undefined && !schema.properties && (schema.anyOf || schema.oneOf)) return "unknown"; // an empty or broken list
  if (Array.isArray(schema.type)) {
    const union = schema.type.map((type) => jsonSchemaToTS({ ...schema, type }, indent));
    return [...new Set(union)].join(" | ") || "unknown";
  }
  switch (schema.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `Array<${jsonSchemaToTS(schema.items, indent)}>`;
    case "object":
    case undefined:
      return objectToTS(schema, indent);
    default:
      return "unknown";
  }
}

function objectToTS(schema: JSONSchema, indent: number): string {
  const props = schema.properties;
  if (!props || Object.keys(props).length === 0) {
    return schema.additionalProperties === false ? "Record<string, never>" : "Record<string, unknown>";
  }
  const pad = "  ".repeat(indent + 1);
  const closePad = "  ".repeat(indent);
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const lines = Object.entries(props).map(([key, sub]) => {
    const optional = required.has(key) ? "" : "?";
    const doc = docComment(sub?.description, pad);
    return `${doc}${pad}${tsKey(key)}${optional}: ${jsonSchemaToTS(sub, indent + 1)};`;
  });
  return `{\n${lines.join("\n")}\n${closePad}}`;
}

/** A doc comment line, or nothing without a description (or with one that is no string). */
function docComment(description: unknown, pad: string): string {
  return typeof description === "string" && description ? `${pad}/** ${description.replace(/\*\//g, "*\\/")} */\n` : "";
}

function tsKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

/**
 * TS type for a tool's `result` entry.
 *
 * `useTool`/`useToolResult` resolve with the *whole* `CallToolResult` from the SDK —
 * `structuredContent` sits alongside `content` (and `isError`) on that object, it does
 * not replace it. So when a tool declares an `outputSchema`, we type the result as that
 * full shape with `structuredContent` narrowed to the schema type:
 *
 *   { structuredContent: <schema>; content: unknown[]; isError?: boolean } & Record<string, unknown>
 *
 * `structuredContent` is non-optional because the spec requires tools with an
 * `outputSchema` to return it on success (only `isError` results may omit it) — keeping
 * the happy path (`data.structuredContent.field`) free of non-null assertions. The
 * `Record<string, unknown>` intersection keeps extra result fields (e.g. `_meta`)
 * accessible without widening the typed ones. Tools without an `outputSchema` stay
 * `unknown` — no schema, no claims.
 */
function resultToTS(outputSchema: JSONSchema | undefined): string {
  if (!outputSchema) return "unknown";
  return (
    `{\n` +
    `      /** Typed from the tool's outputSchema. */\n` +
    `      structuredContent: ${jsonSchemaToTS(outputSchema, 3)};\n` +
    `      content: unknown[];\n` +
    `      isError?: boolean;\n` +
    `    } & Record<string, unknown>`
  );
}

/** Emit a full module: GeneratedToolMap + ToolName union + per-tool arg aliases. */
export function generateToolTypes(tools: ToolLike[], opts: { banner?: boolean } = {}): string {
  const banner = opts.banner === false ? "" : "// AUTO-GENERATED by mcp-query codegen. Do not edit.\n\n";
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));

  const entries = sorted
    .map((t) => {
      const doc = docComment(t.description, "  ");
      return `${doc}  ${JSON.stringify(t.name)}: {\n    args: ${jsonSchemaToTS(t.inputSchema, 2)};\n    result: ${resultToTS(t.outputSchema)};\n  };`;
    })
    .join("\n");

  const union = sorted.length ? sorted.map((t) => JSON.stringify(t.name)).join(" | ") : "never";

  return (
    banner +
    `export interface GeneratedToolMap {\n${entries}\n}\n\n` +
    `export type ToolName = ${union};\n\n` +
    `export type ToolArgs<N extends ToolName> = GeneratedToolMap[N]["args"];\n` +
    `export type ToolResult<N extends ToolName> = GeneratedToolMap[N]["result"];\n`
  );
}

/** Emit a PromptArgs map: each prompt → its (string-valued) argument record. */
export function generatePromptTypes(prompts: PromptLike[]): string {
  if (!prompts.length) return "";
  const sorted = [...prompts].sort((a, b) => a.name.localeCompare(b.name));
  const entries = sorted
    .map((p) => {
      const fields = (p.arguments ?? [])
        .map((a) => `    ${/^[A-Za-z_$][\w$]*$/.test(a.name) ? a.name : JSON.stringify(a.name)}${a.required ? "" : "?"}: string;`)
        .join("\n");
      return `  ${JSON.stringify(p.name)}: {\n${fields || "    [k: string]: string;"}\n  };`;
    })
    .join("\n");
  return `export interface GeneratedPromptMap {\n${entries}\n}\n\nexport type PromptName = ${sorted
    .map((p) => JSON.stringify(p.name))
    .join(" | ")};\n`;
}

/**
 * Emit a GeneratedEventMap: each event type → its subscription `args` (from `inputSchema`) and the `data` of a delivered
 * event (from `payloadSchema`; `Record<string, unknown>` without one). The types say what the server promises: events
 * are not checked against `payloadSchema` at run time.
 */
export function generateEventTypes(events: EventLike[]): string {
  if (!events.length) return "";
  // A name listed twice: the first entry counts, as it does for `client.events`.
  const sorted = events.filter((e, i) => events.findIndex((x) => x.name === e.name) === i).sort((a, b) => a.name.localeCompare(b.name));
  const loose: JSONSchema = { type: "object" };
  const entries = sorted
    .map((e) => {
      const doc = docComment(e.description, "  ");
      return `${doc}  ${JSON.stringify(e.name)}: {\n    args: ${jsonSchemaToTS(e.inputSchema ?? loose, 2)};\n    data: ${jsonSchemaToTS(e.payloadSchema ?? loose, 2)};\n  };`;
    })
    .join("\n");
  return (
    `export interface GeneratedEventMap {\n${entries}\n}\n\n` +
    `export type EventName = ${sorted.map((e) => JSON.stringify(e.name)).join(" | ")};\n\n` +
    `export type EventArgs<N extends EventName> = GeneratedEventMap[N]["args"];\n` +
    `export type EventData<N extends EventName> = GeneratedEventMap[N]["data"];\n`
  );
}

/** Emit a union of resource-template URIs. */
export function generateTemplateTypes(templates: TemplateLike[]): string {
  if (!templates.length) return "";
  const union = templates.map((t) => JSON.stringify(t.uriTemplate)).join(" | ");
  return `export type ResourceTemplateUri = ${union};\n`;
}
