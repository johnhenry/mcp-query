import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.js";

afterEach(() => vi.restoreAllMocks());

describe("mcp-gate CLI arguments", () => {
  it.each(["--help", "-h"])("%s prints usage to stdout and returns", async (flag) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await run([flag]);
    expect(log.mock.calls.join("\n")).toContain("usage: mcp-gate <config.{ts,js}>");
  });

  it("still rejects any other flag", async () => {
    await expect(run(["--port"])).rejects.toThrow("unknown flag --port");
  });
});
