---
"@johnhenry/mcp-query": patch
---

Depend on `@johnhenry/agent-query-core` with a caret range (`^0.3.0`) instead of the exact pin `0.1.0-rc.4`. With the exact pin npm installed a private second copy next to packages built on a newer core, and TypeScript rejected an `InteractionBroker` shared between them. Sharing with `a2a-query` or `acp-query` also needs their releases to use a compatible core.
