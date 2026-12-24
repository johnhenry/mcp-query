// Code mode configuration: types, defaults and the resolver. Pure (no imports), so `config.ts` and the validator
// can use it from a browser bundle; nothing here touches the sandbox.

/** Limits of one code-mode run. Every one has a default; a configured value is capped at the ceiling shown. */
export interface CodeModeLimits {
  /** Wall-clock limit for one `gate_execute` run, in ms, waits on tool calls (and on a person's approval) included. Default 30000, ceiling 600000. */
  timeoutMs?: number;
  /**
   * Limit on the time the program itself spends computing (not waiting on a tool), in ms. Default 5000, ceiling 60000.
   * The engine checks it between bytecodes (which stops tight loops); the gate keeps the same clock from outside and
   * kills the sandbox process at `cpuMs` + 500 ms, which stops a program made of long native calls.
   */
  cpuMs?: number;
  /** Memory limit of the sandbox's JavaScript heap, in bytes. Default 67108864 (64 MiB), floor 1 MiB, ceiling 512 MiB. */
  memoryBytes?: number;
  /** Most tool calls one run may make. Default 200, ceiling 5000. */
  maxCalls?: number;
  /** Longest program accepted, in bytes. Default 20000, ceiling 200000. */
  maxSourceBytes?: number;
  /** Largest result returned to the model, in bytes of JSON. Longer results are cut and flagged `truncated`. Default 16000, ceiling 1000000. */
  maxResultBytes?: number;
  /** Largest `console.log` capture returned, in bytes. Default 8000, ceiling 200000. */
  maxLogBytes?: number;
  /** Largest single tool result handed INTO the sandbox, in bytes of JSON; a bigger one makes that call throw. Default 1000000, ceiling 10000000. */
  maxCallResultBytes?: number;
  /**
   * Most runs executing at once on this gate; more are refused (code `busy`), not queued. Default 4, ceiling 64.
   * One count for all callers; `maxRunsPerPrincipal` limits one caller's share. Worst-case CPU is about `timeoutMs` x this.
   */
  maxConcurrentRuns?: number;
  /**
   * Most runs one caller may have executing at once; more are refused (code `busy`), not queued. The caller is
   * `_meta.principal`, else the tenant partition (`partitionFrom`); a caller with neither is limited only by
   * `maxConcurrentRuns`. Default half of `maxConcurrentRuns`, rounded up (2 with its default of 4), ceiling 64.
   * Set it to the value of `maxConcurrentRuns` for no per-caller limit.
   * With `rateLimit` set, `rateLimit.concurrency` also caps one caller's runs (see `GateConfig.codeMode`).
   */
  maxRunsPerPrincipal?: number;
  /** Largest `gate_search_api` answer, in characters. Default 8000, ceiling 100000. */
  maxSearchChars?: number;
  /** Default number of tools one `gate_search_api` answer declares. Default 8; the caller may ask for up to 25. */
  maxSearchResults?: number;
}

/** `codeMode: { mode, limits }`. */
export interface CodeModeConfig {
  /**
   * `"both"` (the default): the two code-mode tools are listed first and every upstream tool stays listed and callable.
   * `"only"`: only the two code-mode tools are listed, and a direct `tools/call` of an upstream tool is refused with a
   * message that says so; the upstream tools stay reachable from `gate_execute`. (containerization-platform-web's
   * `tools` is `codeMode: false`, its `both` is `"both"`, its `code` is `"only"`.)
   */
  mode?: "both" | "only";
  limits?: CodeModeLimits;
}

/** What `GateConfig.codeMode` accepts. `true` means `"both"`. */
export type CodeModeSetting = boolean | "both" | "only" | CodeModeConfig;

export type ResolvedLimits = Required<CodeModeLimits>;

export const CODE_MODE_DEFAULTS: ResolvedLimits = {
  timeoutMs: 30_000,
  cpuMs: 5_000,
  memoryBytes: 64 * 1024 * 1024,
  maxCalls: 200,
  maxSourceBytes: 20_000,
  maxResultBytes: 16_000,
  maxLogBytes: 8_000,
  maxCallResultBytes: 1_000_000,
  maxConcurrentRuns: 4,
  maxRunsPerPrincipal: 2, // follows maxConcurrentRuns unless configured: see resolveCodeMode
  maxSearchChars: 8_000,
  maxSearchResults: 8,
};

/** [floor, ceiling] of every limit. */
export const CODE_MODE_BOUNDS: Record<keyof ResolvedLimits, readonly [number, number]> = {
  timeoutMs: [100, 600_000],
  cpuMs: [10, 60_000],
  memoryBytes: [1024 * 1024, 512 * 1024 * 1024],
  maxCalls: [1, 5_000],
  maxSourceBytes: [100, 200_000],
  maxResultBytes: [100, 1_000_000],
  maxLogBytes: [0, 200_000],
  maxCallResultBytes: [1_000, 10_000_000],
  maxConcurrentRuns: [1, 64],
  maxRunsPerPrincipal: [1, 64],
  maxSearchChars: [500, 100_000],
  maxSearchResults: [1, 25],
};

export const CODE_MODE_LIMIT_KEYS = Object.keys(CODE_MODE_DEFAULTS) as Array<keyof ResolvedLimits>;

export interface ResolvedCodeMode {
  mode: "both" | "only";
  limits: ResolvedLimits;
}

/** The effective setting, or `undefined` when code mode is off. Values outside a bound are clamped (validation rejects them first). */
export function resolveCodeMode(setting: CodeModeSetting | undefined): ResolvedCodeMode | undefined {
  if (setting === undefined || setting === false) return undefined;
  const cfg: CodeModeConfig = setting === true ? {} : typeof setting === "string" ? { mode: setting } : setting;
  const limits = { ...CODE_MODE_DEFAULTS };
  for (const k of CODE_MODE_LIMIT_KEYS) {
    const v = cfg.limits?.[k];
    if (typeof v === "number" && Number.isFinite(v)) {
      const [lo, hi] = CODE_MODE_BOUNDS[k];
      limits[k] = Math.min(hi, Math.max(lo, Math.floor(v)));
    }
  }
  if (cfg.limits?.maxRunsPerPrincipal === undefined) limits.maxRunsPerPrincipal = Math.ceil(limits.maxConcurrentRuns / 2);
  return { mode: cfg.mode ?? "both", limits };
}
