import { defineConfig } from "vitest/config";

// consumes mcp-query/mcp-contract via relative source paths (monorepo dev), so no aliases.
export default defineConfig({
  // The default 5 s limit is not enough for a first client connection on a busy machine.
  test: { include: ["test/**/*.test.ts"], testTimeout: 60_000 },
});
