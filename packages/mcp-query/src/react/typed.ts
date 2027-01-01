// Typed hook factory — closes the codegen loop. Feed it the `GeneratedToolMap` emitted
// by `mcp-query/codegen` and get useTool/useToolResult variants keyed by tool name, with
// fully-typed args and results.
//
//   import type { GeneratedToolMap } from "./mcp.gen";
//   const { useTool, useToolResult } = createTypedHooks<GeneratedToolMap>();
//   const [createIssue] = useTool("github.create_issue"); // args typed from the schema
//
// With the `GeneratedEventMap` as second parameter, `useEvents` types the subscription arguments and each event's `data`:
//
//   const { useEvents } = createTypedHooks<GeneratedToolMap, GeneratedEventMap>();
//   const { events } = useEvents("ops", "incident.created", { severity: "P1" }); // events[0].data typed

import { useTool as useToolBase } from "./useTool.js";
import { useToolResult as useToolResultBase, type UseToolResultOptions } from "./useToolResult.js";
import { useEvents as useEventsBase, type UseEventsOptions, type UseEventsResult } from "./useEvents.js";
import type { CallToolOpts } from "../core/client.js";
import type { EventOccurrence } from "../core/eventsExt.js";

/**
 * Constraint for a generated tool map. Mapped over M's own keys (rather than demanding a
 * string index signature) so codegen's plain `interface GeneratedToolMap` satisfies it —
 * an interface has no implicit index signature, which made the documented pairing above
 * fail to compile before.
 */
export type ToolMapShape<M = Record<string, { args: Record<string, unknown>; result: unknown }>> = {
  [K in keyof M]: { args: Record<string, unknown>; result: unknown };
};

/** The same constraint for a generated event map. */
export type EventMapShape<E> = { [K in keyof E]: { args: object; data: object } };

/** An event whose `data` has the type its `payloadSchema` promises (not checked at run time). */
export type TypedEvent<D> = Pick<EventOccurrence, "eventId" | "name" | "timestamp" | "cursor" | "_meta"> & { data: D };

export function createTypedHooks<M extends ToolMapShape<M>, E extends EventMapShape<E> = Record<never, never>>() {
  return {
    useEvents: <K extends keyof E & string>(
      server: string,
      name: K,
      input?: E[K]["args"],
      opts?: Omit<UseEventsOptions, "onEvent"> & { onEvent?: (event: TypedEvent<E[K]["data"]>) => void },
    ) =>
      useEventsBase(server, name, input as Record<string, unknown> | undefined, opts as UseEventsOptions | undefined) as unknown as Omit<UseEventsResult, "events"> & {
        events: readonly TypedEvent<E[K]["data"]>[];
      },
    useTool: <K extends keyof M & string>(name: K, opts?: Omit<CallToolOpts<M[K]["args"], M[K]["result"]>, "signal">) =>
      useToolBase<M[K]["args"], M[K]["result"]>(name, opts),
    useToolResult: <K extends keyof M & string>(
      name: K,
      args: M[K]["args"],
      opts?: UseToolResultOptions<M[K]["args"], M[K]["result"]>,
    ) => useToolResultBase<M[K]["args"], M[K]["result"]>(name, args, opts),
  };
}
