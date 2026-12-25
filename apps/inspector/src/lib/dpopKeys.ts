// Where the browser provider keeps its DPoP signing key (RFC 9449). The key has to survive the
// redirect to the authorization server, and sessionStorage cannot hold a CryptoKey. IndexedDB can,
// without the key ever being extractable: it stores the handle, not the key material.
//
// Its own database, so the message log's schema (idb.ts) is not involved.

import * as sdk from "@modelcontextprotocol/client";
import type { DpopKeyPair, DpopSession } from "@modelcontextprotocol/client";

const DB = "mcp-inspector-oauth";
const STORE = "dpop-keys";

/** False on @modelcontextprotocol/client older than 2.1.0, which has no DPoP. */
export const dpopSupported = "DpopSession" in sdk && "generateDpopKeyPair" in sdk;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** Run one transaction and resolve with `value()` once it has committed. */
async function inTransaction<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => () => T): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const value = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(value());
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** The stored key for `server`, or a new non-extractable one, stored before it is returned. */
export async function loadOrCreateDpopKey(server: string): Promise<DpopKeyPair> {
  const stored = await inTransaction("readonly", (s) => {
    const r = s.get(server) as IDBRequest<DpopKeyPair | undefined>;
    return () => r.result;
  });
  if (stored) return stored;
  const fresh = await sdk.generateDpopKeyPair();
  // Another tab may have stored a key meanwhile. Keep the first one, so both tabs sign with the key
  // that a reload will find.
  return inTransaction("readwrite", (s) => {
    let key = fresh;
    const r = s.get(server) as IDBRequest<DpopKeyPair | undefined>;
    r.onsuccess = () => {
      if (r.result) key = r.result;
      else s.put(fresh, server);
    };
    return () => key;
  });
}

/** A signing session over the stored key for `server`. */
export async function openDpopSession(server: string): Promise<DpopSession> {
  return sdk.DpopSession.create({ keyPair: await loadOrCreateDpopKey(server) });
}

export async function deleteDpopKey(server: string): Promise<void> {
  await inTransaction("readwrite", (s) => {
    s.delete(server);
    return () => undefined;
  });
}
