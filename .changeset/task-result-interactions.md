---
"@johnhenry/mcp-query": patch
"@johnhenry/mcp-gate": patch
---

Gateway and gate: a request for input (`input_required`) inside the result of a finished task now follows `interactions` like one that answers a call directly. `"deny"` and the default `"answer"` refuse it with -32003 and audit the refusal; `"forward"` lets elicitation through only, and the gate's `urlElicitation` host rules apply to it. `forward` to a 2025-era upstream refuses it when the gateway resolved the task itself.
