---
"@johnhenry/mcp-gate": minor
---

`versions` works on `{ command }` and `{ url }` upstreams too, for example `versions: ["2026-07-28"]`. Without it they speak the 2025 protocol, as before. Such an upstream can then send file downloads, and for `{ url }` also `path` targets and targets that need the upstream's credential.

- The gate warns at start when `experimental.files` expects files from an upstream whose protocol has none.
- An empty `versions` list, or an entry that is not a date like `2026-07-28`, is now refused when the config is loaded, for every kind of upstream. A `{ transport }` upstream with such an entry could connect before, for example `["latest", "2025-11-25"]`; remove the entry.
