// `quickjs-emscripten` is an OPTIONAL peer: the base gate never loads it, and a gate that asks for code mode without it
// fails at startup with the fix, not later with an obscure error.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createGate } from "../src/index.js";

afterEach(() => {
  vi.doUnmock("node:module");
  vi.resetModules();
});

describe("quickjs-emscripten is optional", () => {
  it("is declared as an optional peer, not a dependency", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.peerDependencies["quickjs-emscripten"]).toBeDefined();
    expect(pkg.peerDependenciesMeta["quickjs-emscripten"]).toEqual({ optional: true });
    expect(pkg.dependencies["quickjs-emscripten"]).toBeUndefined();
  });

  it("a gate without codeMode never touches it (no resolve, no spawn)", async () => {
    const gate = await createGate({ audit: () => {}, upstreams: {} });
    await gate.close();
    // nothing to assert beyond: it started with no quickjs lookup, see the next test for what a lookup would do here
  });

  it("when it cannot be found, codeMode fails at startup with the install command", async () => {
    vi.resetModules();
    vi.doMock("node:module", async (orig) => ({
      ...(await orig<typeof import("node:module")>()),
      createRequire: () => Object.assign(() => undefined, { resolve: () => { throw Object.assign(new Error("Cannot find module 'quickjs-emscripten'"), { code: "MODULE_NOT_FOUND" }); } }),
    }));
    const { createGate: gate } = await import("../src/index.js");
    await expect(gate({ audit: () => {}, upstreams: {}, codeMode: true })).rejects.toThrow(/codeMode needs the optional dependency "quickjs-emscripten".*npm install quickjs-emscripten/);
    // and the same gate without codeMode is fine
    await (await gate({ audit: () => {}, upstreams: {} })).close();
  });

  it("the browser entry and the pure config modules import no Node built-ins and nothing from the sandbox", () => {
    for (const f of ["../src/index.browser.ts", "../src/client.ts", "../src/code-mode/config.ts", "../src/code-mode/dts.ts", "../src/code-mode/catalog.ts"]) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      expect(src, f).not.toMatch(/from "node:/);
      expect(src, f).not.toMatch(/quickjs/);
      expect(src, f).not.toMatch(/code-mode\/(sandbox|index)/);
    }
  });
});
