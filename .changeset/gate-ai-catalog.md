---
"@johnhenry/mcp-gate": minor
---

The gate can publish an AI Catalog: `createGateCatalogHandler(config)` serves `/.well-known/ai-catalog.json` with one entry pointing at the gate's own Server Card, so `mcp-query add --from-domain <gate host>` finds it. `gateAiCatalog(config)` returns the document. Nothing is served unless you mount the handler. The catalog format is pre-1.0 and may change: the document says `specVersion: "0.9"`, which `{ specVersion }` overrides.
