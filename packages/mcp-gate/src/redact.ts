// DLP redaction — a RequestInterceptor that rewrites matching substrings in every result
// (tool content, resource text, structured output) and in the message and data of an error an
// upstream answered with, before either reaches the agent. This is
// the one piece the gate adds beyond mcp-query's stock interceptors.

import { isInputRequiredResult, isTaskShaped, type AnswerFilter, type Operation, type RequestInterceptor } from "@johnhenry/mcp-query";
import { eventOf } from "./config.js";

export interface RedactRule {
  /** A RegExp (use the `g` flag) or a string compiled to a global RegExp. */
  pattern: RegExp | string;
  /** Replacement. Default "[REDACTED]" (or `RedactOptions.defaultReplacement`). */
  replacement?: string;
  /**
   * RegExp flags (`g`, `i`, `m`, `s`, `u`, ...). Replaces a RegExp pattern's own flags; `g` is
   * always added (rules are global). Validated with `new RegExp` by `validateGateConfig`.
   */
  flags?: string;
}

export interface RedactOptions {
  /** Replacement for rules without their own `replacement`. Default "[REDACTED]". */
  defaultReplacement?: string;
}

interface Compiled {
  re: RegExp;
  replacement: string;
}

function compile(rules: RedactRule[], options?: RedactOptions): Compiled[] {
  const fallback = options?.defaultReplacement ?? "[REDACTED]";
  return rules.map((r) => {
    const source = typeof r.pattern === "string" ? r.pattern : r.pattern.source;
    let re: RegExp;
    if (r.flags !== undefined) re = new RegExp(source, r.flags.includes("g") ? r.flags : r.flags + "g");
    else re = typeof r.pattern === "string" ? new RegExp(source, "g") : r.pattern;
    return { re, replacement: r.replacement ?? fallback };
  });
}

function redactDeep(value: unknown, rules: Compiled[], seen?: { changed: boolean }): unknown {
  if (typeof value === "string") {
    let s = value;
    for (const r of rules) s = s.replace(r.re, r.replacement);
    if (seen && s !== value) seen.changed = true;
    return s;
  }
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, rules, seen));
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value; // raw bytes: see redact() for skill files
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, rules, seen);
    return out;
  }
  return value;
}

/** How far down a chain of `cause`s an error is rewritten; deeper causes are dropped rather than passed on unread. */
const MAX_CAUSE_DEPTH = 4;

/**
 * What a failed operation rejected with, with the rules applied to the text a consumer can read: `message`, `data`,
 * `stack` (it repeats the message), `uri` and `cause`. An Error stays the same class with the same `code`, `name` and other
 * fields, so `instanceof` checks, the circuit breaker and the wire error code are unaffected. When no rule matches,
 * the original error is returned as it is.
 */
function redactError(e: unknown, rules: Compiled[], depth = 0): unknown {
  const seen = { changed: false };
  if (!(e instanceof Error)) {
    if (typeof e !== "string" && (e === null || typeof e !== "object")) return e;
    const scrubbed = redactDeep(e, rules, seen);
    return seen.changed ? scrubbed : e;
  }
  const fields: Record<string, unknown> = {};
  for (const k of ["message", "stack", "data", "uri"] as const) {
    const v = (e as unknown as Record<string, unknown>)[k];
    if (v !== undefined) fields[k] = redactDeep(v, rules, seen);
  }
  if (e.cause !== undefined) {
    fields.cause = depth >= MAX_CAUSE_DEPTH ? undefined : redactError(e.cause, rules, depth + 1);
    if (fields.cause !== e.cause) seen.changed = true;
  }
  if (!seen.changed) return e;
  const out = Object.create(Object.getPrototypeOf(e) as object) as Error;
  Object.defineProperties(out, Object.getOwnPropertyDescriptors(e));
  for (const [k, value] of Object.entries(fields)) {
    Object.defineProperty(out, k, { value, writable: true, configurable: true, enumerable: Object.getOwnPropertyDescriptor(e, k)?.enumerable ?? false });
  }
  try {
    // A platform error (a DOMException) reads `name` and `code` through getters that refuse a copy.
    void out.name;
    void (out as { code?: unknown }).code;
  } catch {
    const plain = new Error(String(fields.message ?? ""), fields.cause !== undefined ? { cause: fields.cause } : undefined);
    plain.name = e.name;
    const code = (e as { code?: unknown }).code;
    if (code !== undefined) (plain as { code?: unknown }).code = code;
    if (typeof fields.stack === "string") plain.stack = fields.stack;
    return plain;
  }
  return out;
}

function redactTrackedDeep(value: unknown, rules: Compiled[], path: string, changed: string[]): unknown {
  if (typeof value === "string") {
    let s = value;
    for (const r of rules) s = s.replace(r.re, r.replacement);
    if (s !== value) changed.push(path);
    return s;
  }
  if (Array.isArray(value)) return value.map((v, i) => redactTrackedDeep(v, rules, `${path}[${i}]`, changed));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactTrackedDeep(v, rules, path ? `${path}.${k}` : k, changed);
    return out;
  }
  return value;
}

/**
 * Like `redactValue`, but also reports WHERE it changed something: dotted paths (`q0.content.token`,
 * `a[2]`), never the values. For audit trails that must say what was scrubbed without leaking it.
 */
export function redactTracked<T = unknown>(rules: RedactRule[], value: T, options?: RedactOptions): { value: T; paths: string[] } {
  const paths: string[] = [];
  const out = redactTrackedDeep(value, compile(rules, options), "", paths) as T;
  return { value: out, paths };
}

/**
 * Redact a value (string, array, plain object, nested) with the same rules the `redact`
 * interceptor applies to results. Pure and synchronous: e.g. scrub a recorded cassette or a
 * log payload before it is stored (#65).
 */
