// JSON Schema -> TypeScript declarations, small and dependency-free. It exists to show a model the shape of an
// upstream tool compactly (one line per tool), not to be a validator: anything it does not understand becomes
// `unknown`, never an error. Pure; no Node imports (it is safe in any bundle).

export interface DtsOptions {
  /** How deep an object/array type is expanded before it is cut to `Record<string, unknown>` / `unknown[]`. Default 6. */
  maxDepth?: number;
  /** Longest doc comment kept, in characters. Default 160. */
  maxDescription?: number;
  /** Most `enum` members listed before the type falls back to its base type. Default 24. */
  maxEnum?: number;
}

type Schema = Record<string, unknown>;
interface Ctx {
  root: Schema;
  depthLeft: number;
  /** `$ref` targets being expanded right now (a cycle becomes `unknown`). */
  refs: Set<string>;
  maxDescription: number;
  maxEnum: number;
  /** Shared by every copy of the context: a hostile schema (a few `$ref`s that each expand twice, or 100000 nested `anyOf`) must cost bounded time and stack. */
  work: { nodes: number; level: number };
}

/** Most schema nodes visited, and deepest nesting followed, for one signature. Real tool schemas are far below both. */
const MAX_NODES = 4000;
const MAX_LEVEL = 40;

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const isObj = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

/** A property or method name: bare when it is an identifier, a JSON string otherwise. */
export const propName = (k: string): string => (IDENT.test(k) ? k : JSON.stringify(k));

// One line, the comment terminator defanged, cut to `max` characters.
export function oneLine(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").replace(/\*\//g, "*\\/").trim();
  return t.length > max ? `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…` : t;
}

const doc = (text: unknown, ctx: Ctx): string => (typeof text === "string" && text.trim() ? `/** ${oneLine(text, ctx.maxDescription)} */ ` : "");

function deref(ref: string, root: Schema): Schema | boolean | undefined {
  if (!ref.startsWith("#")) return undefined; // only same-document references
  let cur: unknown = root;
  for (const raw of ref.slice(1).split("/").filter(Boolean)) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isObj(cur) && !Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return isObj(cur) || typeof cur === "boolean" ? cur : undefined;
}

/** True when `t` has a `|` or `&` outside every bracket and string (so it needs parentheses as an array element). */
function hasTopLevelOperator(t: string): boolean {
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === '"') {
      for (i++; i < t.length && t[i] !== '"'; i++) if (t[i] === "\\") i++;
    } else if (c === "{" || c === "[" || c === "(" || c === "<") depth++;
    else if (c === "}" || c === "]" || c === ")" || c === ">") depth--;
    else if (depth === 0 && (c === "|" || c === "&")) return true;
  }
  return false;
}
const wrapArray = (t: string): string => (hasTopLevelOperator(t) ? `Array<${t}>` : `${t}[]`);

const union = (parts: string[]): string => {
  const seen = [...new Set(parts)];
  if (seen.includes("unknown")) return "unknown";
  return seen.length ? seen.join(" | ") : "never";
};

function literal(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
  return "unknown";
}

function objectType(s: Schema, ctx: Ctx): string {
  const props = isObj(s.properties) ? s.properties : {};
  const required = new Set(Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === "string") : []);
  const next: Ctx = { ...ctx, depthLeft: ctx.depthLeft - 1 };
  const members = Object.entries(props).map(([k, v]) => `${isObj(v) ? doc(v.description, ctx) : ""}${propName(k)}${required.has(k) ? "" : "?"}: ${tsOf(v, next)}`);
  const ap = s.additionalProperties;
  if (isObj(ap)) members.push(`[key: string]: ${tsOf(ap, next)}`);
  if (!members.length) return ap === false ? "{}" : isObj(s.properties) ? "{}" : "Record<string, unknown>";
  return `{ ${members.join("; ")} }`;
}

function arrayType(s: Schema, ctx: Ctx): string {
  const next: Ctx = { ...ctx, depthLeft: ctx.depthLeft - 1 };
  const tuple = Array.isArray(s.prefixItems) ? s.prefixItems : Array.isArray(s.items) ? s.items : undefined;
  if (tuple) {
    const rest = isObj(s.items) && Array.isArray(s.prefixItems) ? s.items : isObj(s.additionalItems) ? s.additionalItems : undefined;
    return `[${[...tuple.map((t) => tsOf(t, next)), ...(rest ? [`...${wrapArray(tsOf(rest, next))}`] : [])].join(", ")}]`;
  }
  return s.items === undefined || s.items === true ? "unknown[]" : wrapArray(tsOf(s.items, next));
}

function base(s: Schema, type: string | undefined, ctx: Ctx): string {
  switch (type) {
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
      return ctx.depthLeft <= 0 ? "unknown[]" : arrayType(s, ctx);
    case "object":
      return ctx.depthLeft <= 0 ? "Record<string, unknown>" : objectType(s, ctx);
    default:
      // No (known) `type`: infer from the keywords that are there.
      if (isObj(s.properties) || s.additionalProperties !== undefined) return base(s, "object", ctx);
      if (s.items !== undefined || s.prefixItems !== undefined) return base(s, "array", ctx);
      return "unknown";
  }
}

