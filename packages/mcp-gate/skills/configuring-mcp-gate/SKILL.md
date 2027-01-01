---
name: configuring-mcp-gate
description: Use when writing or reviewing the config module for an mcp-gate, the governed proxy that fronts upstream MCP servers. Covers upstream specs, policy precedence, approval, redaction, skills policy, running the CLI, and the mistakes that weaken a gate.
---

# Configuring an mcp-gate

A gate is configured by a `.ts` or `.js` module that default-exports a `GateConfig`. Run it with
`npx @johnhenry/mcp-gate ./gate.config.ts` (serves the governed endpoint on stdio), or call `createGate(config)`
from `@johnhenry/mcp-gate` to embed it. The config is validated before anything connects.

Never put credentials in the config file itself; read them from the environment of the process
that runs the gate.

## Minimal useful config

```ts
import type { GateConfig } from "@johnhenry/mcp-gate";

const config: GateConfig = {
  upstreams: {
    notes: { command: "notes-mcp", args: ["--read-only"] }, // stdio; the key is the namespace
    docs: { url: "https://example.com/mcp" },                // Streamable HTTP
  },
  policy: {
    deny: ["*.get_env"],       // always wins
    denyDestructive: true,     // refuses tools annotated destructiveHint, at call time
    approve: ["notes.write_*"], // needs a person, see approval below
  },
  approval: { timeoutMs: 60_000, handler: async (req) => (await askAPerson(req)) ? "allow" : "deny" },
  redact: [{ pattern: "[\\w.%+-]+@[\\w.-]+\\.[A-Za-z]{2,}", replacement: "[EMAIL]" }],
  rateLimit: { concurrency: 8 },
  circuitBreaker: { threshold: 5, cooldownMs: 10_000 },
};
export default config;
```

`askAPerson` stands for your own approval channel. The gate does not provide one.

## Policy: precedence and traps

Rules match the id `<upstream>.<tool>`; `*` is the only wildcard. First match wins:

1. `deny` match: denied.
2. `denyDestructive` and the tool has `destructiveHint`: denied.
3. `allow` is set and nothing matches: denied.
4. `approve` match: held for approval.
5. Otherwise allowed.

Traps (all verified against the implementation):

- `allow: []` denies everything. An empty allow list is not "no list".
- `approve` never widens access. A tool outside `allow` stays denied even if it matches `approve`.
- `denyDestructive` is enforced per call, not in listings, so the tool still shows in `tools/list`.
- `policy.approve` rules need an `approval` config, or validation fails with
  `"policy.approve" rules need an "approval" config ...`.
- `approval.discovery: "hidden"` hides approval-gated tools from listings only. They remain callable
  by name (and still need approval). Use `deny` or `allow` to actually forbid.
- A function policy `(req) => "allow" | "deny" | "approve"` sees every operation kind (`call`,
  `read`, `query`, `prompt`, `skill`, `list`, `task`, `event`, `extension`). Return `"allow"` for kinds you do not mean
  to judge, or you will break listings.

## Upstream specs

| Shape | Use |
| --- | --- |
| `{ command, args?, env?, versions? }` | stdio child process |
| `{ url, headers?, getToken?, versions? }` | Streamable HTTP; `getToken` returns a bearer token per request |
| `{ transport: () => Transport, ... }` | any mcp-query `ConnectionConfig` |

Upstreams speak the 2025 protocol by default. Set `versions: ["2026-07-28"]` on one that should speak the newer protocol.

The key you choose is the namespace agents see. Pick short, stable names; renaming one changes
every tool id and every policy glob.

The name `mcp-gate` is what the gate's own skills use (see below). Avoid it for your own upstream
unless you mean to replace them.

## Redaction

`redact` rules rewrite matches in tool, resource, prompt and task results (default replacement
`[REDACTED]`). They never touch skills, resource listings or tool names: skill digests would break.
`g` is always added to the flags. Test patterns against real output; a pattern that is too broad
hides useful data, and one that is too narrow leaks.

## Events

`policy.events` takes `{ allow?, deny?, approve? }` globs over `<upstream>.<event name>` for the events extension,
and `rateLimit.eventsPerMinute` limits each event subscription (see "Events" in the README).

## Skills policy and the gate's own skills

`policy.skills` takes `{ allow?, deny?, approve? }` globs over `<upstream>.<skill-path>` and governs
whole skills, never their text. Skills with no matching rule are allowed.

With `builtinSkills: true` the gate also publishes two skills of its own (`using-mcp-gate` and this one)
from a built-in upstream named `mcp-gate`, as `skill://mcp-gate/<skill>/SKILL.md`. It is off by default,
so a gate advertises no skills unless you ask. Once on, control them like any other skill:

```ts
builtinSkills: true                            // opt in
policy: { skills: { deny: ["mcp-gate.*"] } }   // ...and hide them from some callers by policy
```

An upstream you name `mcp-gate` wins: no built-in is added and yours is served as configured.

## Checking your work

- A typo is an error, not a silent no-op: `unknown key "polcy" in GateConfig (valid keys: ...)`.
- Start the gate and call `tools/list` as an agent would. Confirm denied tools are absent and
  approval-gated tools are flagged or hidden as intended.
- Call one tool of each class (allowed, denied, approval-gated) and read the refusal text.
- Watch the audit sink: every call, allowed or denied, is reported with its outcome.

More: `references/gate-config-keys.md`.
