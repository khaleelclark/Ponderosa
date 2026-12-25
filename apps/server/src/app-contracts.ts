import type { FastifyInstance } from "fastify";
import type WebSocket from "ws";
import type {
  AgentEvent,
  EngineRegistration,
  ReadinessDto,
  RuntimeProcessHandle,
  RuntimeSession,
} from "@ponderosa/core";
import type {
  AgentStore,
  ResolvedAgentWorkingCopy,
  StoredLogEvent,
} from "@ponderosa/agents";
export type { ManagementOperation, ManagementPlan } from "@ponderosa/agents";
import { ASSET_LIMITS } from "./assets.js";

export type RuntimeOwnershipState = "running" | "stalled" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted";

export type LinkPreviewSocketPair = {
  client: WebSocket;
  upstream: WebSocket;
  openedAt: number;
  lastActivityAt: number;
  clientAlive: boolean;
  upstreamAlive: boolean;
  closing?: boolean;
};

export type LinkPreviewRegistration = {
  origin: string;
  expiresAt: number;
  projectId: string;
  agentId: string;
  runId: string;
  conversationId?: string;
  connections: Set<LinkPreviewSocketPair>;
  httpConnections: Set<AbortController>;
  reconnectAttempts: number[];
};

export type { EngineRegistration } from "@ponderosa/core";

export interface CreateServerOptions {
  assistantGmailArrival?: import("@ponderosa/agents").AssistantGmailArrivalSource;
  dataDir: string;
  localMemory?:{chromaUrl:string;collectionPrefix:string;modelDir:string;stateDirectory:string;provision?:boolean};
  /** Display-only original path; mutable components use the admitted physical root. */
  reportedDataDir?: string;
  resourceAdmission?: import("./resource-admission.js").ResourceAdmissionOptions;
  /** Programmatic observation inputs for isolated qualification/embeddings.
   * Never supplied by HTTP or environment configuration. Admission policy,
   * capacity, deadlines and notifications remain server-owned. */
  resourceAdmissionObservation?: {
    sample?: () => Promise<import("./resource-admission.js").ResourceSample>;
    now?: () => number;
    platform?: NodeJS.Platform;
  };
  /** Explicit bootstrap authority for the persistent local browser service. */
  browserServiceSocket?: string;
  /** Process-start installation authority. Omitted embeddings use the installation environment. */
  managedBrowserPolicy?: import("./managed-browser-policy.js").InstallationManagedBrowserPolicy;
  /** Starts only canonical crash cleanup, never listeners or Run leasing. */
  startupMode?: "serve" | "shutdown_recovery";
  /** Qualification instances accept explicit inspection but lease no Runs until resumed. */
  startDrained?: boolean;
  branches?:{maxConcurrentScripts?:number};
  /** Launcher-owned data root. Runtime state remains under dataDir. */
  launcherDataDir?: string;
  /** Exact installed launcher generation used to fence shutdown receipts. */
  launcherGeneration?: string;
  launcherRecords?: import("./launcher-record-authority.js").LauncherRecordAuthority;
  store?: AgentStore;
  engines: EngineRegistration[];
  webDist?: string;
  /** Installed-build identity. Development embeddings may omit it. */
  buildVersion?: string;
  releaseChannel?: string;
  /** Validated production listener boundary. Embedded servers default safely to loopback. */
  networkSecurity?: ReadinessDto["networkSecurity"];
  /** Exact browser-facing origins admitted by Host/Origin validation. */
  operatorOrigins?: string[];
  /** Opt-in for deployments with one operator authority and no external authentication. */
  shareWorkspaceActivity?: boolean;
  /** Global admission limits. Tests and embedded servers may omit them. */
  requestLimits?: {
    maxRequestsPerMinute: number;
    /** Separate bounded capacity for operator-authored drafts and messages. */
    maxCriticalRequestsPerMinute?: number;
    /** Separate bounded capacity for live EventSource connections and probes. */
    maxStreamRequestsPerMinute?: number;
    /** A bounded bucket for health/readiness probes, independent of UI reads. */
    maxMonitorRequestsPerMinute?: number;
    maxInflight: number;
    /** Response deadline; admission remains held until the handler settles. */
    handlerDeadlineMs?: number;
    /** Bounded response deadline for owned package intake/queue/processing (max 20 minutes). */
    packageHandlerDeadlineMs?: number;
  };
  /** Deterministic limits for the opaque localhost-preview transport. */
  linkPreviewScheduling?: {
    registrationTtlMs?: number;
    upstreamHandshakeTimeoutMs?: number;
    heartbeatMs?: number;
    maxConnectionsPerRegistration?: number;
    maxTotalConnections?: number;
    maxPayloadBytes?: number;
    maxBufferedBytes?: number;
    maxPendingFrames?: number;
    maxHttpConnectionsPerRegistration?: number;
    maxIdleMs?: number;
    closeGraceMs?: number;
    maxReconnectsPerWindow?: number;
    reconnectWindowMs?: number;
  };
  /** Explicit roots exposed by the host folder picker. */
  allowedBrowseRoots?: string[];
  /** Additional operator-configured roots from which active runs may import files. */
  allowedImportRoots?: string[];
  /** Immutable source revision for deploy/runtime parity checks. */
  buildRevision?: string;
  /** Host-local origin injected into runtime tools; agents run on this server host. */
  agentBaseUrl?: string;
  logger?: boolean;
  /** Communication V3 scheduler tuning. V3 is unconditional. */
  communicationV3?: {
    maxConcurrentRuns?: number;
    pollMs?: number;
    /** Scheduler ownership lease. Defaults to the provider execution lease so
     * ordinary long turns cannot be mistaken for abandoned work. */
    leaseMs?: number;
    /** Terminalize a repeatedly rejected Activation after this many dispatch attempts. */
    maxDeliveryFailures?: number;
    /** Provider steer acknowledgement grace before exact-Run interruption. */
  };
}

