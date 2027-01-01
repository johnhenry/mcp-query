// EXPERIMENTAL, MAY CHANGE. Gate policy for the MCP files extension (`io.modelcontextprotocol/files`,
// Experimental upstream, no SEP). See packages/mcp-query/docs/files-extension.md.
//
// Owner decision (binding): uploads bypass the gate by design (the client sends bytes straight to a URL the
// server names), so the gate DENIES them unless every upload URL's host is on `allowUploadHosts`. Download
// URLs in results follow the same allowlist. Allowed uploads are audited with file name, size, digest and
// host, never content and never the URL (the client puts those on the audit entry's `files`).
//
// Self-contained on purpose: it needs only the shape of the wire, not a newer @johnhenry/mcp-query.

import { AuthorizationError } from "@johnhenry/mcp-query/server";
import type { Operation, RequestInterceptor } from "@johnhenry/mcp-query";

const FILES_EXT = "io.modelcontextprotocol/files";
const FILE_KEYWORD = "x-mcp-file";

/** Gate policy for the experimental files extension. Set as `GateConfig.experimental.files`. */
export interface GateFilesPolicy {
  /**
   * Host globs (`files.example.com`, `*.storage.example.com`) an upload target URL must match. Empty or
   * absent: every upload round is refused (the default, with or without this policy).
   */
  allowUploadHosts?: string[];
  /** Host globs a download target URL in a result (or in `client.fetchDownload`) must match. Empty or absent: none match. */
  allowDownloadHosts?: string[];
  /**
   * What happens to a download target whose host is not allowed: `"strip"` (default) removes just that entry
   * from the result's `_meta`; `"refuse"` fails the whole call.
   */
  downloads?: "strip" | "refuse";
  /** Refuse a call whose `x-mcp-file` argument is larger than this many bytes (the tool's own `maxSize` still applies). */
  maxFileSize?: number;
  /** MIME allowlist for `x-mcp-file` arguments (`application/pdf`, `image/*`). Absent: any type. */
  accept?: string[];
  /**
   * Allow uploads to `allowUploadHosts`. In library mode the gate's own client performs them. As a gateway, the gate passes the
   * upload request on to a consumer that speaks 2026-07-28 and declares `upload`; the consumer sends the bytes. Default false.
   */
  upload?: boolean;
  /** How long a consumer has for the transfer and the repeated call, in ms. Default one hour. */
  uploadTimeoutMs?: number;
  /** Let the gate's own client declare `download` to upstreams. Default false. */
  download?: boolean;
}

/** The first protocol revision the extension exists in. */
const FIRST_REVISION = "2026-07-28";

/**
 * Why an upstream cannot send file targets although the policy expects some, or undefined if it can (or if that
 * is not known yet: a lazy upstream that may still negotiate). `era` is what a live connection negotiated.
 */
export function filesProtocolProblem(
  policy: GateFilesPolicy | undefined,
  upstream: { versions?: readonly string[]; versionNegotiation?: { mode?: unknown } },
  era: "modern" | "legacy" | undefined,
): string | undefined {
  if (!policy || !(policy.allowDownloadHosts?.length || policy.allowUploadHosts?.length || policy.download || policy.upload)) return undefined;
  const { versions, versionNegotiation } = upstream;
  const modern = versionNegotiation ? (versionNegotiation.mode ?? "legacy") !== "legacy" : versions?.some((v) => v >= FIRST_REVISION) === true;
  if (!modern) return `it speaks the 2025 protocol; if the server knows ${FIRST_REVISION}, set versions: ["${FIRST_REVISION}"] on it`;
  return era === "legacy" ? "the server only speaks the 2025 protocol" : undefined;
}

const escapeRe = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
export function hostAllowed(host: string, globs: readonly string[] | undefined): boolean {
  if (!globs?.length) return false;
  return globs.some((g) => new RegExp("^" + g.toLowerCase().split("*").map(escapeRe).join(".*") + "$").test(host.toLowerCase()));
}

