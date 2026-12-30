---
"@johnhenry/mcp-query": patch
---

Event subscriptions: when a callback or listener closes the subscription, `onCursor` is called only if everything that cursor covers was reported.

- A `subscribe` listener that closes on a batch without events no longer gets `onCursor` while `onGap` is skipped, so an app that saves the cursor learns of the gap when it resumes.
- Closing in the last event's `onEvent` still gives the cursor (0.11.0's notes left that exception out), and now also calls `onRejected` for the malformed entries of that batch.
