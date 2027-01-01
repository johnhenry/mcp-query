---
"@johnhenry/mcp-gate": minor
---

Events extension: `policy.events` (`allow` / `deny` / `approve` globs on `server.<event name>`) for subscriptions of the gate's client and for passed-through `events/*` requests; approval is asked once for a subscription, not at each poll; denied types are hidden from `events/list`; `rateLimit.eventsPerMinute` limits each subscription; `eventsSdk` enables push and webhook subscriptions on `gate.client`.

Changed: `redact` no longer rewrites what routes an event (`eventId`, `name`, `timestamp`, cursors, names and schemas in a listing), which broke resuming and dedupe. A `policy.deny` glob that names an event (`ops.incident.*`) now also denies passed-through requests for it. With a general `allow` list, `events/list` returns the allowed types instead of being denied.
