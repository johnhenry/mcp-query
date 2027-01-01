// EXPERIMENTAL, MAY CHANGE. File uploads and downloads over MCP (`io.modelcontextprotocol/files`).
//
// The extension is Experimental upstream: it is not part of the MCP specification (SEP-3635 proposes
// it, open and in draft), and the draft changes under us. Everything in this file follows the draft
// at https://github.com/modelcontextprotocol/experimental-ext-file-uploads
// (specification/draft/file-uploads.md, commit de5d3fb0e82cbc6ed3c5f2644704f6d81897106b) and the
// announcement post https://blog.modelcontextprotocol.io/posts/exploring-file-uploads-and-downloads-in-mcp/ .
// Nothing here runs unless the client opts in with `experimental: { files: ... }`.
//
// This module is pure (no I/O, no Node imports) so it loads in a browser bundle and in mcp-gate.

/** The extension identifier. Also the key under a result's `_meta` that carries download targets. */
export const FILES_EXT = "io.modelcontextprotocol/files";
/** The schema keyword that marks a file argument. */
export const FILE_KEYWORD = "x-mcp-file";

/** Settings object of the extension (client: `upload`/`download`; server: `upload`/`maxInlineBytes`). */
export interface FilesSettings {
  upload?: Record<string, never>;
  download?: Record<string, never>;
  maxInlineBytes?: number;
  revision?: string;
}

/** Value of `x-mcp-file` on a tool's argument schema. */
export interface FileInputDescriptor {
  /** Media types or dot-prefixed extensions for a file picker. Servers can reject a file by type. */
  accept?: string[];
  /** Maximum decoded size of each file in bytes, for inline and out-of-band transfer. */
  maxSize?: number;
}

export interface FileDigest {
  algorithm: "sha-256";
  /** base64url, no padding */
  value: string;
}

/** The wire shape of a file argument. */
export interface FileInput {
  id: string;
  name?: string;
  mimeType: string;
  size: number;
  digest?: FileDigest;
  /** RFC 4648 base64. Absent on a non-empty file means "upload out of band". */
  data?: string;
}

export interface UploadForm {
  fields: { name: string; value: string }[];
  fileField: string;
}

export interface UploadTarget {
  fileId: string;
  url?: string;
  path?: string;
  method?: "PUT" | "POST";
  form?: UploadForm;
  headers?: Record<string, string>;
  credentials: "omit" | "include";
  expiresAt?: string;
  _meta?: Record<string, unknown>;
}

export interface DownloadTarget {
  name?: string;
  mimeType: string;
  size: number;
  digest?: FileDigest;
  url?: string;
  path?: string;
  headers?: Record<string, string>;
  credentials: "omit" | "include";
  expiresAt?: string;
  _meta?: Record<string, unknown>;
}

/**
 * An upload request: a core `input_required` result with the targets under
 * `_meta["io.modelcontextprotocol/files"].uploads`, a `requestState` and no `inputRequests`. The members are
 * unvalidated here (`unknown`): the client checks them before it uploads anything.
 */
export interface UploadRequestShape {
  resultType: "input_required";
  requestState?: unknown;
  inputRequests?: unknown;
  _meta: Record<string, unknown>;
  [key: string]: unknown;
}

/** The raw `uploads` member of an upload request (unvalidated); undefined when absent or `null`. */
function uploadsOf(value: unknown): unknown {
  if (typeof value !== "object" || value === null || (value as { resultType?: unknown }).resultType !== "input_required") return undefined;
  const ext = (value as { _meta?: Record<string, unknown> | null })._meta?.[FILES_EXT];
  return (ext as { uploads?: unknown } | null | undefined)?.uploads ?? undefined;
}

/**
 * True for an upload request (see {@link UploadRequestShape}): never cache one, never show it to a model. An
 * `uploads` member that is present but malformed still counts, so the client refuses it instead of treating the
 * result as an ordinary `input_required` round.
 */
