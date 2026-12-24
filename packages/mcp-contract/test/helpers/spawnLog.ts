// Record the processes this test process starts, seen from the parent. A mark a server writes about itself
// only exists once Node has booted in the child, so on a busy machine a probe that times out quickly is
// killed before it leaves one; the parent knows about the spawn either way.
import childProcess, { type ChildProcess } from "node:child_process";
import { vi } from "vitest";

export interface SpawnRecord {
  pid: number;
  /** `performance.now()` right after the spawn. */
  at: number;
}

/**
 * Log every `child_process.spawn` whose arguments name `script`. The SDK's stdio transport spawns through
 * `cross-spawn`, which looks `spawn` up on the CommonJS module object at call time, so spying there sees it.
 * Call `restore()` when done.
 */
export function logSpawns(script: string): { spawns: SpawnRecord[]; restore: () => void } {
  const spawns: SpawnRecord[] = [];
  const real = childProcess.spawn as (...a: unknown[]) => ChildProcess;
  const spy = vi.spyOn(childProcess, "spawn").mockImplementation(((...a: unknown[]) => {
    const child = real.apply(childProcess, a);
    if (child.pid !== undefined && Array.isArray(a[1]) && a[1].includes(script)) spawns.push({ pid: child.pid, at: performance.now() });
    return child;
  }) as never);
  return { spawns, restore: () => spy.mockRestore() };
}
