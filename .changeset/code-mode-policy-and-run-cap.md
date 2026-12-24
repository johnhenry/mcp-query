---
"@johnhenry/mcp-gate": minor
---

**Breaking (code mode only):** `policy` and `rateLimit` now apply to `gate_execute` and `gate_search_api` themselves, before a run or a search starts, and one caller can no longer take every run slot. Gates without `codeMode` are unchanged.

- `policy` gets a request with `kind: "call"`, `server: "gate"` and `target: "gate_execute"` or `"gate_search_api"`. A function policy that denies calls it does not know, or destructive ones (`gate_execute` is marked destructive), now refuses them; to keep the old behaviour return `"allow"` when `req.server === "gate"`. `deny` and `approve` globs that match `gate.gate_execute` / `gate.gate_search_api` (`*` included) apply. An `allow` list that names neither tool keeps allowing both, and `denyDestructive` still judges only the calls a program makes.
- `rateLimit` applies with the same concurrency and key (`gate` and the tenant, or your `keyFn`), in buckets separate from the upstreams'. Runs are counted per key and caller, and one over the limit is refused with `busy`, not queued; searches have buckets of their own, so a run never holds one up. A `keyFn` now also sees these two operations.
- New `codeMode.limits.maxRunsPerPrincipal`: most runs one caller may have at once, counted by `_meta.principal`, else the partition. Default half of `maxConcurrentRuns`, rounded up (2 with the default 4); more are refused with `busy`. Set it to the value of `maxConcurrentRuns` for the old behaviour. Callers with neither a principal nor a partition are limited only by `maxConcurrentRuns` (and `rateLimit`, if set).
- Runs refused with `busy`, and refused runs and searches, are now in the audit trail.