function acceptAllows(accept: readonly string[], mime: string): boolean {
  const mt = mime.toLowerCase().split(";")[0]!.trim();
  return accept.some((a) => {
    const x = a.toLowerCase().trim();
    return x === "*/*" || (x.endsWith("/*") ? mt.startsWith(x.slice(0, -1)) : mt === x);
  });
}

/** The host a target sends to; a `path` target goes to the upstream's own (`mcpHost`). A name in parentheses is no host: never allowed. */
const hostOf = (target: unknown, mcpHost?: string): string => {
  const { url, path } = (target ?? {}) as { url?: unknown; path?: unknown };
  if (typeof url !== "string") return typeof path === "string" && mcpHost ? mcpHost.toLowerCase() : "(no-url)";
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "(unparseable)";
  }
};

const known = (host: string, globs: readonly string[] | undefined): boolean => !host.startsWith("(") && hostAllowed(host, globs);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An upload round in either shape the draft has had. Until 2026-12-14 it was its own result type
 * (`resultType: "upload_required"`, `uploads` at the top level). Since then it is a core `input_required`
 * result with the targets under `_meta["io.modelcontextprotocol/files"].uploads`. A present `uploads` member
 * that is not a list counts as an upload round with nothing to check, which is refused.
 */
function uploadRound(result: Record<string, unknown>): { uploads: unknown[]; label: string; legacy: boolean } | undefined {
  if (result.resultType === "upload_required") {
    return { uploads: Array.isArray(result.uploads) ? result.uploads : [], label: "upload_required", legacy: true };
  }
  if (result.resultType !== "input_required" || !isRecord(result._meta)) return undefined;
  const ext = result._meta[FILES_EXT];
  if (!isRecord(ext) || ext.uploads === undefined || ext.uploads === null) return undefined;
  return { uploads: Array.isArray(ext.uploads) ? ext.uploads : [], label: "upload request", legacy: false };
}

