// mcp-gate — a config-driven MCP security/policy proxy. Assembles an mcp-query MCPClient
// (with an interceptor stack: authorize → approve → circuit-break → rate-limit → redact) behind a
// gateway Server, so an agent sees ONE governed MCP endpoint fronting many upstreams.

import { serveStdio, type ServeStdioOptions, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import type { InteractionBroker } from "@johnhenry/mcp-query";
import { createGateway, createGatewayHandler, rateLimit, type GatewayHandlerOptions } from "@johnhenry/mcp-query/server";
import { createAnswerGuard, createRequestGuard } from "./interaction.js";
import { policyListAnnotator, policyListFilter, policySkillFilter, type GateConfig, type GateUpstream } from "./config.js";
import { buildGateClient, tenantKey } from "./client.js";
import { resolveUpstream } from "./upstream.js";
import { validateGateUpstream } from "./validate.js";
import { BUILTIN_SKILLS_SERVER, builtinSkillsUpstream } from "./skills.js";
import { resolveCodeMode } from "./code-mode/config.js";
import { assertCodeModeAvailable, createCodeMode, type CodeModeHooks } from "./code-mode/index.js";
import type { MCPClient } from "@johnhenry/mcp-query";

export type { ApprovalConfig, ApprovalRequest, GateConfig, GatePolicy, GatePolicyRules, AnswerPolicy, AnswerPolicyRules, PolicyOptions, PolicyScope, PolicyRule, PolicyDecision, GateUpstream, StdioUpstreamSpec, HttpUpstreamSpec, SecretRef, UpstreamAuth, ClientCredentialsAuth, EnterpriseAuth } from "./config.js";
export type { RedactRule, RedactOptions } from "./redact.js";
export { redact, redactValue, redactTracked } from "./redact.js";
export { compilePolicy, explainPolicy, policyListAnnotator, policyListFilter, policySkillFilter } from "./config.js";
export { policyEventFilter, EventRateLimitError } from "./events.js";
export { resolveUpstream } from "./upstream.js";
export { resolveHttpUpstream } from "./upstream-http.js";
export { createGateClient, type GateClient } from "./client.js";
export { tokenSourceFor, cachedTokenSource, type UpstreamTokenSource } from "./upstream-auth.js";
export { validateGateConfig } from "./validate.js";
export { filesGuard, hostAllowed, type GateFilesPolicy } from "./files.js";
export {
  gateServerCard,
  gateCardUrl,
  createGateCardHandler,
  gateAiCatalog,
  createGateCatalogHandler,
  GATE_CARD_META_KEY,
  type GateCardConfig,
  type GateServerCard,
  type GateCatalogOptions,
  type GateAiCatalog,
} from "./card.js";
export { urlElicitationPolicy, compileUrlPolicy, createAnswerGuard, createRequestGuard, compileAnswerPolicy, type UrlElicitationPolicy, type AnswerGuardOptions } from "./interaction.js";
export { CircuitOpenError } from "@johnhenry/mcp-query/server";
export type { CodeModeConfig, CodeModeLimits, CodeModeSetting } from "./code-mode/config.js";
export { schemaToTs, toolDeclaration } from "./code-mode/dts.js";

export interface Gate {
  /** The gateway re-server (a v2-SDK Server — mcp-query moved to @modelcontextprotocol/server). Connect it to a transport (stdio / Streamable HTTP) to serve it — optional, see "library mode" in the README. */
  server: ReturnType<typeof createGateway>;
  /** The underlying mcp-query client fronting the upstreams. */
  client: MCPClient;
  /** Connect and register a new upstream on a live gate. Throws if `name` already exists or the spec is malformed. */
  addUpstream(name: string, upstream: GateUpstream): Promise<void>;
  /** Disconnect and remove an upstream: prunes its rateLimit/circuitBreaker state and pushes list_changed. No-op if `name` doesn't exist. */
  removeUpstream(name: string): Promise<void>;
  /** Atomic remove+add — swap an upstream's connection (e.g. rotate a URL/command) without disturbing others. */
  updateUpstream(name: string, upstream: GateUpstream): Promise<void>;
  /** The InteractionBroker holding pending approvals ("approve" verdicts). Undefined unless `config.approval` is set. List/resolve here from your UI. */
  approvals?: InteractionBroker;
  /**
   * A modern (2026-07-28) HTTP handler over this gate: the same policy, redaction and inbound-auth
   * settings as `server`, served through `handler.fetch(request, { authInfo })`. Front it with the
   * SDK's `requireBearerAuth` and pass the verified `AuthInfo` along (see the README, "Inbound
   * authentication"). Close it before the gate.
   */
  handler(opts?: Omit<GatewayHandlerOptions, "namespace" | "interactions" | "inboundAuth" | "guardAnswers" | "guardInputRequests" | "filter" | "annotate" | "localTools" | "uploads">): ReturnType<typeof createGatewayHandler>;
  /**
   * Serve one consumer over stdio (or the `transport` given) in the protocol it opens with, 2025 or 2026-07-28. Needed for
   * what only 2026-07-28 has, like file uploads; `server` on a `StdioServerTransport` speaks 2025 only. Closed with the gate.
   */
  serveStdio(opts?: Pick<ServeStdioOptions, "transport" | "onerror">): StdioServerHandle;
  close(): Promise<void>;
}

/** `rateLimit` as code mode's two tools use it. The default concurrency is the one `rateLimit()` has. */
function codeModeRateLimit(cfg: NonNullable<GateConfig["rateLimit"]>): CodeModeHooks["rateLimit"] {
  const keyFn = cfg.keyFn ?? tenantKey;
  const concurrency = cfg.concurrency ?? 8;
  return { search: rateLimit({ concurrency, keyFn }).interceptor, runs: { concurrency, keyFn } };
}

/** Build (and connect) a gate from config. Connect `gate.server` to a transport to serve. */
export async function createGate(config: GateConfig): Promise<Gate> {
  // Opt-in code mode: fail at startup, with the fix, if the optional sandbox dependency is missing.
  const codeModeSetting = resolveCodeMode(config.codeMode);
  if (codeModeSetting) await assertCodeModeAvailable();
  // Opt-in: the gate's own skills ride along as one more upstream (see ./skills.ts), unless the name is taken.
  const builtin =
    config.builtinSkills === true && !Object.hasOwn(config.upstreams ?? {}, BUILTIN_SKILLS_SERVER) ? await builtinSkillsUpstream({ codeMode: codeModeSetting !== undefined }) : undefined;
  const skillsOnly = builtin ? { peer: BUILTIN_SKILLS_SERVER, live: true } : undefined;
  const parts = await buildGateClient(builtin ? { ...config, upstreams: { ...config.upstreams, [BUILTIN_SKILLS_SERVER]: builtin } } : config, resolveUpstream, skillsOnly ? { skillsOnly } : {});
  const { client } = parts;

  // Task ids, code-mode runs and rate limits are all bound to the same tenant partition.
  const partitionFrom = config.partitionFrom ?? ((meta: Record<string, unknown> | undefined) => (typeof meta?.partition === "string" ? meta.partition : undefined));

  // Code mode's two tools ride on the gateway's own-tools hook; every call they make goes back through `client`'s chain.
  const codeMode = codeModeSetting
    ? createCodeMode(codeModeSetting, {
        audit: parts.audit,
        redact: config.redact,
        approvals: parts.approvals,
        policy: config.policy,
        onApprove: parts.onApprove,
        // The configured limit and key, in buckets of their own (see CodeModeHooks.rateLimit).
        rateLimit: config.rateLimit ? codeModeRateLimit(config.rateLimit) : undefined,
        partitionFrom,
      })
    : undefined;

  const files = config.experimental?.files;
  const gatewayOptions = {
    localTools: codeMode?.localTools,
    namespace: config.namespace ?? true,
    interactions: config.interactions,
    inboundAuth: config.inboundAuth,
    // The consumer's answers to forwarded input requests: answerPolicy, then `redact` (#100).
    // Also covers `tasks/update` answers (the tasks extension), which are not gated by `interactions`.
    guardAnswers: createAnswerGuard({
      redact: config.redact,
      policy: config.answerPolicy,
      onApprove: parts.onApprove,
      audit: parts.audit,
      toolHints: (s, t) => {
        const def = client.listTools(s).find((x) => x.name === t);
        return { destructive: def?.annotations?.destructiveHint === true, readOnly: def?.annotations?.readOnlyHint === true };
      },
    }),
    // A 2025-era upstream's elicitation, shown to the consumer: redacted and URL-checked like an in-band round.
    guardInputRequests: createRequestGuard({ redact: config.redact, urlElicitation: config.urlElicitation }),
    extensions: config.extensions,
    // EXPERIMENTAL: upload requests go on to a consumer that can perform them.
    uploads: files?.upload === true ? { ...(files.uploadTimeoutMs !== undefined ? { timeoutMs: files.uploadTimeoutMs } : {}) } : false,
    partitionFrom,
    skillFilter: config.policy ? policySkillFilter(config.policy) : undefined,
    audit: parts.audit,
    // Hide name-denied tools/prompts from discovery (call-time policy still enforces all rules).
    filter: config.policy ? policyListFilter(config.policy, config.approval?.discovery) : undefined,
    // approval.discovery "annotated": flag approve-gated items with _meta.requiresApproval.
    annotate: config.policy ? policyListAnnotator(config.policy, config.approval?.discovery) : undefined,
  };
  const server = createGateway(client, gatewayOptions);
  const stdio = new Set<StdioServerHandle>();
  const servers = new Set([server]);

  const addUpstream = async (name: string, upstream: GateUpstream) => {
    validateGateUpstream(name, upstream);
    await client.addServer(name, resolveUpstream(upstream));
    parts.warnFiles(name, upstream);
    // tools/resources/prompts list_changed already fires: addServer shares the same
    // capability-listener wiring an eager-connected server gets at construction time.
  };
  const removeUpstream = async (name: string) => {
    await client.removeServer(name); // no-op if `name` doesn't exist
    if (skillsOnly && name === skillsOnly.peer) skillsOnly.live = false; // the built-in is gone; a later upstream of that name is the operator's
    parts.dropServer(name);
    // Unlike addServer, removeServer doesn't fire capability-changed itself — push explicitly.
    await Promise.all([...servers].flatMap((s) => [s.sendToolListChanged(), s.sendResourceListChanged(), s.sendPromptListChanged()]).map((p) => p.catch(() => {})));
  };
  const updateUpstream = async (name: string, upstream: GateUpstream) => {
    await removeUpstream(name);
    await addUpstream(name, upstream);
  };

  return {
    server,
    client,
    addUpstream,
    removeUpstream,
    updateUpstream,
    approvals: parts.approvals,
    handler: (opts) => createGatewayHandler(client, { ...opts, ...gatewayOptions }),
    serveStdio: (opts) => {
      const handle = serveStdio(() => {
        const s = createGateway(client, gatewayOptions);
        servers.add(s);
        return s;
      }, opts);
      stdio.add(handle);
      return handle;
    },
    close: async () => {
      for (const handle of stdio) await handle.close().catch(() => {});
      await server.close().catch(() => {});
      await client.close();
    },
  };
}