export function isUploadRequest(value: unknown): value is UploadRequestShape {
  return uploadsOf(value) !== undefined;
}

/** The raw upload target list of an upload request (entries unvalidated), or undefined if it is not a list. */
export function uploadTargetsOf(request: UploadRequestShape): unknown[] | undefined {
  const uploads = uploadsOf(request);
  return Array.isArray(uploads) ? uploads : undefined;
}

/** What a caller may pass for a file parameter. A `File` is a `Blob`. A bare string is UTF-8 text. */
export type FileValue = Blob | { name?: string; mimeType?: string; data: Blob | Uint8Array | ArrayBuffer | string };

/** Options for the experimental files support (`MCPClientConfig.experimental.files`). */
export interface ExperimentalFilesOptions {
  /**
   * Declare `upload` (the out-of-band flow): the client sends file bytes straight to URLs the server names.
   * Default false, so that is a choice you make. See docs/files-extension.md. Inline transfer needs no `upload`.
   */
  upload?: boolean;
  /** Declare `download` (the client accepts download targets). Default true. */
  download?: boolean;
  /** Cap, in bytes, on inline `data` per request. The effective limit is the smaller of this and the server's `maxInlineBytes`. */
  maxInlineBytes?: number;
  /** Injectable `fetch` for uploads and downloads. Defaults to the global. */
  fetch?: typeof fetch;
  /** Permit `http://` targets and loopback addresses (localhost, 127.0.0.0/8, ::1). Default false. */
  allowInsecureLocalhost?: boolean;
  /** Permit targets on private, link-local, loopback or otherwise non-global addresses. Default false. */
  allowPrivateAddresses?: boolean;
  /** Host globs every target must match (client-side allowlist; the gate has its own). Default: any public host. */
  allowedHosts?: string[];
  /**
   * Resolve a hostname to its addresses so a name that points at a private address is refused. The
   * browser-safe core cannot resolve names itself; in Node pass `dns.promises.lookup`-based code.
   * Without it, only IP-literal hosts and `localhost` names are checked, and DNS rebinding is NOT covered.
   */
  resolveHost?: (host: string) => Promise<string[]>;
  /** Always send a SHA-256 `digest` (otherwise only when the tool's schema requires it). */
  digest?: boolean;
  /** Per-transfer timeout in ms. Default 60000. */
  timeoutMs?: number;
  /** Clock, for `expiresAt` checks. Default `Date.now`. */
  now?: () => number;
}

/**
 * Where a connection sends its MCP requests and with which credential (`ConnectionConfig.experimental.files`). Targets
 * given as a `path`, and targets with `credentials: "include"`, are refused without it: the transport a connection uses
 * does not reveal either. Ignored on stdio, which has no address: the draft allows only `url` targets with `omit` there.
 */
export interface FilesEndpoint {
  /** The URL MCP requests go to (after redirects, if it redirects). A target's `path` is appended to it. */
  mcpAddress: string | URL;
  /** The server's canonical URI, if authorization told you one. An `include` target's `url` must have its origin. Default: `mcpAddress`. */
  canonicalUri?: string | URL;
  /**
   * The `Authorization` header value the MCP requests carry (`Bearer ...`), read for each transfer. Sent only with an
   * `include` target. Absent: `include` targets are refused. Return undefined when requests carry none.
   */
  authorization?: string | (() => string | undefined | Promise<string | undefined>);
}

/** Audit detail of a files step. Names, sizes, digests and hosts only: never content, never a URL. */
export interface AuditFiles {
  phase: "upload" | "download";
  fileId?: string;
  name?: string;
  mimeType?: string;
  size?: number;
  digest?: string;
  host?: string;
  method?: string;
  /**
   * A policy (the gate) acted on these hosts without performing the step: `refused` an upload round, `stripped` download
   * targets, `relayed` upload targets to the consumer, or `answered`: the consumer repeated the call, which says it uploaded.
   */
  hosts?: string[];
  action?: "refused" | "stripped" | "relayed" | "answered";
}

