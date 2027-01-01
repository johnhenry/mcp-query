// Server-side / backend building blocks for mcp-query. Optional, tree-shakeable —
// import from `mcp-query/server`.

export { authorize, denyDestructiveUnless, AuthorizationError } from "./authorize.js";
export type { AuthzVerdict, AuthzRequest, AnswerInfo, AuthorizeOptions } from "./authorize.js";
export { listFilter } from "./listFilter.js";
export type { ListFilterOptions, ListItemKind } from "./listFilter.js";
export { createGateway, createGatewayHandler, GatewayUpstreamCapabilityError, interactionModeFor } from "./gateway.js";
export { UI_EXT, KNOWN_EXTENSIONS, SERVER_META_KEY, TaskIds, TaskNotFoundError, toGatewaySkill, extensionAllowed, advertisedExtensions } from "./gatewayExtensions.js";
export type { GatewayExtensions, TaskRef } from "./gatewayExtensions.js";
export type { GatewayOptions, GatewayLocalTools, GatewayLocalToolContext, GatewayHandlerOptions, InteractionMode, GatewayInteractions, AnswerGuard, AnswerGuardRequest, AnswerGuardResult, InputRequestGuard, InputRequestGuardRequest } from "./gateway.js";
export type { UploadRelayOptions } from "./uploadRelay.js";
export { InteractionRelay, isInteractionRelay, invalidRequestState } from "./interactionRelay.js";
export type { InteractionRelayOptions, RelayIdentity, RelayExpect, RelayAsk, RelayStep, RelayBegin } from "./interactionRelay.js";
export { applyInboundAuth, INBOUND_AUTH_META_KEYS } from "./inboundAuth.js";
export type { InboundAuthInfo, InboundAuthOptions } from "./inboundAuth.js";
export { circuitBreaker, CircuitOpenError } from "./circuitBreaker.js";
export type { CircuitOptions, CircuitBreaker } from "./circuitBreaker.js";
export { rateLimit } from "./rateLimit.js";
export type { RateLimitOptions, RateLimit } from "./rateLimit.js";
export { x402Interceptor, X402ChallengeError } from "./x402Interceptor.js";
export type { X402InterceptorOptions, X402GateVerdict } from "./x402Interceptor.js";
export { parseX402Challenge } from "./x402.js";
export type { X402Challenge, X402PaymentRequirement } from "./x402.js";
export { createEventWebhookHandler, verifyEventWebhook, generateWebhookSecret, WebhookVerificationError } from "./eventsWebhook.js";
export type { VerifyEventWebhookOptions, VerifiedWebhook, WebhookFailure } from "./eventsWebhook.js";