export interface ActiveRun {
  /** Final-only browser authority stays scoped to this grant for the lifetime of the Run. */
  runtimeFormBrowserGrant?: { sessionId: string; controlEpoch: number; grant: import("./routes/browsers.js").ProjectBrowserGrant };
  finalSubmissionGrant?: import("./routes/browsers.js").ProjectBrowserGrant;
  /** Exact built-in Codex Run currently owning a native goal campaign. */
  nativeGoalActive?: boolean;
  nativeGoalPauseOperation?: Promise<void>;
  voiceReply?: import("./voice-reply-stream.js").VoiceReplyStream;
  /** Opaque, short-lived correlation token for this host-originated text commit. */
  textReplyPublication?: {token:string;streamId:string;sourceId:string};
  nativeTextReplyCurrent?: () => boolean;
  voiceReplyStreamSupported?: boolean;
  voiceReplyTiming?: { submittedAt?: string; firstModelTextAt?: string };
  /** Synchronous host-only guard, also checked at canonical publication. */
  validateVoiceReplyContext?: () => Promise<boolean>;
  validateVoiceReplyCommit?: () => boolean;
  runId: string;
  /** Provider chosen for this Run, unaffected by later Agent settings changes. */
  runtimeEngineId?: string;
  /** Agent's Chat at admission; routing can use a different Chat. */
  homeConversationId?: string;
  startedAt: string;
  executionId: string;
  leaseExpiresAt: string;
  controller: AbortController;
  messageCapability: string;
  workingCopy: ResolvedAgentWorkingCopy;
  leaseTimer?: NodeJS.Timeout;
  livenessTimer?: NodeJS.Timeout;
  generation: number;
  ownershipState: RuntimeOwnershipState;
  lastEventReceivedAt?: string;
  pendingRuntimeApprovals?: Set<string>;
  lastEventPersistedAt?: string;
  lastMeaningfulActivityAt?: string;
  runtimeSession?: RuntimeSession;
  /** Stable identity of the persistent provider process serving this turn.
   * Root-exit callbacks bind to this identity rather than the Run that first
   * opened a reusable session. */
  persistentRuntimeIdentity?: object;
  /** Bounded observations, not runtime authority or a substitute for terminal evidence. */
  observedProviderSessionGeneration?: string;
  observedProviderTerminalStatus?: "completed" | "failed" | "cancelled" | "interrupted" | "unknown";
  observedProviderFailure?: Extract<AgentEvent, {type:"error"}>;
  observedRootExit?: import("@ponderosa/core").ProviderRootExitDetail;
  v3SchedulerRunId?: string;
  v3FencingToken?: number;
  conversationId?: string;
  /** Settles only after the provider event loop has stopped. Deletion keeps
   * this handle until a non-session runtime acknowledges cancellation. */
  completion?: Promise<void>;
}

