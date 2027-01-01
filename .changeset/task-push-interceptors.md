---
"@johnhenry/mcp-query": minor
---

With interceptors, a task snapshot that a server pushes (`notifications/tasks`) runs through the chain before it is cached, as `kind: "task"` with `method` and `target` `notifications/tasks`. An interceptor that refuses it keeps it out of the cache, so a policy that denies kinds it does not know now denies these.
