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
// the devtools message log still records what was on the wire (its tap sits below this one).

import type { Transport } from "@modelcontextprotocol/client";
import { isUploadRequest, type UploadRequestShape } from "./filesExt.js";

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