/** Names of the top-level params of a tool's input schema that carry `x-mcp-file`. */
function fileParams(def: Operation["def"]): string[] {
  const props = (def?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return Object.entries(props ?? {}).filter(([, v]) => isRecord(v) && v[FILE_KEYWORD] !== undefined && v[FILE_KEYWORD] !== false).map(([k]) => k);
}

/** Judge one tool result: refuse an upload round, strip or refuse download targets. Returns the result to pass on. */
function judgeResult(op: Operation, result: Record<string, unknown>, policy: GateFilesPolicy | undefined, mcpHost: string | undefined): Record<string, unknown> {
  const host = (t: unknown) => hostOf(t, mcpHost);
  // An upload round that reached the gate unhandled: deny by default, name the hosts, never the URLs.
  const round = uploadRound(result);
  if (round) {
    const hosts = [...new Set(round.uploads.map(host))];
    const blocked = hosts.filter((h) => !known(h, policy?.allowUploadHosts));
    // The consumer performs this one; the client has checked every target and passed each through this chain.
    if (op.relaysUploads && policy?.upload && !round.legacy && hosts.length > 0 && blocked.length === 0) {
      op.state.files = { phase: "upload", hosts, action: "relayed" };
      return result;
    }
    op.state.files = { phase: "upload", hosts, action: "refused" };
    if (blocked.length > 0 || hosts.length === 0) {
      throw new AuthorizationError(
        `${round.label} refused: ${blocked.length ? `upload host(s) ${blocked.join(", ")} not on the gate's allowUploadHosts` : "no upload hosts to check"}. Uploads bypass the gate, so it denies them unless every target host is allowlisted.`,
      );
    }
    throw new Error(
      `${round.label} refused: its hosts (${hosts.join(", ")}) are allowlisted, but the gate does not relay upload rounds to consumers` +
        (round.legacy ? " in this older shape" : policy?.upload ? " from a finished task" : " unless experimental.files.upload is set"),
    );
  }

  // Download targets in the result (policy-configured gates only).
  if (policy) {
    const meta = isRecord(result._meta) ? result._meta : undefined;
    const ext = meta && isRecord(meta[FILES_EXT]) ? (meta[FILES_EXT] as Record<string, unknown>) : undefined;
    const downloads = Array.isArray(ext?.downloads) ? (ext!.downloads as unknown[]) : undefined;
    if (meta && ext && downloads) {
      const kept = downloads.filter((d) => known(host(d), policy.allowDownloadHosts));
      if (kept.length < downloads.length) {
        const dropped = [...new Set(downloads.filter((d) => !kept.includes(d)).map(host))];
        op.state.files = { phase: "download", hosts: dropped, action: policy.downloads === "refuse" ? "refused" : "stripped" };
        if (policy.downloads === "refuse") {
          throw new AuthorizationError(`result refused: download host(s) ${dropped.join(", ")} not on the gate's allowDownloadHosts`);
        }
        const nextExt: Record<string, unknown> = { ...ext };
        if (kept.length) nextExt.downloads = kept;
        else delete nextExt.downloads;
        const nextMeta: Record<string, unknown> = { ...meta };
        if (Object.keys(nextExt).length) nextMeta[FILES_EXT] = nextExt;
        else delete nextMeta[FILES_EXT];
        const out: Record<string, unknown> = { ...result, _meta: nextMeta };
        if (!Object.keys(nextMeta).length) delete out._meta;
        return out;
      }
    }
  }
  return result;
}

/**
 * The interceptor. Always installed by the gate (so an upstream upload round, in the old `upload_required`
 * shape or the current `input_required` + `_meta` one, is refused by default); the
 * download and argument limits apply only when `experimental.files` is configured, so a gate without it
 * behaves exactly as before. `mcpHostOf` names the host of an upstream's MCP address, which a target given as
 * a `path` goes to; without it such a download target counts as not allowed.
 */
export function filesGuard(policy: GateFilesPolicy | undefined, mcpHostOf?: (server: string) => string | undefined): RequestInterceptor {
  return async (op, next) => {
    const judge = (result: Record<string, unknown>) => judgeResult(op, result, policy, mcpHostOf?.(op.peer));
    // The client's own upload / download step, as a separate operation: judge the host before any bytes move.
    if (op.kind === "extension" && (op.method === "files/upload" || op.method === "files/download")) {
      const upload = op.method === "files/upload";
      const host = String((op.args as { host?: unknown } | undefined)?.host ?? op.target);
      if (!hostAllowed(host, upload ? policy?.allowUploadHosts : policy?.allowDownloadHosts)) {
        throw new AuthorizationError(`file ${upload ? "upload" : "download"} to host "${host}" refused: not on the gate's ${upload ? "allowUploadHosts" : "allowDownloadHosts"}`);
      }
      return next(op);
    }
    // A finished task carries the tool's result inside the task: judge it like the result of a direct call. The gateway
    // hands it to a consumer as the `tools/call` result (one that did not declare tasks) or in the `tasks/get` answer.
    if (op.kind === "task") {
      const answer = await next(op);
      if (!isRecord(answer)) return answer;
      const task = judge(answer);
      if (!isRecord(task.result)) return task;
      const inner = judge(task.result);
      return inner === task.result ? task : { ...task, result: inner };
    }
    if (op.kind !== "call" && op.kind !== "query") return next(op);

    // Argument limits (policy-configured gates only).
    if (policy && (policy.maxFileSize !== undefined || policy.accept)) {
      for (const param of fileParams(op.def)) {
        const v = op.args?.[param];
        if (!isRecord(v)) continue;
        if (policy.maxFileSize !== undefined && typeof v.size === "number" && v.size > policy.maxFileSize) {
          throw new AuthorizationError(`file argument "${param}" refused: ${v.size} bytes exceeds the gate's maxFileSize of ${policy.maxFileSize}`);
        }
        if (policy.accept && typeof v.mimeType === "string" && !acceptAllows(policy.accept, v.mimeType)) {
          throw new AuthorizationError(`file argument "${param}" refused: ${v.mimeType} is not on the gate's accept list`);
        }
      }
    }

    const result = await next(op);
    return isRecord(result) ? judge(result) : result;
  };
}