export function redactValue<T = unknown>(rules: RedactRule[], value: T, options?: RedactOptions): T {
  return redactDeep(value, compile(rules, options)) as T;
}

const TASK_WORDS = new Set<unknown>(["working", "input_required", "completed", "failed", "cancelled", "task", "complete"]);
/** ISO 8601 with at most microseconds: a longer run of digits could be anything. */
const TIMESTAMP = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d{1,6})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
const isTimestamp = (v: unknown) => typeof v === "string" && TIMESTAMP.test(v);

/** What routes a task snapshot or an `input_required` round, as long as it is what it should be. Everything else is content. */
const ROUTES: Record<string, (v: unknown, round: boolean) => boolean> = {
  taskId: (v) => typeof v === "string",
  // Opaque upstream state, echoed byte for byte on the retry of a round.
  requestState: (v, round) => round && typeof v === "string",
  status: (v) => TASK_WORDS.has(v),
  resultType: (v) => TASK_WORDS.has(v),
  createdAt: isTimestamp,
  lastUpdatedAt: isTimestamp,
};

function redactRouted(result: unknown, round: boolean, rules: Compiled[]): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return redactDeep(result, rules);
  return Object.fromEntries(Object.entries(result).map(([k, v]) => [k, Object.hasOwn(ROUTES, k) && ROUTES[k]!(v, round) ? v : redactDeep(v, rules)]));
}

/** What routes an event or a subscription and is echoed back byte for byte (cursor, ids), is matched against the policy (names), or is a schema. */
const EVENT_ROUTING = ["eventId", "name", "timestamp", "cursor"] as const;
const EVENT_TYPE_ROUTING = ["name", "delivery", "inputSchema", "payloadSchema"] as const;
const EVENT_ENVELOPE_ROUTING = ["id", "cursor", "nextCursor", "refreshBefore"] as const;

function redactExcept(value: unknown, skip: readonly string[], rules: Compiled[]): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return redactDeep(value, rules);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, skip.includes(k) ? v : redactDeep(v, rules)]));
}

/** An `events/*` result: `data` (and everything else an upstream wrote) is content; the routing fields are not. */
function redactEvents(result: unknown, list: boolean, rules: Compiled[]): unknown {
  const each = (items: unknown[]) => items.map((e) => redactExcept(e, list ? EVENT_TYPE_ROUTING : EVENT_ROUTING, rules));
  if (Array.isArray(result)) return each(result);
  if (!result || typeof result !== "object") return redactDeep(result, rules);
  const { events, ...envelope } = result as { events?: unknown };
  return { ...(redactExcept(envelope, EVENT_ENVELOPE_ROUTING, rules) as object), ...(events === undefined ? {} : { events: Array.isArray(events) ? each(events) : redactDeep(events, rules) }) };
}

/** What a result becomes under the rules; `op` is the operation that returned it. */
function redactAnswer(result: unknown, op: Pick<Operation, "kind" | "target" | "method" | "args">, rules: Compiled[]): unknown {
  // Catalog views are not content (a pattern must not rewrite a tool name the router resolves).
  if (op.kind === "list") return result;
  // Skills are never redacted (owner decision, #82): a skill file's manifest digest covers its exact
  // bytes, so a rewrite would break verification for everyone downstream. Policy may allow, deny or
  // hold a whole skill for approval; it never edits one. (A skill file read as a plain resource is the same file.)
  if (op.kind === "skill" || (op.kind === "read" && op.target.startsWith("skill://"))) return result;
  const event = eventOf(op);
  if (event) return redactEvents(result, event.list, rules);
  // A tasks-extension result, the handle a task-augmented `tools/call` returns, or an MRTR `input_required` round:
  // everything but what routes it. That a result looks like one says nothing about what else is in it.
  const round = op.kind !== "task" && isInputRequiredResult(result);
  if (op.kind === "task" || round || isTaskShaped(result)) return redactRouted(result, round, rules);
  return redactDeep(result, rules);
}

/** `callToolTask`'s handle: its functions give out what the client keeps, and its `taskId` routes. No JSON answer has functions. */
const isTaskHandle = (v: unknown) => typeof (v as { result?: unknown } | null)?.result === "function";

/**
 * The rules in both places the gate's client needs them: `filter`, for what the client caches and hands out past the chain,
 * and `interceptor`, for everything else. What `filter` has redacted the interceptor leaves alone: a replacement can match again.
 */
export function redactor(rules: RedactRule[], options?: RedactOptions): { interceptor: RequestInterceptor; filter: AnswerFilter } {
  const compiled = compile(rules, options);
  const done = new WeakSet<object>();
  const once = (value: unknown, apply: () => unknown): unknown => {
    if (value !== null && typeof value === "object" && done.has(value)) return value;
    const out = apply();
    if (out !== value && out !== null && typeof out === "object") done.add(out);
    return out;
  };
  const filter: AnswerFilter = {
    answer: (value, op) => once(value, () => redactAnswer(value, op, compiled)),
    // An upstream can put anything in the message (and `data`) of a JSON-RPC error: it is content too (#140).
    error: (err) => once(err, () => redactError(err, compiled)),
  };
  const interceptor: RequestInterceptor = async (op, next) => {
    let result: unknown;
    try {
      result = await next(op);
    } catch (e) {
      throw filter.error(e);
    }
    return op.kind === "call" && isTaskHandle(result) ? result : filter.answer(result, op);
  };
  return { interceptor, filter };
}

/** The rules as an interceptor for a client of your own. What runs past the chain (cache, hooks, task polls) it does not see. */
export function redact(rules: RedactRule[], options?: RedactOptions): RequestInterceptor {
  return redactor(rules, options).interceptor;
}
