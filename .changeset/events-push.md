---
"@johnhenry/mcp-query": minor
---

Push delivery for the Events extension: `client.events(server, name, input, { mode: "stream" })` (and `useEvents` with `mode: "stream"`) consumes `events/stream` through the MCP SDK's own `EventsClientExtension`. Opt-in: pass `eventsSdk: () => import("@modelcontextprotocol/client/ext/events")` in the client config (SDK >= 2.6.0). Without it nothing changes on the wire, `mode: "stream"` still throws, and polling keeps its own driver on every SDK version. Cursor resume, dedupe, gaps, terminal errors and the interceptor chain work as they do for polling. `MockMCPServer`'s events fixture serves `events/stream` for types that list `push`. New exports: `EVENTS_STREAM_MIN_SDK` and the types `EventsSdk`, `EventsSdkLoader`, `SdkEventsExtension`, `SdkEventSubscription`.