/** Normalise the config key: `true` is the defaults. */
export function resolveFilesOptions(v: boolean | ExperimentalFilesOptions | undefined): ExperimentalFilesOptions | undefined {
  if (v === undefined || v === false) return undefined;
  return v === true ? {} : v;
}

/** The `extensions` entry a client declares for these options. */
export function clientFilesSettings(o: ExperimentalFilesOptions): FilesSettings {
  return { ...(o.upload ? { upload: {} } : {}), ...(o.download === false ? {} : { download: {} }) };
}

// ── schema ────────────────────────────────────────────────────────────────

/** The top-level properties of a tool's input schema marked `x-mcp-file`. Array items and anyOf/oneOf branches are not scanned (unverified). */
export function findFileParams(inputSchema: unknown): Map<string, { descriptor: FileInputDescriptor; requiresDigest: boolean }> {
  const out = new Map<string, { descriptor: FileInputDescriptor; requiresDigest: boolean }>();
  const props = (inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  if (!props || typeof props !== "object") return out;
  for (const [name, schema] of Object.entries(props)) {
    const kw = (schema as Record<string, unknown> | null)?.[FILE_KEYWORD];
    if (kw === undefined || kw === null || kw === false) continue;
    const d = typeof kw === "object" ? (kw as FileInputDescriptor) : {};
    const required = (schema as { required?: unknown }).required;
    out.set(name, {
      descriptor: {
        ...(Array.isArray(d.accept) ? { accept: d.accept.filter((x): x is string => typeof x === "string") } : {}),
        ...(typeof d.maxSize === "number" ? { maxSize: d.maxSize } : {}),
      },
      requiresDigest: Array.isArray(required) && required.includes("digest"),
    });
  }
  return out;
}

/** Does `mimeType`/`name` satisfy an `accept` list (`type/subtype`, `type/*`, `.ext`)? An empty/absent list accepts everything. */
export function acceptsFile(accept: readonly string[] | undefined, mimeType: string, name?: string): boolean {
  if (!accept || accept.length === 0) return true;
  const mt = mimeType.toLowerCase().split(";")[0]!.trim();
  const lower = (name ?? "").toLowerCase();
  return accept.some((a) => {
    const x = a.toLowerCase().trim();
    if (x.startsWith(".")) return lower.endsWith(x);
    if (x === "*/*") return true;
    if (x.endsWith("/*")) return mt.startsWith(x.slice(0, -1));
    return mt === x;
  });
}

// ── hosts and addresses ───────────────────────────────────────────────────

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Match a hostname against host globs (`*` matches any run of characters). Case-insensitive. */
export function hostMatches(host: string, globs: readonly string[] | undefined): boolean {
  if (!globs || globs.length === 0) return false;
  const h = host.toLowerCase();
  return globs.some((g) => new RegExp("^" + g.toLowerCase().split("*").map(escapeRe).join(".*") + "$").test(h));
}

/** A host without the brackets of an IPv6 literal and without the final dot of a fully qualified name. */
const stripBrackets = (h: string) => h.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");

/** Hosts only this machine can reach (loopback addresses and `localhost` names). */
export function isLoopbackHost(host: string): boolean {
  const h = stripBrackets(host);
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "::ffff:127.0.0.1") return true;
  return /^127(\.\d{1,3}){3}$/.test(h);
}

function ipv4Octets(h: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return undefined;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : undefined;
}

