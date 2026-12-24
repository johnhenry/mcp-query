---
"@johnhenry/mcp-query": patch
"@johnhenry/mcp-gate": patch
---

Gateway and gate: a request for input (`input_required`) inside the result of a finished task now follows `interactions` like one that answers a call directly. `"deny"` and the default `"answer"` refuse it with -32003 and audit the refusal; `"forward"` lets elicitation through only, and the gate's `urlElicitation` host rules apply to it. `forward` to a 2025-era upstream refuses it when the gateway resolved the task itself.

The mode now also covers a resource that is not in the gateway's list (hidden by policy, or routed by `schemeMap`), and `tasks/*` and passed-through extension requests that are answered with a request for input: outside `"answer"` those are refused and the gateway client's own handlers are not used. A read of such a resource now carries the caller's `_meta` (principal, partition) and the consumer's declared capabilities to policy, audit and the upstream, like any other read. New: `MCPClient.resourceServer(uri)` and the `forward` option `allowInputRequired`.

The same goes for the requests the gateway makes itself: `skills/list`, `skills/get`, a skill file's `resources/read`, the `events/list` behind a passed-through events request, and an upstream call made by a gateway-local tool. New: the `refuseInput` option of `listSkills`, `getSkill`, `readSkillFile`, `readSkillDirectory` and `listEvents`.
