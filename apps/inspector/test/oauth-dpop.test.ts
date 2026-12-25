// @vitest-environment node
// Opt-in DPoP in the browser provider, through the SDK's real transport against the in-process mock
// authorization server. fake-indexeddb clones values the way IndexedDB does, CryptoKeys included.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { AuthStep } from "@johnhenry/mcp-query";
import { createInstrumentedProvider } from "../src/lib/oauth.js";
import { deleteDpopKey, loadOrCreateDpopKey } from "../src/lib/dpopKeys.js";
import { completeAuth } from "../src/lib/oauthResume.js";
import { summarizeAuth } from "../src/lib/oauthSteps.js";
import { startMockAs, type MockAs, type MockAsOptions } from "./helpers/mockAs.js";

const ORIGIN = "http://localhost:5173";
let store: Map<string, string>;
let navigatedTo: string | undefined;
let mock: MockAs | undefined;

beforeEach(() => {
  store = new Map();
  navigatedTo = undefined;
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  // The provider enumerates with Object.keys(sessionStorage), so expose the stored keys as own properties.
  const sessionStorage = new Proxy(storage, {
    ownKeys: () => [...store.keys()],
    getOwnPropertyDescriptor: (_t, k) => (store.has(String(k)) ? { enumerable: true, configurable: true, value: store.get(String(k)) } : undefined),
  });
  Object.assign(globalThis, {
    indexedDB: new IDBFactory(),
    sessionStorage,
    location: { origin: ORIGIN, pathname: "/", get href() { return navigatedTo ?? ""; }, set href(v: string) { navigatedTo = v; } },
  });
});
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

const steps: AuthStep[] = [];
/** A page load: a new provider over whatever the browser has stored. */
async function pageLoad(dpop?: boolean) {
  const p = createInstrumentedProvider("srv", (s) => steps.push(s), { clientMetadataUrl: false, ...(dpop === undefined ? {} : { dpop }) });
  await p.prepare();
  return p;
}
const connect = (authProvider: Awaited<ReturnType<typeof pageLoad>>) =>
  new Client({ name: "t", version: "0" }).connect(new StreamableHTTPClientTransport(new URL(mock!.mcpUrl), { authProvider }));

/** Sent to the authorization server on one page load, back with a code on the next. */
async function login(opts: MockAsOptions, dpop?: boolean) {
  steps.length = 0;
  mock = await startMockAs(opts);
  await expect(connect(await pageLoad(dpop))).rejects.toThrow();
  const back = new URL((await fetch(navigatedTo!, { redirect: "manual" })).headers.get("location")!);
  const p = await pageLoad(dpop);
  await completeAuth(new StreamableHTTPClientTransport(new URL(mock.mcpUrl), { authProvider: p }) as never, p, back.searchParams);
  return p;
}
const storedKeys = () =>
  new Promise<unknown[]>((resolve, reject) => {
    const r = indexedDB.open("mcp-inspector-oauth", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("dpop-keys");
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const all = r.result.transaction("dpop-keys").objectStore("dpop-keys").getAll();
      all.onsuccess = () => { r.result.close(); resolve(all.result); };
    };
  });
/** The mock reports the proof's key as its canonical JWK; its hash is the RFC 7638 thumbprint. */
const thumbprintOf = (jkt: string | undefined) => createHash("sha256").update(jkt!).digest("base64url");

describe("DPoP off (the default)", () => {
  it("has no dpop member, sends no proof and never opens IndexedDB", async () => {
    const open = vi.spyOn(indexedDB, "open");
    const p = await login({});
    await p.invalidateCredentials("all");
    expect(p.dpop).toBeUndefined();
    expect(mock!.rec.tokenRequests[0]!.dpop).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
    expect(summarizeAuth(steps).dpop.enabled).toBe(false);
  });
});

describe("DPoP on", () => {
  it("binds the token to a key that survives the redirect, and signs requests with it", async () => {
    await login({}, true);
    const proof = mock!.rec.tokenRequests[0]!.dpop!;
    expect(proof).toMatchObject({ valid: true, htm: "POST", htu: `${mock!.issuer}/token` });

    // A later page load uses the stored key, on the resource and to refresh.
    navigatedTo = undefined;
    await connect(await pageLoad(true)).catch(() => {});
    const signed = mock!.rec.mcpRequests.find((r) => r.authorization === "DPoP at-1");
    expect(signed?.dpop).toMatchObject({ valid: true, jkt: proof.jkt });
    const refresh = mock!.rec.tokenRequests.find((r) => r.body.get("grant_type") === "refresh_token");
    expect(refresh?.dpop).toMatchObject({ valid: true, jkt: proof.jkt });

    expect(summarizeAuth(steps).dpop).toMatchObject({ enabled: true, bound: true, thumbprint: thumbprintOf(proof.jkt), alg: "ES256" });
  });

  it("stores a key that cannot be exported, and records only its thumbprint", async () => {
    await login({}, true);
    const [key] = (await storedKeys()) as Awaited<ReturnType<typeof loadOrCreateDpopKey>>[];
    expect(key!.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("jwk", key!.privateKey)).rejects.toThrow();
    const log = JSON.stringify(steps);
    expect(log).toContain(key!.thumbprint);
    expect(log).not.toContain(key!.publicJwk.x);
    expect(log).not.toMatch(/privateKey|publicJwk/);
    expect([...store.values()].join()).not.toContain(key!.publicJwk.x);
  });

  it.each(["all", "tokens"] as const)("invalidateCredentials(%j) removes the key; the next one is new", async (scope) => {
    const p = await login({}, true);
    const before = (await p.dpop!()).thumbprint;
    await p.invalidateCredentials(scope);
    expect(await storedKeys()).toHaveLength(0);
    expect((await p.dpop!()).thumbprint).not.toBe(before);
  });

  it("keeps the key when only the client registration is dropped", async () => {
    const p = await login({}, true);
    await p.invalidateCredentials("client");
    expect(await storedKeys()).toHaveLength(1);
  });

  it("a key asked for while the old one is being removed is stored, not removed with it", async () => {
    const p = await login({}, true);
    const removal = p.invalidateCredentials("tokens");
    const next = await p.dpop!();
    await removal;
    expect((await loadOrCreateDpopKey("srv")).thumbprint).toBe(next.thumbprint);
  });

  it("changing the setting drops tokens issued under the other one, both ways", async () => {
    expect((await login({}, true)).tokens()).toBeTruthy();
    const off = await pageLoad(false);
    expect(off.tokens()).toBeUndefined();
    expect(await storedKeys()).toHaveLength(0);
    off.saveTokens({ access_token: "plain", token_type: "Bearer" });
    expect((await pageLoad(false)).tokens()).toBeTruthy();
    expect((await pageLoad(true)).tokens()).toBeUndefined();
  });

  it("says so when the server issues an ordinary bearer token anyway", async () => {
    await login({ bearerOnly: true }, true);
    const { dpop } = summarizeAuth(steps);
    expect(dpop).toMatchObject({ enabled: true, bound: false });
    expect(dpop.detail).toMatch(/not bound/);
  });
});

describe("key store", () => {
  it("two tabs creating a key at once end up with the same one; servers do not share", async () => {
    const [a, b] = await Promise.all([loadOrCreateDpopKey("s"), loadOrCreateDpopKey("s")]);
    expect(a.thumbprint).toBe(b.thumbprint);
    expect((await loadOrCreateDpopKey("other")).thumbprint).not.toBe(a.thumbprint);
    await deleteDpopKey("s");
    expect(await storedKeys()).toHaveLength(1);
  });
});
