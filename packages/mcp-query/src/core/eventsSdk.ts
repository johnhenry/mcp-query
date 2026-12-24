// The slice of the official SDK's Events runtime (`@modelcontextprotocol/client/ext/events`,
// SDK >= 2.6.0) that push delivery uses, declared structurally: the peer range is ^2.0.0 and the
// subpath does not exist below 2.6.0, so nothing here imports it. The app passes a loader
// (`MCPClientConfig.eventsSdk`), and each connection constructs its SDK client with one extension.
//
// There is deliberately no default loader (unlike `skillsSdk`): an SDK client built with the
// extension declares it in every request's client capabilities, so installing it unasked would
// change what every existing connection sends.

import type { EventOccurrence } from "./eventsExt.js";
import { MCPError } from "./types.js";

/** First SDK release whose client ships the Events runtime (`ext/events`). */
export const EVENTS_STREAM_MIN_SDK = "2.6.0";

/** One SDK subscription: an async iterable of occurrences that also tracks the resume cursor. */
export interface SdkEventSubscription extends AsyncIterable<EventOccurrence> {
  readonly cursor: string | null;
  cancel(): Promise<void>;
}

/** The SDK's `EventsClientExtension`, as far as this package uses it. One instance per SDK client. */
export interface SdkEventsExtension {
  readonly id: string;
  setup(ctx: never): void;
  readonly supported: boolean;
  subscribe(options: {
    name: string;
    arguments?: Record<string, unknown>;
    delivery?: "poll" | "push" | "webhook";
    cursor?: string | null;
    maxAgeMs?: number;
    onGap?: (cursor: string | null) => void;
  }): Promise<SdkEventSubscription>;
}

/** The slice of `@modelcontextprotocol/client/ext/events` this package uses. */
export interface EventsSdk {
  EventsClientExtension: new () => SdkEventsExtension;
}

/** A loader for the SDK's events module (see `MCPClientConfig.eventsSdk`). */
export type EventsSdkLoader = () => Promise<EventsSdk>;

const HINT = `eventsSdk: () => import("@modelcontextprotocol/client/ext/events")`;

/** Push was asked for but `MCPClientConfig.eventsSdk` is not set. */
export function eventsSdkNotConfigured(server: string): MCPError {
  return new MCPError(
    "protocol",
    `events mode "stream" (events/stream) runs on the MCP SDK's Events extension, which is opt-in: pass ` +
      `\`${HINT}\` in the MCPClient config (needs @modelcontextprotocol/client >= ${EVENTS_STREAM_MIN_SDK}), or use mode "poll".`,
    server,
    undefined,
    { requires: `@modelcontextprotocol/client@>=${EVENTS_STREAM_MIN_SDK}` },
  );
}

/** The configured loader failed, or what it loaded was not installed on the SDK client. */
export function eventsSdkUnavailable(server: string, cause: unknown): MCPError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new MCPError(
    "protocol",
    `events mode "stream" needs @modelcontextprotocol/client >= ${EVENTS_STREAM_MIN_SDK} (it provides ` +
      `"@modelcontextprotocol/client/ext/events"); \`eventsSdk\` did not provide it. Upgrade the SDK, or use mode "poll". ` +
      `Underlying error: ${detail}`,
    server,
    undefined,
    { requires: `@modelcontextprotocol/client@>=${EVENTS_STREAM_MIN_SDK}`, cause: detail },
  );
}