/** The eight groups of an IPv6 address (a zone is ignored, the last 32 bits may be dotted); undefined when it is none. */
function ipv6Groups(h: string): number[] | undefined {
  let text = h.split("%")[0]!;
  const dotted = text.slice(text.lastIndexOf(":") + 1);
  if (dotted.includes(".")) {
    const o = ipv4Octets(dotted) as [number, number, number, number] | undefined;
    if (!o) return undefined;
    text = `${text.slice(0, -dotted.length)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const [head, tail] = halves.map((p) => (p === "" ? [] : p.split(":"))) as [string[], string[] | undefined];
  const gap = 8 - head.length - (tail?.length ?? 0);
  if (tail ? gap < 1 : gap !== 0) return undefined;
  const all = [...head, ...Array<string>(tail ? gap : 0).fill("0"), ...(tail ?? [])];
  return all.every((x) => /^[0-9a-f]{1,4}$/.test(x)) ? all.map((x) => parseInt(x, 16)) : undefined;
}

/** True for an IPv4 or IPv6 literal that is not globally reachable (RFC 6890 special-purpose ranges, loopback, link-local, ULA, multicast). */
export function isNonGlobalAddress(host: string): boolean {
  const h = stripBrackets(host);
  const v4 = ipv4Octets(h);
  if (v4) {
    const [a, b, c] = v4 as [number, number, number, number];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (!h.includes(":")) return false;
  const g = ipv6Groups(h);
  if (!g) return true; // not an address anyone can reach
  const [g0, g1, g2] = g as [number, number, number];
  const v4At = (i: number) => isNonGlobalAddress(`${g[i]! >> 8}.${g[i]! & 255}.${g[i + 1]! >> 8}.${g[i + 1]! & 255}`);
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // An IPv4 address inside: mapped, translated (SIIT), NAT64 and 6to4 reach what that address reaches.
  if ((zero(0, 5) && g[5] === 0xffff) || (zero(0, 4) && g[4] === 0xffff && g[5] === 0) || (g0 === 0x64 && g1 === 0xff9b && zero(2, 6))) return v4At(6);
  if (g0 === 0x2002) return v4At(1);
  return (
    zero(0, 6) || // ::, ::1 and the retired IPv4-compatible ::a.b.c.d
    (g0 === 0x64 && g1 === 0xff9b && g2 === 1) || // local-use NAT64
    (g0 === 0x100 && zero(1, 4)) || // discard-only
    (g0 === 0x2001 && (g1 === 0 || g1 === 0xdb8 || (g1 === 2 && g2 === 0))) || // Teredo, documentation, benchmarking
    (g0 === 0x3fff && g1 < 0x1000) || // documentation
    g0 === 0x5f00 || // segment routing
    (g0 & 0xfe00) === 0xfc00 || // unique local
    (g0 & 0xff80) === 0xfe80 || // link-local, and the retired site-local fec0::/10
    (g0 & 0xff00) === 0xff00 // multicast
  );
}

// ── targets ───────────────────────────────────────────────────────────────

/** A target the client refuses. `reason` is stable and safe to log; it never contains the URL or its query. */
export class FileTargetError extends Error {
  constructor(readonly reason: string, message?: string) {
    super(message ?? `file target refused: ${reason}`);
    this.name = "FileTargetError";
  }
}

export interface TargetCheckOptions {
  allowInsecureLocalhost?: boolean;
  allowPrivateAddresses?: boolean;
  /** The connection's MCP address and canonical URI. Absent (stdio, or not configured): `path` and `include` targets are refused. */
  endpoint?: FilesEndpoint;
  allowedHosts?: readonly string[];
  /** Milliseconds since the epoch. */
  now: number;
}

const TARGET_KEYS_UPLOAD = ["fileId", "url", "path", "method", "form", "headers", "credentials", "expiresAt", "_meta"];
const TARGET_KEYS_DOWNLOAD = ["name", "mimeType", "size", "digest", "url", "path", "headers", "credentials", "expiresAt", "_meta"];

// Fetch's forbidden request headers (https://fetch.spec.whatwg.org/#forbidden-request-header).
const FORBIDDEN_HEADERS = new Set([
  "accept-charset", "accept-encoding", "access-control-request-headers", "access-control-request-method", "connection",
  "content-length", "cookie", "cookie2", "date", "dnt", "expect", "host", "keep-alive", "origin", "referer", "set-cookie",
  "te", "trailer", "transfer-encoding", "upgrade", "via", "authorization",
]);
const PROXY_STEERING = new Set(["forwarded", "x-original-url", "x-rewrite-url", "x-http-method-override", "x-http-method", "x-method-override"]);
const FORM_HEADERS = new Set(["content-type", "content-encoding", "content-range", "content-digest", "repr-digest"]);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** The draft's `path` grammar: `1*( "/" segment )`; `.` and `..` segments are refused separately. */
const TARGET_PATH = /^(?:\/[A-Za-z0-9\-_~.]+)+$/;
/** Control characters (tab excepted) and anything a header cannot carry. */
const BAD_HEADER_VALUE = /[^\t\u0020-\u007e\u0080-\u00ff]/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface CheckedTarget {
  url: URL;
  method: "PUT" | "POST" | "GET";
  headers: Record<string, string>;
  credentials: "omit" | "include";
  expiresAtMs?: number;
}

/**
 * Validate one upload or download target against the draft's "Targets" rules, plus the safety
 * options. Synchronous: DNS resolution (`resolveHost`) is applied by the caller. `path` and `credentials: "include"`
 * targets need `endpoint`. A `null` member is treated as absent.
 */
export function checkTarget(raw: unknown, direction: "upload" | "download", o: TargetCheckOptions): CheckedTarget {
  if (!isRecord(raw)) throw new FileTargetError("not-an-object");
  const t = members(raw, direction === "upload" ? TARGET_KEYS_UPLOAD : TARGET_KEYS_DOWNLOAD);
  const hasUrl = t.url !== undefined;
  const hasPath = t.path !== undefined;
  if (hasUrl === hasPath) throw new FileTargetError("needs-exactly-one-of-url-and-path");
  if (t.credentials !== "omit" && t.credentials !== "include") throw new FileTargetError("bad-credentials");
  if (direction === "upload" && typeof t.fileId !== "string") throw new FileTargetError("missing-fileId");
  if (direction === "download" && (typeof t.mimeType !== "string" || typeof t.size !== "number" || !Number.isInteger(t.size) || t.size < 0)) {
    throw new FileTargetError("bad-download-metadata");
  }
  if (direction === "download") {
    if (t.name !== undefined && typeof t.name !== "string") throw new FileTargetError("bad-download-metadata");
    if (t.digest !== undefined) {
      const d = isRecord(t.digest) ? members(t.digest, ["algorithm", "value"]) : {};
      if (d.algorithm !== "sha-256" || typeof d.value !== "string") throw new FileTargetError("bad-digest");
    }
  }
  const method = direction === "download" ? "GET" : t.method === undefined ? "PUT" : t.method;
  if (method !== "PUT" && method !== "POST" && method !== "GET") throw new FileTargetError("bad-method");
  if (t.form !== undefined) {
    if (direction !== "upload" || method !== "POST") throw new FileTargetError("form-needs-post");
    checkForm(t.form);
  }

  const include = t.credentials === "include";
  let url: URL;
  if (hasPath) {
    url = resolvePath(t.path, o.endpoint);
  } else {
    if (typeof t.url !== "string") throw new FileTargetError("url-not-a-string");
    try {
      url = new URL(t.url);
    } catch {
      throw new FileTargetError("unparseable-url");
    }
    if (url.username || url.password) throw new FileTargetError("userinfo-in-url");
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol === "http:") {
    // A `path` target has the MCP address's own scheme, which the host chose: http is fine there on loopback.
    if (!(loopback && (o.allowInsecureLocalhost || hasPath))) throw new FileTargetError("insecure-scheme", "file target refused: only https targets are accepted (http only for loopback with allowInsecureLocalhost)");
  } else if (url.protocol !== "https:") {
    throw new FileTargetError("unsupported-scheme");
  }
  const host = url.hostname;
  // The MCP address itself may be private (an internal server): a `path` under it reaches nothing new.
  if (!hasPath && !o.allowPrivateAddresses && !(loopback && o.allowInsecureLocalhost) && (loopback || isNonGlobalAddress(host))) {
    throw new FileTargetError("private-address", "file target refused: the host is a loopback, private or link-local address");
  }
  if (o.allowedHosts && o.allowedHosts.length > 0 && !hostMatches(host, o.allowedHosts)) throw new FileTargetError("host-not-allowed");

  const headers: Record<string, string> = {};
  const hdrs = t.headers;
  if (hdrs !== undefined && !isRecord(hdrs)) throw new FileTargetError("bad-headers");
  for (const [name, value] of Object.entries(isRecord(hdrs) ? hdrs : {})) {
    const n = name.toLowerCase();
    if (typeof value !== "string" || !TOKEN.test(name) || BAD_HEADER_VALUE.test(value)) throw new FileTargetError("bad-header");
    if (FORBIDDEN_HEADERS.has(n) || n.startsWith("proxy-") || n.startsWith("sec-")) throw new FileTargetError("forbidden-header");
    if ((include || hasPath) && (PROXY_STEERING.has(n) || n.startsWith("x-forwarded-"))) throw new FileTargetError("proxy-steering-header");
    if (t.form !== undefined && FORM_HEADERS.has(n)) throw new FileTargetError("form-header");
    headers[name] = value;
  }
  if (include) {
    if (!hasPath && !(o.endpoint && url.origin === endpointUrl(o.endpoint.canonicalUri ?? o.endpoint.mcpAddress).origin)) {
      throw new FileTargetError("credentials-origin", "file target refused: credentials \"include\" is only honoured on the MCP server's own origin (the connection's experimental.files.mcpAddress or canonicalUri)");
    }
    if (o.endpoint?.authorization === undefined) {
      throw new FileTargetError("no-credential", "file target refused: it asks for the MCP credential, and the connection's experimental.files.authorization is not set");
    }
  }
  let expiresAtMs: number | undefined;
  if (t.expiresAt !== undefined) {
    if (typeof t.expiresAt !== "string" || !/(Z|[+-]\d{2}:\d{2})$/i.test(t.expiresAt)) throw new FileTargetError("bad-expiresAt");
    expiresAtMs = Date.parse(t.expiresAt);
    if (Number.isNaN(expiresAtMs)) throw new FileTargetError("bad-expiresAt");
    if (expiresAtMs <= o.now) throw new FileTargetError("expired", "file target refused: it has expired");
  }
  return { url, method, headers, credentials: t.credentials, ...(expiresAtMs !== undefined ? { expiresAtMs } : {}) };
}

/** The members of `v`, `null` ones left out (the draft reads them as absent). Throws on one that is not in `allowed`. */
function members(v: Record<string, unknown>, allowed: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === null || x === undefined) continue;
    if (!allowed.includes(k)) throw new FileTargetError("unknown-member");
    out[k] = x;
  }
  return out;
}

function endpointUrl(v: string | URL): URL {
  try {
    return new URL(v);
  } catch {
    throw new FileTargetError("bad-mcp-address", "file target refused: the connection's experimental.files has an address that is not a URL");
  }
}

/** Append a target's `path` to the path of the MCP address, before its query. */
function resolvePath(path: unknown, endpoint: FilesEndpoint | undefined): URL {
  if (typeof path !== "string" || !TARGET_PATH.test(path) || path.split("/").some((s) => s === "." || s === "..")) throw new FileTargetError("bad-path");
  if (!endpoint) {
    throw new FileTargetError("no-mcp-address", "file target refused: a path target needs the connection's experimental.files.mcpAddress (a stdio server has none)");
  }
  const url = endpointUrl(endpoint.mcpAddress);
  url.pathname = url.pathname.replace(/\/$/, "") + path;
  url.hash = url.username = url.password = "";
  return url;
}

function checkForm(form: unknown): void {
  if (!isRecord(form)) throw new FileTargetError("bad-form");
  members(form, ["fields", "fileField"]);
  if (!Array.isArray(form.fields) || typeof form.fileField !== "string") throw new FileTargetError("bad-form");
  const bad = (s: string) => s === "" || /[\u0000-\u001f\u007f"\\]/.test(s);
  if (bad(form.fileField)) throw new FileTargetError("bad-form");
  for (const f of form.fields) {
    if (isRecord(f)) members(f, ["name", "value"]);
    if (!isRecord(f) || typeof f.name !== "string" || typeof f.value !== "string") throw new FileTargetError("bad-form");
    if (bad(f.name) || f.name === form.fileField || /[\r\n\0]/.test(f.value)) throw new FileTargetError("bad-form");
  }
}

// ── results ───────────────────────────────────────────────────────────────

/** The raw `downloads` entries of a result's `_meta` (unvalidated), or []. */
export function downloadsOf(result: unknown): unknown[] {
  const meta = (result as { _meta?: Record<string, unknown> } | null | undefined)?._meta;
  const d = (meta?.[FILES_EXT] as { downloads?: unknown } | undefined)?.downloads;
  return Array.isArray(d) ? d : [];
}

/**
 * A tool result as a gateway may hand it to its own caller: without download targets that only the gateway can fetch,
 * a `path` (relative to the address the gateway itself connects to) and one that needs the gateway's credential.
 */
export function withoutLocalDownloads<T>(result: T): T {
  const downloads = downloadsOf(result);
  const kept = downloads.filter((d) => isRecord(d) && (d.path ?? undefined) === undefined && d.credentials !== "include");
  if (kept.length === downloads.length) return result;
  const meta = (result as { _meta: Record<string, unknown> })._meta;
  return { ...result, _meta: { ...meta, [FILES_EXT]: { ...(meta[FILES_EXT] as object), downloads: kept } } };
}

/**
 * Milliseconds until the earliest `expiresAt` among a result's download targets (0 once expired), or
 * undefined if the result carries none. A cached copy must not outlive this.
 */
export function downloadTtlMs(result: unknown, now: number = Date.now()): number | undefined {
  const downloads = downloadsOf(result);
  if (downloads.length === 0) return undefined;
  let min: number | undefined;
  for (const d of downloads) {
    const e = (d as { expiresAt?: unknown } | null)?.expiresAt;
    const ms = typeof e === "string" ? Date.parse(e) : NaN;
    // A target with no (or an unparseable) expiry is treated as already stale: no basis for keeping it.
    const left = Number.isNaN(ms) ? 0 : Math.max(0, ms - now);
    min = min === undefined ? left : Math.min(min, left);
  }
  return min;
}

/** The staleTime to cache `result` with: `base`, but no longer than its downloads' expiry. */
export function capStaleByDownloads(result: unknown, base: number | undefined, now: number = Date.now()): number | undefined {
  const ttl = downloadTtlMs(result, now);
  if (ttl === undefined) return base;
  return base === undefined ? ttl : Math.min(base, ttl);
}

/** Describe a files step for the audit trail (no URLs, no content). */
export function auditFilesFor(phase: "upload" | "download", t: { fileId?: string; name?: string; mimeType?: string; size?: number; digest?: FileDigest; method?: string }, host: string): AuditFiles {
  return {
    phase,
    ...(t.fileId !== undefined ? { fileId: t.fileId } : {}),
    ...(t.name !== undefined ? { name: t.name } : {}),
    ...(t.mimeType !== undefined ? { mimeType: t.mimeType } : {}),
    ...(t.size !== undefined ? { size: t.size } : {}),
    ...(t.digest ? { digest: `${t.digest.algorithm}:${t.digest.value}` } : {}),
    host,
    ...(t.method ? { method: t.method } : {}),
  };
}
