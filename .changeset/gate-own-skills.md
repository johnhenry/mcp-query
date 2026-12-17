---
"@johnhenry/mcp-gate": minor
---

Add opt-in `builtinSkills: true`: the gate serves two skills about itself (`using-mcp-gate` for agents connected to a gate, `configuring-mcp-gate` for operators) through the MCP Skills extension, as a built-in upstream named `mcp-gate`. They follow `policy.skills` and audit like any upstream's skills, add no tools, resources or resource templates, and are off by default. The package now ships a `skills/` directory.

Also moves `@modelcontextprotocol/server` and `@modelcontextprotocol/client` to `^2.5.0` and drops the unused v1 `@modelcontextprotocol/sdk` devDependency (the two test files that used it now use the v2 client).