export interface PersistentRuntime {
  /** Host-owned identity that survives reuse across provider turns. */
  identity: object;
  session: RuntimeSession;
  /** This live session is the unmodified built-in Codex transport. */
  nativeCodexModelChange?: boolean;
  /** Built-in Codex goal implementation and stop methods are unchanged. */
  nativeCodexGoal?: boolean;
  /** This live session is the unmodified built-in Claude stream transport. */
  nativeClaudeVerifiedInput?: boolean;
  iterator: AsyncIterator<AgentEvent>;
  /** Stable secrets injected once into the persistent engine process. */
  messageCapability: string;
  /** Set only while the runtime is eligible for warm-pool eviction. */
  idleSince?: number;
  idleTimer?: NodeJS.Timeout;
}

export interface PersistentRuntimeTeardown {
  runtime: PersistentRuntime;
  reason: string;
  projectId?: string;
  operation?: Promise<void>;
  lastError?: string;
}

export interface OpeningPersistentRuntime {
  identity: object;
  projectId: string;
  /** Registered before Adapter.openSession() begins, so deletion and shutdown
   * cannot miss a provider process whose handle has not returned yet. */
  operation: Promise<PersistentRuntime>;
  /** Registered synchronously at provider spawn, before adapter readiness. */
  handle?: RuntimeProcessHandle;
  settled?: boolean;
  terminationConfirmed?: boolean;
  terminationOperation?: Promise<void>;
  lastError?: string;
}

export interface OneShotRuntimeTeardown {
  agentId: string;
  projectId: string;
  runId: string;
  handle: RuntimeProcessHandle;
  operation?: Promise<void>;
  terminationConfirmed?: boolean;
  lastError?: string;
}

export interface CapabilityDiscoveryProcess {
  handle: RuntimeProcessHandle;
  operation?: Promise<void>;
  terminationConfirmed?: boolean;
}

export interface CapabilityDiscoveryAuthority {
  projectId: string;
  /** Present when this authority is bound to one Agent working folder. */
  agentId?: string;
  engineId: string;
  key: string;
  controller: AbortController;
  processes: Set<CapabilityDiscoveryProcess>;
  operation?: Promise<unknown>;
  settled: boolean;
}

export interface ModelCatalogDiscoveryAuthority {
  projectId: string;
  engineId: string;
  key: string;
  controller: AbortController;
  processes: Set<CapabilityDiscoveryProcess>;
  operation?: Promise<unknown>;
  settled: boolean;
}

/** One Agent-indexed registry owns every provider process handle. Scheduler Run
 * ownership remains separately fenced in SQLite; this registry is the local
 * admission barrier that prevents overlapping host authority. */
export interface AgentRuntimeAuthority {
  opening?: OpeningPersistentRuntime;
  reusable?: PersistentRuntime;
  closing?: PersistentRuntimeTeardown;
  oneShots: Map<string, OneShotRuntimeTeardown>;
  retryTimer?: NodeJS.Timeout;
  retryAttempt: number;
  retryInProgress?: boolean;
}

