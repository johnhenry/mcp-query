---
name: using-mcp-gate
description: Use when the MCP endpoint you are connected to is an mcp-gate, a governed proxy that fronts several upstream servers with policy, approval, redaction and audit. Covers server-prefixed tool names, reading denials and approval holds, and what not to retry.
---

# Using an mcp-gate endpoint

An mcp-gate is one MCP endpoint standing in front of several upstream MCP servers. Everything you
call is checked by the operator's rules first, and everything that comes back may be scrubbed.
You use it like any MCP server, with the differences below.

You know you are on a gate when tool names look like `github.create_issue`: an upstream name, a
dot, then the upstream's own tool name.

## The one habit that matters: use qualified names

Tools and prompts are published as `<upstream>.<name>`. Call them by that full name, exactly as
`tools/list` returned it.

- Do not drop the prefix. A bare name can resolve to whichever upstream answers first when two
  upstreams share a tool name, so you may call the wrong server.
- Do not guess names. If the gate says `No connected server offers "up.nope".` (JSON-RPC
  -32603), the name is wrong or the tool is hidden from you. Re-run `tools/list`.
- Resources keep their own URIs. Skills are `skill://<upstream>/<skill>/SKILL.md`.

## Workflow

1. `tools/list` (and `prompts/list`, `resources/list` if you need them). This is the set you are
   allowed to discover. Tools the operator denied by name are not listed.
2. Read each tool's description and input schema. Annotations (`readOnlyHint`,
   `destructiveHint`) are the upstream's claims, passed through unchanged.
3. Prefer read-only tools to gather facts; call write tools only when the task needs them.
4. Call with the qualified name. Read the result as text the gate may have edited (see below).
5. If a call is refused or held, follow "Errors and holds" and report to the person you work for.

## What the gate may do to your calls

| You see | It means | What to do |
| --- | --- | --- |
| Tool listed with `_meta.requiresApproval: true` | A person must approve each call | Call it only if the task needs it. Expect a wait. |
| `-32003` `denied: call up.rm_x` | Policy refuses this tool | Stop. Pick another approach or ask the user. Do not retry. |
| `-32003` `denied: call up.write_x not approved (...)` | A person (or the approval timeout) said no | Do not retry the same call. Tell the user what was refused. |
| A call that takes a long time | It may be waiting for a human to approve | Wait for the result. Do not fire duplicates. |
| Text like `[REDACTED]` or `[EMAIL]` in results | The gate scrubbed sensitive matches | Treat it as final. The original is not recoverable here. |
| `circuit open for "a::"` | That upstream failed repeatedly and is cooling down | Use another tool, or try again later. Do not loop. |

Important details:

- A tool the operator blocks as "destructive" (`destructiveHint`) can still appear in
  `tools/list`; the refusal comes when you call it. Do not read "listed" as "allowed".
- Hidden is not the same as forbidden. An operator may hide a tool that still needs approval.
  If you are told to use a tool you cannot see, say so rather than guessing a name.
- Never try to approve your own call, edit the gate's configuration, or route around a refusal
  (another upstream, a different spelling). A refusal is the operator's decision.
- Retrying a denied call will not change the outcome and fills the audit log.

## Skills on a gate

If your client declared the skills extension, `skills/list` aggregates skills from every
upstream plus the gate's own (`skill://mcp-gate/...`). Skill files are served byte for byte and
are never redacted. The operator can hide or approve whole skills, so a skill missing from the
list may be policy, not absence. A hidden skill fetched by URI looks like an unknown one (`-32602`).

## Multi-tenant gates

Some gates isolate rate limits by tenant. If you were told to send a partition, put it in the
request `_meta` as `{"partition": "<value>"}`. Do not invent one.

## Example session

A gate fronts an upstream named `up` with tools `read_x` (read-only), `write_x` (needs approval)
and `rm_x` (destructive, blocked), and redacts email addresses. This is the real output of such a
gate:

```
tools/list      -> up.read_x, up.rm_x, up.write_x      (write_x has _meta.requiresApproval)
up.read_x       -> "mail [EMAIL] ok"                    (upstream said "mail bob@example.com ok")
up.write_x      -> -32003 denied: call up.write_x not approved (denied by approval handler)
up.rm_x         -> -32003 denied: call up.rm_x
up.nope         -> -32603 No connected server offers "up.nope".
```

More on errors, approvals and listings: `references/errors-and-approvals.md`.
