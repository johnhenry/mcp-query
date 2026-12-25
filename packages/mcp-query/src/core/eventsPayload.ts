// Checking what a server delivers for an event type: the occurrence's shape, its `name`, and `data`
// against the type's `payloadSchema`. The JSON Schema engine is the SDK's own default (Ajv on Node,
// @cfworker/json-schema in browsers and workers), the one it uses for tool output.

import { fromJsonSchema } from "@modelcontextprotocol/client";
import { EVENTS_ERROR, EventOccurrenceSchema, type EventOccurrence } from "./eventsExt.js";
import { MCPError } from "./types.js";

/** An event the server delivered that was not handed to the app. Carries no payload: nothing here went through the interceptors. */
export interface EventRejection {
  /** `Date.now()` when it was rejected. */
  at: number;
  /** The event's id, when it had a usable one. */
  eventId?: string;
  /** `"malformed"`: not an event occurrence. `"name"`: another event type's name. `"schema"`: `data` does not match `payloadSchema`. */
  reason: "malformed" | "name" | "schema";
  /** What did not match (paths and expectations). */
  message: string;
}

/** Says what is wrong with a payload, or `undefined` when it conforms. */
export type PayloadCheck = (data: unknown) => string | undefined;

/** Compiled checks by schema text: the SDK's engine keeps every schema object it compiled, and a listing is re-read often. */
const compiled = new Map<string, PayloadCheck>();
const MAX_COMPILED = 200;
const MAX_MESSAGE = 300;

/** Compile `payloadSchema`. Throws a terminal MCPError when it cannot be used: a check that cannot run must not pass for one that did. */
export function payloadCheck(server: string, name: string, schema: Record<string, unknown> | undefined): PayloadCheck | undefined {
  if (!schema) return undefined;
  const text = JSON.stringify(schema);
  const known = compiled.get(text);
  if (known) return known;
  let check: PayloadCheck;
  try {
    // Ajv's `$async` makes validation return a promise, which the SDK's wrapper reads as "valid".
    if ("$async" in schema) throw new Error('"$async" is not JSON Schema');
    // The engine is shared by every server and looks schemas up by `$id`: with it, one server's schema could answer for another's.
    const { $id: _id, ...rest } = schema;
    const { validate } = fromJsonSchema(rest as never)["~standard"];
    check = (data) => {
      const result = validate(data) as { issues?: ReadonlyArray<{ message: string }> };
      return result.issues ? result.issues.map((i) => i.message).join("; ").slice(0, MAX_MESSAGE) || "does not match" : undefined;
    };
  } catch (err) {
    throw new MCPError(
      "protocol",
      `the payloadSchema of event type "${name}" on "${server}" cannot be used: ${(err instanceof Error ? err.message : String(err)).slice(0, MAX_MESSAGE)}. ` +
        `Pass validatePayload: false to receive its events unchecked.`,
      server,
      EVENTS_ERROR.Unsupported,
      { feature: "payloadSchema" },
    );
  }
  if (compiled.size >= MAX_COMPILED) compiled.delete(compiled.keys().next().value as string);
  compiled.set(text, check);
  return check;
}

/** One delivered item, taken as the server sent it: the event, or why it is not one. */
export function inspectOccurrence(raw: unknown, name: string, check: PayloadCheck | undefined): EventOccurrence | EventRejection {
  const id = (raw as { eventId?: unknown } | null | undefined)?.eventId;
  const reject = (reason: EventRejection["reason"], message: string): EventRejection => ({
    at: Date.now(),
    ...(typeof id === "string" ? { eventId: id } : {}),
    reason,
    message: message.slice(0, MAX_MESSAGE),
  });
  const parsed = EventOccurrenceSchema.safeParse(raw);
  if (!parsed.success) return reject("malformed", parsed.error.issues.map((i) => `${i.path.join(".") || "event"}: ${i.message}`).join("; "));
  if (parsed.data.name !== name) return reject("name", `expected an event named ${JSON.stringify(name)}, got ${JSON.stringify(parsed.data.name)}`);
  const problem = check?.(parsed.data.data);
  return problem === undefined ? parsed.data : reject("schema", problem);
}

export const isRejection = (v: EventOccurrence | EventRejection): v is EventRejection => "reason" in v && "at" in v && !("timestamp" in v);
