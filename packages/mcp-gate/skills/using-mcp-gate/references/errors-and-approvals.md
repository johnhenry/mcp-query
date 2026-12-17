# Errors, approvals and listings on an mcp-gate

All messages below were produced by running a gate against mock upstreams.

## Error table

| JSON-RPC code | Message shape | Cause | Retry? |
| --- | --- | --- | --- |
| -32003 | `denied: call <up>.<tool>` | Policy `deny`, an `allow` list miss, or `denyDestructive` | No |
| -32003 | `denied: call <up>.<tool> not approved (<reason>)` | An approver refused, the approval timed out, or no approver answered | No, unless the user tells you the situation changed |
| -32003 | `denied: call <up>.<tool> requires approval but no approver is configured` | Rule says approve, gate has no approver | No, tell the operator |
| -32603 | `No connected server offers "<name>".` | Unknown or hidden name, or the upstream is disconnected | Re-list tools once |
| -32603 | the upstream's own error text | The upstream tool failed | Maybe, once, if the error looks transient |
| -32602 | `circuit open for "<up>::"` | The upstream's circuit breaker is open | Not until the cooldown passes |

Other operation kinds are refused with the same `-32003`, naming the kind: `denied: prompt up.greet`
(`prompts/get`) and `denied: read up.mem://doc` (`resources/read`). Skills differ:

- A skill the operator denied (or left out of an allow list) is absent from `skills/list`. Asking
  for it by URI fails with `-32602` `unknown skill <uri>` (a file read: `unknown resource <uri>`),
  exactly like a skill that does not exist. Do not retry or guess other URIs.
- A skill the operator routed to approval is listed. Fetching it is held like a tool call, and a
  refusal reads `-32003 denied: skill up.skill://deploy/SKILL.md not approved (<reason>)`, or
  `... requires approval but no approver is configured`.

## Approval holds

When the operator routes a tool to approval, the call is parked at the gate until a person or an
approval handler answers. From your side this is just a slow call.

- The result is either the tool's normal result, or `-32003 ... not approved (...)`.
- Approval fails closed: a timeout or a crashed handler is a refusal, not a pass.
- Wait for the one call. Do not send the same call again while it is pending.
- With `approval.discovery` set to `annotated`, such tools carry `_meta.requiresApproval: true` in
  `tools/list`. With `hidden`, they are not listed at all but can still be called by name.

## Reading listings

- `tools/list` is sorted by upstream name, then tool name.
- A name-based `deny` removes a tool from `tools/list` and `prompts/list`. `denyDestructive` does
  not (it is checked per call, because listings do not carry annotations).
- Prompts are qualified the same way: `up.greet`.

## Redaction

The operator's `redact` rules rewrite matches in tool results, resource reads, prompt results and task content
before you see them, replacing each match with the rule's replacement (default `[REDACTED]`).
Skill files are never rewritten. If a value you need is replaced, say so; do not try to
reconstruct it.