/** A deferred user or agent turn.  Queues are per-agent and FIFO. */
export interface PendingTurn {
  text: string;
  communicationEventId?: string;
  model?: string;
  effort?: string;
  speed?: string;
  agentMentionDepth: number;
  agentMentionTrail: string[];
  sourceChannel?: "main";
  sourceConversationId?: string;
  sourceAuthorAgentId?: string;
  attachmentIds?: string[];
}

export interface AgentMessageCapability {
  /** Host route admission waits until the current native input is verified. */
  inputVerificationPending?: boolean;
  /** Exact admitted runtime settings for the foreground Task handoff. */
  assistantForegroundRuntime?: {engine:string; model?:string; effort?:string; speed?:string};
  agentId: string;
  conversationId?: string;
  runId: string;
  v3SchedulerRunId: string;
  v3FencingToken: number;
  mentionDepth: number;
  mentionTrail: string[];
  /** Completed Broadcasts answering a plain shared Master request render as ordinary chat prose. */
  plainSharedReply?: boolean;
  /** Canonical reply route inferred from the Activation that owns this Run. */
  defaultReply?: {
    intent: "broadcast" | "direct_to_user" | "collaboration";
    recipientAgentIds?: string[];
  };
  /** Material reply fingerprints are fenced independently for each exact
   * request group and route, including acknowledged steered requests. */
  requiredReplyFingerprints?: Record<string, string>;
  /** Canonical visible reply committed by this Run, used to suppress rollover duplicates. */
  inferredReplyCommunicationEventId?: string;
  /** Project artifacts explicitly submitted to this Run's provider context. */
  reachableArtifactIds: string[];
  /** Exact host-authorized tool routes for this Run. */
  availableToolNames: string[];
  /** Canonical authored messages represented in this Run's exact submitted
   * manifest or its exact bounded fresh-reseed manifest. Retrieval must never
   * silently repeat this current-context tail, including on resumed sessions. */
  historyRetrievalExcludedCommunicationEventIds: string[];
  /** Exact private archive instance granted to this Run, including while its
   * rebuildable imported-history index is preparing. */
  importedHistoryArchiveVersion?: string;
  /** Present only for a provider continuity chain with a durable compaction
   * boundary and at least one authorized omitted message. */
  historyRetrievalBoundary?: {
    canonicalOrdinal: number;
    communicationEventId?: string;
  };
}

export type Subscriber = (stored: StoredLogEvent) => void;

/** Scheduler packets are trusted, bounded separately from user-authored text. */
export const MAX_INTERNAL_DISPATCH_UTF8_BYTES = 256 * 1024;
export const MAX_SSE_SUBSCRIBERS_PER_STREAM = 20;
export const MAX_ATTACHMENTS_PER_MESSAGE = ASSET_LIMITS.maxAssetsPerMessage;
export const MIN_CONFIGURABLE_AGENT_RUN_CONCURRENCY = 1;
export const MAX_CONFIGURABLE_AGENT_RUN_CONCURRENCY = 64;

export function agentMessageEndpoint(
  _request: { protocol: string; headers: Record<string, unknown> },
  configuredBaseUrl?: string,
): string {
  if (configuredBaseUrl) return `${configuredBaseUrl.replace(/\/$/, "")}/api/agent-messages`;
  // Capabilities are injected into host-local runtimes. Never let an external
  // Host/X-Forwarded-* header choose where those bearer tokens are sent.
  return "http://127.0.0.1:8787/api/agent-messages";
}

export interface PonderosaServer extends FastifyInstance {
  /** Stop accepting work and synchronously detach long-lived HTTP streams so
   * Fastify's close lifecycle can reach its durable teardown hooks. */
  prepareForShutdown(): void;
  /** Retry every retained strict cleanup barrier after Fastify has stopped
   * accepting requests. Successful retries are safe and idempotent. */
  retryShutdownCleanup(): Promise<void>;
  /** Promote the exact launcher receipt after a post-close signal retry proves
   * the same generation's strict cleanup completed. */
  completeLauncherShutdownRecovery?: () => void;
}
