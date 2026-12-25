---
"@johnhenry/mcp-query": minor
---

Events: `data` is checked against the event type's `payloadSchema`, for polling and `mode: "stream"`. An event that does not match, is malformed, or carries another type's name is no longer delivered; it is reported through the new `onRejected` option, `snapshot.rejected` / `snapshot.rejections` and `useEvents().rejections`, without its payload. **This changes what an existing subscription delivers** if the server's payloads do not follow their own schema; `validatePayload: false` delivers them as before.

Also in event subscriptions:

- One malformed event no longer fails its whole poll, which was then retried from the same cursor for good.
- `onCursor` is called after `onEvent` for the events it covers (it was before), so a saved cursor never skips an event that was not handled. Closing the subscription in a callback stops the rest of the batch.
- With `mode: "stream"` the cursor follows the server's heartbeats while nothing matches.
- `Unsupported` with `reason: "schema_changed"` re-reads the event type and resubscribes instead of ending the subscription.
- `snapshot.gaps` is capped to the newest 100. `truncated` from an event type without replay is ignored, as the spec says.
- A `nextPollMs` beyond the timer range and an endless `hasMore` no longer make a tight loop.
- An ended subscription no longer stays referenced by the `signal` it was given.
- `EventType` has the spec's optional `title`.
