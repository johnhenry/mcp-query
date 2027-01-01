// Cache persistence — hydrate from storage on start, then debounce-save on change.
// Works with any synchronous key/value store (localStorage, sessionStorage, a memory
// shim for SSR/tests). For an embeddable web app this is the offline/restore story.

import type { MCPCache } from "./cache.js";
import { downloadsOf } from "./filesExt.js";

export interface SyncStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface PersistOptions {
  key?: string;
  /** Debounce window for writes (ms). Default 250. */
  debounce?: number;
}

/** A tool result, or a task snapshot with one, that carries download targets: their URLs are secrets with an expiry (files extension). */
const hasDownloads = (data: unknown): boolean => downloadsOf(data).length > 0 || downloadsOf((data as { result?: unknown } | null | undefined)?.result).length > 0;

/**
 * Hydrate `cache` from `storage` and keep it saved. Returns a stop() function. Results with download targets (files
 * extension) are left out: after a restart they are fetched again.
 */
export function persistCache(cache: MCPCache, storage: SyncStorage, opts: PersistOptions = {}): () => void {
  const key = opts.key ?? "mcp-query-cache";
  const raw = storage.getItem(key);
  if (raw) {
    try {
      cache.hydrate(JSON.parse(raw));
    } catch {
      /* ignore corrupt snapshot */
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsub = cache.subscribeAll(() => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const snapshot = cache.dehydrate();
      storage.setItem(key, JSON.stringify({ ...snapshot, entries: snapshot.entries.filter((e) => !hasDownloads(e.data)) }));
    }, opts.debounce ?? 250);
  });
  return () => {
    if (timer) clearTimeout(timer);
    unsub();
  };
}
