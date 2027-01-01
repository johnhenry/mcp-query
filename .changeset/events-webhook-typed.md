---
"@johnhenry/mcp-query": minor
---

Events: `client.events(..., { mode: "webhook" })` subscribes with `events/subscribe` on the MCP SDK's Events runtime (SDK 2.6.0 or newer, `eventsSdk`), for backends with a public https address: set the connection's `eventsWebhook: { url }` and mount `createEventWebhookHandler(client, server)` from `@johnhenry/mcp-query/server` there. Delivered events run through the interceptor chain like pushed ones.

Codegen writes `GeneratedEventMap` (`EventName`, `EventArgs`, `EventData`) from each event type's `inputSchema` and `payloadSchema`, and `createTypedHooks<Tools, Events>()` has a typed `useEvents`. A schema `type` list becomes a union (`["string", "null"]` gave `string`) and `const` its literal.

Interceptors: `Operation.signal` aborts when an events subscription is closed. A gateway gives policies the event name and arguments of passed-through `events/*` requests in `args`. The error with which a server ends a push or webhook subscription, and a webhook's `deliveryStatus`, now pass the chain too (`notifications/events/terminated`, `notifications/events/delivery_status`). `useEventTypes` shows the listing as the interceptor chain let it through; it showed denied types. `rateLimit().dropServer` lets waiting operations go on; they never settled.
