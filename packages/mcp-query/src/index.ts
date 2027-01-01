// Public, framework-agnostic surface.
export { MCPClient } from "./core/client.js";
export type {
  MCPClientConfig,
  ReadResourceOpts,
  CallToolOpts,
  QueryToolOpts,
  RequestTimeoutOpts,
  CallContext,
  CallRunInfo,
  CallAuditEntry,
  TaskCallOpts,
  TaskHandle,
} from "./core/client.js";
export {
  isReadOnly,
  isDestructive,
  isIdempotent,
  contentAnnotations,
  structuredContent,
  isToolError,
} from "./core/annotations.js";
export { MCPCache, structuralEqual } from "./core/cache.js";
export type { CacheEntry, CachePatch, CacheWriteOpts, ExternalInvalidateEvent } from "./core/cache.js";
export { MemoryCacheStore } from "./core/cacheStore.js";
export type { CacheStore, StoredEntry } from "./core/cacheStore.js";
export { persistCache } from "./core/persist.js";
export type { SyncStorage, PersistOptions } from "./core/persist.js";
export { silenceDeprecationWarnings } from "./core/deprecations.js";
export { instrumentTransport } from "./core/instrument.js";
export type { TrafficEvent, TrafficDirection } from "./core/instrument.js";
export { instrumentAuthProvider } from "./core/authDebug.js";
export type { AuthStep } from "./core/authDebug.js";
export { ServerConnection, cacheTtl, cacheScope, negotiationFromVersions } from "./core/connection.js";
export type { ConnectionConfig, TransportContext } from "./core/connection.js";
export { ListenManager } from "./core/listen.js";
export type { ListenManagerOptions } from "./core/listen.js";
// v2 SDK passthroughs consumers need for negotiation/MRTR config.
export { withInputRequired } from "@modelcontextprotocol/client";
export type {
  InputRequiredOptions,
  McpSubscription,
  SubscriptionFilter,
  VersionNegotiationOptions,
} from "@modelcontextprotocol/client";
export { TASKS_EXT, TaskSchema, DetailedTaskSchema, isTaskShaped, TERMINAL_STATUSES } from "./core/tasksExt.js";
export type { DetailedTask } from "./core/tasksExt.js";
export { SKILLS_EXT, SKILLS_MIN_SDK, skillsTag, skillsSdkAvailable, skillVerificationReason, skillFileCacheKey } from "./core/skills.js";
export type {
  Skill,
  SkillEntry,
  SkillFile,
  SkillFrontmatter,
  SkillDirectory,
  SkillDirectoryEntry,
  SkillApprovalConfig,
  SkillManifestEntry,
  SkillOpts,
  ListSkillsOpts,
  SkillVerificationReason,
  SkillVerificationData,
  SkillsSdk,
  SkillsSdkLoader,
} from "./core/skills.js";
export { EVENTS_EXT, EVENTS_LIST_CHANGED, EVENTS_ERROR, EventOccurrenceSchema, EventTypeSchema, PollEventsResultSchema } from "./core/eventsExt.js";
export type { EventDelivery, EventType, EventOccurrence, PollEventsResult } from "./core/eventsExt.js";
export { eventsTag } from "./core/events.js";
export type { EventGap, EventRejection, EventSubscription, EventsOpts, EventsSnapshot, EventsStatus, ListEventsOpts, ServerEventType } from "./core/events.js";
export { sdkSupportsEventMethods } from "./core/eventsProbe.js";
export { EVENTS_STREAM_MIN_SDK } from "./core/eventsSdk.js";
export type { EventsSdk, EventsSdkLoader, EventsWebhookConfig, SdkDeliveryStatus, SdkEventsExtension, SdkEventSubscription } from "./core/eventsSdk.js";
export { memorySessionStore, webStorageSessionStore } from "./core/sessionStore.js";
export type { SessionStore, PersistedSession, StorageLike } from "./core/sessionStore.js";
export { Router, AmbiguousCapability, CapabilityNotFound } from "./core/router.js";
export { runInterceptors } from "./core/interceptors.js";
export { isInputRequiredResult, urlHost } from "./core/interaction.js";
export type { ToolInteraction, InputRequiredShape, AuditInteraction } from "./core/interaction.js";
export type { RequestInterceptor, Operation, OperationKind, CatalogName, Next } from "./core/interceptors.js";
export type { RoutingInfo } from "./core/routingHeaders.js";
export { InteractionBroker } from "./core/interactions.js";
export type {
  Interaction,
  InteractionDecision,
  InteractionType,
  InteractionPhase,
  InteractionBrokerOptions,
  PolicyContext,
  PolicyVerdict,
  AuditEntry,
} from "./core/interactions.js";
export { resourceTag, capsTag, serverTag, entityTag } from "./core/tags.js";
export type { Tag } from "./core/tags.js";
export type { CacheKey } from "./core/keys.js";
export { argsHash, serializeKey } from "./core/keys.js";
export { MCPError } from "./core/types.js";
export type {
  ServerState,
  MCPErrorKind,
  HostHandlers,
  ElicitationRequest,
  ProtocolEra,
  LoggingLevel,
  Tool,
  Resource,
  Prompt,
  ClientInfo,
  Task,
  TaskStatus,
} from "./core/types.js";
export {
  chromeBuiltinAISampling,
  ModelUnavailableError,
  SamplingDeclinedError,
} from "./handlers/chromeAI.js";
export type {
  ChromeSamplingOptions,
  LanguageModelLike,
  PromptSession,
  SamplingRequest,
  SamplingResult,
} from "./handlers/chromeAI.js";

// EXPERIMENTAL, MAY CHANGE: file uploads/downloads extension (`io.modelcontextprotocol/files`). Opt-in via
// `new MCPClient({ experimental: { files: true } })`. See docs/files-extension.md.
export { FILES_EXT, FILE_KEYWORD, isUploadRequest, isUploadRequiredResult, findFileParams, acceptsFile, hostMatches, checkTarget, downloadsOf, downloadTtlMs, FileTargetError } from "./core/filesExt.js";
export type { AuditFiles, DownloadTarget, ExperimentalFilesOptions, FileDigest, FileInput, FileInputDescriptor, FileValue, FilesSettings, UploadForm, UploadRequestShape, UploadRequiredShape, UploadTarget } from "./core/filesExt.js";
export { sha256Digest, FileTransferError, buildMultipart } from "./core/filesTransfer.js";
