# GateConfig keys

Valid top-level keys, as reported by the validator:

`upstreams` (required), `policy`, `approval`, `redact`, `rateLimit`, `circuitBreaker`, `namespace`,
`builtinSkills`, `codeMode`, `audit`, `clientInfo`, `partitionFrom`, `inboundAuth`, `interactions`,
`interactionTimeoutMs`, `urlElicitation`, `answerPolicy`, `extensions`, `card`, `experimental`.

| Key | Purpose |
| --- | --- |
| `upstreams` | name to upstream spec; the name is the namespace |
| `policy` | `{ allow?, deny?, approve?, denyDestructive?, skills? }` or a function |
| `approval` | `{ broker?, handler?, timeoutMs?, onTimeout?, discovery? }`; decides `approve` verdicts and fails closed |
| `redact` | `{ pattern, replacement?, flags? }[]` |
| `rateLimit` | `{ concurrency?, keyFn? }`; calls over the cap queue, they are not rejected (except code-mode runs: `gate_execute` over the cap answers `busy`) |
| `circuitBreaker` | `{ threshold?, cooldownMs? }`; an open circuit refuses calls with `circuit open for "<upstream>::"` |
| `namespace` | prefix tool and prompt names with the upstream (default true) |
| `builtinSkills` | serve the gate's own skills as an upstream named `mcp-gate` (opt-in, default false) |
| `codeMode` | opt-in (default off): `true`/`"both"`, `"only"` or `{ mode?, limits? }`; serves the two tools `gate_search_api` and `gate_execute`, every call a program makes going through the same policy, approval, redaction and audit. Needs the optional peer `quickjs-emscripten` (see the README, "Code mode") |
| `audit` | sink called for every operation, including denials; default one line to stderr |
| `partitionFrom` | derive a tenant key from request `_meta` (default `meta.partition`) |
| `interactions` | what to do with an upstream's input requests: `answer` (default), `forward`, `deny` |
| `extensions` | which MCP extensions to offer and pass through (tasks, skills and MCP Apps by default) |

Rate limits and circuit breakers are kept per (upstream, tenant). Without a partition every caller
shares one bucket per upstream.

For the full semantics of each key see the package README.
