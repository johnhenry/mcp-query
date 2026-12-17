---
"@johnhenry/mcp-gate": minor
---

Add opt-in `builtinSkills: true`: the gate serves two skills about itself (`using-mcp-gate` for agents connected to a gate, `configuring-mcp-gate` for operators) through the MCP Skills extension, as a built-in upstream named `mcp-gate`. They follow `policy.skills` and audit like any upstream's skills, add no tools, resources or resource templates, and are off by default. The package now ships a `skills/` directory.

Skills need `@modelcontextprotocol/client` and `/server` 2.4.0 or newer; on an older SDK a gate with `builtinSkills: true` starts without them and logs one line, and everything else keeps working on 2.0.0 (the dependency range stays `^2.0.0`).

Also drops the unused v1 `@modelcontextprotocol/sdk` devDependency (the two test files that used it now use the v2 client).