/** The TypeScript type expression for a JSON Schema (any shape in, `unknown` when it cannot say). Bounded in time and depth whatever the schema. */
function tsOf(input: unknown, ctx: Ctx): string {
  if (--ctx.work.nodes < 0 || ctx.work.level >= MAX_LEVEL) return "unknown";
  ctx.work.level++;
  try {
    return tsOfNode(input, ctx);
  } finally {
    ctx.work.level--;
  }
}

function tsOfNode(input: unknown, ctx: Ctx): string {
  if (input === true) return "unknown";
  if (input === false) return "never";
  if (!isObj(input)) return "unknown";
  let s: Schema = input;

  if (typeof s.$ref === "string") {
    if (ctx.refs.has(s.$ref)) return "unknown";
    const target = deref(s.$ref, ctx.root);
    if (target === undefined) return "unknown";
    const { $ref: _r, ...siblings } = s;
    return tsOf(isObj(target) ? { ...target, ...siblings } : target, { ...ctx, refs: new Set([...ctx.refs, s.$ref]) });
  }

  if ("const" in s) return literal(s.const);
  if (Array.isArray(s.enum)) {
    if (s.enum.length > ctx.maxEnum) {
      const kinds = new Set(s.enum.map((v) => (v === null ? "null" : typeof v)));
      return union([...kinds].map((k) => (k === "number" || k === "string" || k === "boolean" || k === "null" ? k : "unknown")));
    }
    return union(s.enum.map(literal));
  }

  const alts = Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : undefined;
  let out: string;
  if (alts) {
    out = union(alts.map((a) => tsOf(a, ctx)));
  } else if (Array.isArray(s.allOf) && s.allOf.length) {
    const parts = s.allOf.map((a) => tsOf(a, ctx));
    // keep this node's own keywords (properties, ...) as one more member
    const { allOf: _a, ...own } = s;
    if (isObj(own.properties) || own.type !== undefined) parts.push(tsOf(own, ctx));
    const real = [...new Set(parts.filter((p) => p !== "unknown"))];
    out = real.length ? real.map((p) => (p.includes(" | ") ? `(${p})` : p)).join(" & ") : "unknown";
  } else if (Array.isArray(s.type)) {
    out = union(s.type.map((t) => (typeof t === "string" ? base(s, t, ctx) : "unknown")));
  } else {
    out = base(s, typeof s.type === "string" ? s.type : undefined, ctx);
  }
  if (s.nullable === true && out !== "unknown" && out !== "null") out = `${out} | null`;
  return out;
}

const ctxFor = (root: unknown, o: DtsOptions): Ctx => ({
  root: isObj(root) ? root : {},
  depthLeft: o.maxDepth ?? 6,
  refs: new Set(),
  maxDescription: o.maxDescription ?? 160,
  maxEnum: o.maxEnum ?? 24,
  work: { nodes: MAX_NODES, level: 0 },
});

/** The TypeScript type of a JSON Schema, on one line. */
export function schemaToTs(schema: unknown, options: DtsOptions = {}): string {
  return tsOf(schema, ctxFor(schema, options));
}

/** What `toolDeclaration` needs of a tool (an MCP `Tool`, or the part of one that matters here). */
export interface DeclTool {
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string } | undefined;
  _meta?: Record<string, unknown> | undefined;
}

/** Short tags a model should know before calling: read-only, destructive, held for approval. */
export function toolTags(t: DeclTool): string[] {
  return [
    ...(t.annotations?.readOnlyHint === true ? ["read-only"] : []),
    ...(t.annotations?.destructiveHint === true ? ["destructive"] : []),
    ...(t._meta?.requiresApproval === true ? ["asks a person for approval"] : []),
  ];
}

/**
 * One method signature for a tool: a one-line doc comment, then `name(args: {...}): Promise<Result>;`. The argument and result types
 * are expanded as deep as `maxChars` allows (depth 6, then 3, then 1, then plain `Record<string, unknown>`), so a
 * single enormous schema cannot dominate an answer.
 */
export function toolDeclaration(name: string, tool: DeclTool, options: DtsOptions & { maxChars?: number } = {}): string {
  const maxChars = options.maxChars ?? 1200;
  const tags = toolTags(tool);
  const maxDesc = options.maxDescription ?? 160;
  const headline = [tool.description ? oneLine(tool.description, maxDesc * 2) : "", tags.length ? `(${tags.join("; ")})` : ""].filter(Boolean).join(" ");
  const sig = (depth: number): string => {
    const o = { ...options, maxDepth: depth };
    const input = tool.inputSchema;
    const inCtx = ctxFor(input, o);
    const props = isObj(input) && isObj(input.properties) ? Object.keys(input.properties) : [];
    const required = isObj(input) && Array.isArray(input.required) ? input.required : [];
    const args = depth < 0 ? "Record<string, unknown>" : tsOf(input, inCtx);
    const argList = args === "{}" ? "" : `args${required.length === 0 ? "?" : ""}: ${args}`;
    const result = tool.outputSchema === undefined || depth < 0 ? "unknown" : tsOf(tool.outputSchema, ctxFor(tool.outputSchema, o));
    return `${propName(name)}(${argList}): Promise<${result}>;`;
  };
  let line = sig(options.maxDepth ?? 6);
  for (const d of [3, 1, -1]) {
    if (line.length <= maxChars) break;
    line = sig(d);
  }
  return `${headline ? `/** ${oneLine(headline, maxDesc * 2 + 40)} */ ` : ""}${line}`;
}
