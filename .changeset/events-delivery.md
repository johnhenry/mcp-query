---
"@johnhenry/mcp-query": minor
---

Event subscriptions hold up against malformed or misbehaving servers:

- One malformed event no longer fails its whole poll, which was then retried from the same cursor for good. It is skipped and reported through the new `onRejected` option, `snapshot.rejected` / `snapshot.rejections` and `useEvents().rejections`, without its content.
- `onCursor` is called after `onEvent` for the events it covers (it was before), so a saved cursor covers only events that were handed to `onEvent`. An event whose `onEvent` throws counts as handed out. Closing the subscription in a callback stops the rest of the batch, and its cursor is then not passed to `onCursor`.
- With `mode: "stream"` the cursor follows the server's heartbeats while nothing matches.
- `Unsupported` with `reason: "schema_changed"` re-reads the event type and resubscribes instead of ending the subscription.
- `snapshot.gaps` is capped to the newest 100. `truncated` from an event type without replay is ignored, as the spec says.
- A `nextPollMs` beyond the timer range and an endless `hasMore` no longer make a tight loop.
- An ended subscription no longer stays referenced by the `signal` it was given.
- `EventType` has the spec's optional `title`.
