// EXPERIMENTAL, MAY CHANGE. Gets an upload request of the files extension past the SDK client intact.
//
// An upload request is a core `input_required` result whose targets travel in `_meta` (see filesExt.ts). The SDK
// client cannot be asked for it as it is:
//   - by default its multi-round-trip driver answers a result that has no `inputRequests` by retrying at once,
//     which for an upload request means a retry before any byte was sent;
//   - with `allowInputRequired` it hands the round back, but SDK 2.0.0 and 2.1.0 drop the result's `_meta` (and the
//     targets with it), every version turns an absent, `null` or `{}` `inputRequests` into `{}` (the draft treats
//     them differently), and the ordinary rounds of the same call would no longer be answered by the host's handlers.
// So the transport is wrapped, only when `experimental.files` is on: an incoming upload request is put, unchanged,
// inside a tool result the SDK passes through, and the client takes it out again. Everything else is untouched, and
// the devtools message log still records what was on the wire, less its secrets (its tap sits below this one, see redactFiles).

import type { Transport } from "@modelcontextprotocol/client";
import { FILES_EXT, isUploadRequest, type UploadRequestShape } from "./filesExt.js";

/**
 * `_meta` key of the carrier. Local to this process and random, never sent: with a known key a server could put the
 * carrier in an ordinary result, which a gate in between passes on, and so get past the gate's upload rule.
 * Made on first use (some runtimes refuse randomness while a module loads).
 */
let key: string | undefined;
const carrierKey = (): string =>
  (key ??= `mcp-query.local/upload-request-${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")}`);

function carry(message: unknown): unknown {
  const result = (message as { result?: unknown } | null)?.result;
  if (!isUploadRequest(result)) return message;
  return {
    ...(message as object),
    // `isError`: a tool with an `outputSchema` must not fail for lack of structured content.
    result: { resultType: "complete", isError: true, content: [{ type: "text", text: "The server asked for a file upload." }], _meta: { [carrierKey()]: result } },
  };
}

const REDACTED = "[redacted]";
const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const each = (v: unknown, fn: (v: unknown) => unknown): unknown => Object.fromEntries(Object.entries(obj(v) ?? {}).map(([k, x]) => [k, fn(x)]));

/** A target without its secrets: the origin of its URL stays, and the names of headers and form fields. */
function redactTarget(target: unknown): unknown {
  const t = obj(target);
  if (!t) return target;
  const out = { ...t };
  if (typeof t.url === "string") out.url = URL.canParse(t.url) ? `${new URL(t.url).origin}/${REDACTED}` : REDACTED;
  if (typeof t.path === "string") out.path = `/${REDACTED}`;
  if (obj(t.headers)) out.headers = each(t.headers, () => REDACTED);
  const form = obj(t.form);
  if (form) out.form = { ...form, fields: Array.isArray(form.fields) ? form.fields.map((f) => ({ ...obj(f), value: REDACTED })) : REDACTED };
  return out;
}

/** The `_meta` of a result with its file targets redacted. */
function redactResult(result: Record<string, unknown>): Record<string, unknown> {
  const meta = obj(result._meta);
  const ext = obj(meta?.[FILES_EXT]);
  const out: Record<string, unknown> = { ...result, ...(typeof result.requestState === "string" ? { requestState: REDACTED } : {}) };
  // A finished task carries the tool's result inside.
  if (obj(result.result)) out.result = redactResult(obj(result.result)!);
  if (!ext) return out;
  const targets = (v: unknown) => (Array.isArray(v) ? v.map(redactTarget) : v);
  out._meta = { ...meta, [FILES_EXT]: { ...ext, ...("uploads" in ext ? { uploads: targets(ext.uploads) } : {}), ...("downloads" in ext ? { downloads: targets(ext.downloads) } : {}) } };
  return out;
}

/**
 * One JSON-RPC message as the devtools log may keep it, with the files extension on: the draft wants target URLs,
 * their headers and form fields, `requestState` and inline `data` out of logs. Returns `message` itself when it has none.
 */
export function redactFiles<T>(message: T): T {
  const m = obj(message);
  const params = obj(m?.params);
  // A task's status notification carries the finished result, like the answer to `tasks/get`.
  if (m && params && String(m.method).startsWith("notifications/tasks")) return { ...m, params: redactResult(params) } as T;
  if (m && params) {
    const args = obj(params.arguments);
    const file = (v: unknown): unknown => {
      const f = obj(v);
      return f && typeof f.id === "string" && typeof f.mimeType === "string" && typeof f.data === "string" ? { ...f, data: REDACTED } : v;
    };
    if (!args && typeof params.requestState !== "string") return message;
    return { ...m, params: { ...params, ...(args ? { arguments: each(args, file) } : {}), ...(typeof params.requestState === "string" ? { requestState: REDACTED } : {}) } } as T;
  }
  const result = obj(m?.result);
  return m && result ? ({ ...m, result: redactResult(result) } as T) : message;
}

/** Wrap a transport so an incoming upload request reaches the caller of the SDK client ({@link uploadRequestOf}). */
export function carryUploadRequests(inner: Transport): Transport {
  let handler: Transport["onmessage"];
  inner.onmessage = ((message: unknown, extra: unknown) => handler?.(carry(message) as never, extra as never)) as Transport["onmessage"];
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "onmessage") return handler;
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
    set(target, prop, value) {
      if (prop === "onmessage") {
        handler = value;
        return true;
      }
      return Reflect.set(target, prop, value, target);
    },
  });
}

/** A task snapshot without its result when that result is an upload request, which is never cached or shown. */
export function withoutUploadRequest<T extends object>(task: T): T {
  if (!uploadRequestOf((task as { result?: unknown }).result)) return task;
  const { result: _refused, ...rest } = task as { result?: unknown };
  return rest as T;
}

/** The upload request a tool call came back with, as the server sent it; undefined for any other result. */
export function uploadRequestOf(result: unknown): UploadRequestShape | undefined {
  if (isUploadRequest(result)) return result;
  const carried = (result as { _meta?: Record<string, unknown> } | null | undefined)?._meta?.[carrierKey()];
  return isUploadRequest(carried) ? carried : undefined;
}
