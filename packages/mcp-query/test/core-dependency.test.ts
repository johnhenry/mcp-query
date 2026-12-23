// An exact pin on agent-query-core makes npm install a private second copy next to a
// sibling *-query package on another release, and TypeScript then treats the two
// InteractionBroker classes as unrelated types. Keep the range a caret, floor 0.3.0.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("agent-query-core dependency", () => {
  it("is a caret range no lower than 0.3.0", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      dependencies: Record<string, string>;
    };
    const match = /^\^(\d+)\.(\d+)\.\d+$/.exec(pkg.dependencies["@johnhenry/agent-query-core"] ?? "");
    expect(match).not.toBeNull();
    const [major, minor] = [Number(match![1]), Number(match![2])];
    expect(major > 0 || minor >= 3).toBe(true);
  });
});
