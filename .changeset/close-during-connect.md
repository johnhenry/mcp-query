---
"@johnhenry/mcp-query": patch
---

Three fixes for closing a connection while it connects:

- `close()` ends a version negotiation that is under way. With a server that does not answer, its process and every waiting caller used to stay for up to 60 seconds.
- A custom transport whose `close()` throws or returns no promise no longer causes an unhandled rejection when the connection was closed during a reconnect.
- With a `sessionStore`, closing right after the handshake no longer saves a session without capabilities, which the next connect would have resumed as "degraded".
