import type {ReplyStreamCorrelation} from "../voice-reply.js";
import type { EngineId } from "../adapter.js";
import type {
  CommunicationActor,
  CommunicationDocumentReference,
  CommunicationIntent,
  VerifiedCitationRecord,
} from "../communication.js";
import type {
  CoordinationRequestState,
  CoordinationStoredRequestUpdateKind,
} from "../coordination-v3.js";
import type { AgentDto } from "./agents.js";
import type { ArtifactKind, AssetDto, CommunicationAttachmentDto } from "./artifacts.js";
import type { HistoryWindowDto, ProviderBlockedWorkDto, QueuedAdmissionBlockerDto } from "./common.js";
import type { ProjectDto } from "./projects.js";
import type { DecisionDto } from "./workspace.js";
import type { OutcomeCause } from "../outcome-cause.js";

// ─── Conversations ────────────────────────────────────────────────────────────

/** A canonical Chat removal can finish before its physical cleanup. */
export interface ConversationDeletionResponseDto {
  deleted: boolean;
  deletionReceiptId: string;
  cleanupPending: boolean;
  deletionPending?: boolean;
  retryable?: boolean;
  replayed?: boolean;
}

export const maxChatSelection = 10_000;

export interface ChatSelectionItemDto {
  id: string;
  title: string;
  projectLabel: string;
}

export interface ChatDeletionReviewItemDto {
  id: string;
  agents: Pick<AgentDto, "id" | "title" | "handle">[];
  refusal?: string;
}

export interface ChatDeletionBatchRequest {
  items: { id: string; expectedAgentIds: string[] }[];
}

export interface ChatDeletionBatchDto {
  id: string;
  items: {
    id: string;
    title: string;
    state: "refused" | "pending" | "cleanup_pending" | "removed";
    refusal?: string;
  }[];
}

export type ConversationDeletionReadbackDto =
  | ConversationDeletionResponseDto
  | { state: "available" };

/** A model-agnostic project conversation that can include many agents. */
export interface ConversationDto {
  id: string;
  projectId: string;
  /** Present only for a Chat owned by this Branch installation. */
  branchId?: string;
  /** Temporary workflow context; absent for persistent Branch Chats. */
  executionId?: string;
  title: string;
  /** Chat-owned execution context. Legacy projectId only locates stored history. */
  workingDirectory?: string;
  instructions?: string;
  defaultEngine?: EngineId;
  defaultModel?: string;
  defaultEffort?: string;
  defaultSpeed?: string;
  createdAt: string;
  updatedAt: string;
  /** Present only on a deletion-surviving audit identity with no live authority. */
  deletedAt?: string;
  archivedAt?: string;
  archivePending?: true;
  archivedWorkBlockingAgents?: string[];
}

/** POST /api/projects/:id/conversations body. */
export interface CreateConversationRequest {
  title?: string;
  defaultEngine?: EngineId;
  defaultModel?: string;
  defaultEffort?: string;
  defaultSpeed?: string;
}

/** PATCH /api/conversations/:id body. */
export interface UpdateConversationRequest {
  title?: string;
  instructions?: string;
  defaultEngine?: EngineId | null;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  defaultSpeed?: string | null;
}

/** Compact execution-scoped file provenance shown beside an agent response. */
export interface ResponseFileActivityDto {
  /** Exact provider path retained for file authority/navigation; never present directly in ordinary UI. */
  path: string;
  kind: "create" | "edit" | "delete";
  status: "in_progress" | "completed";
  /** Sequence of the latest canonical file_change event for this path and Run. */
  sourceSeq: number;
  /** Run that owns this recorded file change, not the current working tree. */
  executionId?: string;
  /** Canonical persisted Artifact projection for the source event, when available. */
  artifactId?: string;
  /** Distinguishes a downloadable generated result from an execution diff. */
  artifactKind?: ArtifactKind;
  /** True only when the persisted artifact contains a focused textual diff. */
  previewable: boolean;
  /** Unified-diff line totals when the engine supplied a textual diff. */
  additions?: number;
  deletions?: number;
}

export interface AgentMentionBindingDto {
  /** Project that owns the recipient; prevents cross-Project identity ambiguity. */
  projectId: string;
  /** Immutable display handle captured when the message was authored. */
  handle: string;
  /** Immutable recipient identity used for routing and navigation. */
  agentId: string;
  /** Current server-authoritative handle, or the last authored handle after deletion. */
  currentHandle: string;
  /** Current authoritative display title, or the last durable label after deletion. */
  currentTitle: string;
  /** Explicitly false for a historical Collaboration identity with no live Agent. */
  available?: boolean;
}

export interface CollaborationRecipientDto {
  id: string;
  /** Immutable send-time identity preferred over a current name. */
  title: string;
  handle?: string;
  available: boolean;
  currentTitle?: string;
  currentHandle?: string;
}

/** A message in the project-level conversation (a team group chat). */
export interface ConversationMessageDto {
  /** Exact host-authored stream binding; not provisional Communication. */
  replyStream?: ReplyStreamCorrelation;
  /** Existing committed human-creation key; correlation only, never dispatch authority. */
  creationIdempotencyKey?: string;
  /** Exact bounded authored communication text before display-only scope tags. */
  authoredText?: string;
  id: string;
  /** Canonical cross-surface event identity, absent only on pre-migration history. */
  communicationEventId?: string;
  /** Immutable communication scope used only for presentation. */
  communicationIntent?: CommunicationIntent;
  /** Sender from the canonical Communication, independent of the display role. */
  communicationSender?: CommunicationActor;
  /** Stable Direct-message participants resolved to their current display names. */
  directMessageAgents?: Array<Pick<AgentDto, "id" | "title" | "handle">>;
  /** Stable collaboration recipients resolved from the canonical audience. */
  collaborationRecipients?: CollaborationRecipientDto[];
  conversationId: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: string;
  /** Immutable server traversal key used to merge tied-timestamp history pages. */
  canonicalOrderKey?: string;
  /**
   * The agent (agent) that authored this message, when it came from an agent
   * reporting back into the group chat (finished/stuck). Absent for the manager's
   * own messages.
   */
  authorAgentId?: string;
  /** Stable recipients bound to the #handles captured in the authored text. */
  agentMentions?: AgentMentionBindingDto[];
  attachments?: CommunicationAttachmentDto[];
  /** Canonical managed-artifact identities behind agent-authored attachments. */
  artifactIds?: string[];
  document?: CommunicationDocumentReference;
  citations?: VerifiedCitationDto[];
  executionId?: string;
  fileActivity?: ResponseFileActivityDto[];
  /** Latest append-only edit projected under this message's stable identity. */
  editedAt?: string;
  editRevision?: number;
  /** Durable per-recipient delivery evidence for operator-authored messages. */
  deliveryReceipts?: MessageDeliveryReceiptDto[];
  /** Requests created by this Communication, including terminal state. */
  coordinationRequests?: CoordinationRequestSummaryDto[];
}

export type MessageDeliveryReceiptState =
  | "queued"
  | "preparing"
  | "retrying"
  | "steering"
  | "started"
  | "delivered"
  | "run_unconfirmed"
  | "processed"
  | "unconfirmed"
  | "waiting_for_run"
  | "recovery_queued"
  | "recovering"
  | "recovered"
  | "undelivered"
  | "retry_exhausted"
  | "failed"
  | "cancelled";

/** Committed queue and provider evidence, independent of reply completion. */
export interface DeliveryEligibilityDto {
  state: "ready" | "timed" | "held" | "attached" | "acknowledged" | "finished";
  since: string;
  nextAt?: string;
  reason?: "settings_transition" | "scope_paused" | "current_run" | "recovery_required" |
    "scheduler_hold" | "deployment_drain" | "scheduler_capacity" | "asset_maintenance" | QueuedAdmissionBlockerDto["kind"];
}

/** Operational receipt; the authored Communication remains immutable. */
export interface MessageDeliveryReceiptDto {
  activationId: string;
  targetAgentId: string;
  /** Exact provider execution reached by this activation, once a Run starts. */
  executionId?: string;
  /** Exact provider execution reached by a recovery activation, when distinct. */
  recoveryExecutionId?: string;
  state: MessageDeliveryReceiptState;
  eligibility?: DeliveryEligibilityDto;
  /** Exact queued work held by a failed or uncertain settings handoff. */
  settingsTransitionHold?: "retry_available" | "review_required";
  /** This saved input is blocked by this Agent's exact uncertain retained session. */
  contextRecoveryRequired?: { sourceRunId: string; recoveryId?: string };
  /** Exact task whose Decision accounting cannot currently be verified. */
  taskDecisionRepairHold?: true;
  /** Exact unfinished task held by an unverified context rollover. */
  contextRolloverHold?: "retry_available" | "review_required";
  /** Stable exact continuation attempt for idempotent operator retry. */
  contextRolloverAttemptId?: string;
  /** This exact activation is still waiting for its explicitly queued next Run. */
  queuedForNextRun?: true;
  /** Every recipient of this operator message was explicitly removed from the
   * next-Run queue before any provider submission. Canonical records remain. */
  queueDeletionConfirmed?: true;
  /** This recipient’s queued delivery was deleted before provider submission. */
  queueDeliveryCancelled?: true;
  updatedAt: string;
  /** Number of durable attempts for this message/recipient pair. */
  attemptCount: number;
  /** Provider acknowledged the message even if the Run outcome is uncertain. */
  providerAcknowledged?: true;
  /** Observed scheduler evidence; cancelling a delivery alone does not prove a Run stopped. */
  runStopState?: "stopping" | "stopped" | "unconfirmed";
  /** The operator closed an exhausted reply recovery, independently of prior Run work. */
  replyRecoveryCancelled?: true;
  /** Only the latest terminal attempt may be retried. */
  canRetry?: true;
  /** The previous attempt may already have completed; a retry can duplicate work. */
  retryMayDuplicate?: true;
  injectionId?: string;
  /** Provider submission kind, not inferred from receipt wording. */
  injectionKind?: "turn" | "steer";
  /** Observed admission barrier, not provider acknowledgement or comprehension. */
  steeringWaitReason?: "context_refresh" | "prior_steering" | "revision_pending" |
    "provider_not_ready" | "provider_unsupported" | "preparation_retry" | "run_starting" | "scheduler_pending";
  /** Current shared health/admission projection for an unstarted delivery;
   * never evidence that this message reached an earlier Run. */
  queueWaitReason?: QueuedAdmissionBlockerDto["kind"] | "current_run" | "provider_retry" | "deployment_drain" | "scheduler_capacity" | "asset_maintenance";
  /** Temporary, bounded public commentary for this exact acknowledged delivery.
   * Not authored Communication, completion, or proof of semantic understanding. */
  liveProgress?: { text: string; createdAt: string; seq: number; truncated?: true; recipientHandle: string;
    /** Observed open execution span only; never inferred from commentary. */
    activity?: "command" | "browser" | "tool" | "working" };
  recoveryAt?: string;
  canLetCurrentRunFinish?: boolean;
  recoveryActivationId?: string;
  /** Current failure/recovery of this exact work's Run lineage, never the Agent's current selection. */
  providerFailure?: {
    category: "quota_exhausted" | "rate_limit" | "throttled" | "capacity" | "unavailable";
    /** Exact canonical Activity error, already safe for the existing focused history route. */
    activityId?: string;
    providerId?: string;
    model?: string;
    resetAt?: string;
    quotaLimit?: import("../provider-failure-summary.js").ProviderQuotaLimit;
    recovery: "scheduled" | "retrying" | "action_required" | "stopped";
    nextRetryAt?: string;
    runId: string;
  };
  /** Exact runtime selection attached to this delivery. */
  runtime?: {
    engine?: string;
    model?: string;
    effort?: string;
    speed?: string;
  };
}

/** Narrow receipt refresh for active operations that may be outside message pagination. */
export interface ActiveMessageDeliveryReceiptsRequest {
  communicationEventIds: string[];
  activationIds: string[];
}

export interface ActiveMessageDeliveryReceiptsDto {
  items: Array<{
    communicationEventId: string;
    deliveryReceipts: MessageDeliveryReceiptDto[];
  }>;
}

export interface CancelMessageDeliveryRequest {
  idempotencyKey: string;
}

export interface CancelMessageDeliveryResponse {
  cancelled: boolean;
  replayed: boolean;
  state: "cancelled" | "not_cancellable";
  targetAgentId?: string;
}

export interface LetCurrentRunFinishRequest {
  idempotencyKey: string;
}

export interface LetCurrentRunFinishResponse {
  accepted: boolean;
  replayed: boolean;
  state: "waiting_for_run" | "recovery_queued" | "not_recoverable";
}

export interface RetryMessageDeliveryRequest {
  idempotencyKey: string;
  expectedRolloverAttemptId?: string;
}

export type RetryMessageDeliveryRejectionReason =
  | "not_found"
  | "stale_attempt"
  | "not_terminal"
  | "not_operator_message"
  | "recipient_unavailable";

export interface RetryMessageDeliveryResponse {
  accepted: boolean;
  replayed: boolean;
  state: "queued" | "not_retryable";
  activationId?: string;
  targetAgentId?: string;
  retryMayDuplicate?: true;
  rejectionReason?: RetryMessageDeliveryRejectionReason;
}

/** Engine-agnostic citation metadata emitted only after edge normalization/verification. */
export type VerifiedCitationDto = VerifiedCitationRecord;

/** Authenticated, short-lived browser registration for one loopback app origin. */
export interface CreateLinkPreviewRequest {
  url: string;
  projectId: string;
  agentId: string;
  runId: string;
  conversationId?: string;
}

export interface LinkPreviewDto {
  id: string;
  /** Same-origin Ponderosa URL; never exposes proxy credentials to the target app. */
  openUrl: string;
  targetOrigin: string;
  expiresAt: string;
}

/** The two communication projections available for one project conversation. */
export type ConversationChannel = "main" | "collaboration";

/** The private, opt-in agent-collaboration projection. */
export interface CollaborationViewDto {
  messages: ConversationMessageDto[];
  agents: AgentDto[];
  operations?: TeamOperationalEventDto[];
  history?: HistoryWindowDto;
  /** Team operational activity is paged independently from human messages. */
  operationHistory?: HistoryWindowDto;
}

/** Lightweight Request lifecycle attached to the Communication that created it. */
export interface CoordinationRequestSummaryDto {
  recordId: string;
  state: CoordinationRequestState;
  requesterAgentId?: string;
  recipientAgentId: string;
  conversationId?: string;
  communicationEventId?: string;
  preview?: string;
  hasUpdates: boolean;
  latestUpdateKind?: CoordinationStoredRequestUpdateKind;
  latestUpdateAt?: string;
  hasResult: boolean;
  updatedAt: string;
}

export interface TeamOperationalEventDto {
  id: string;
  kind: "run" | "activation" | "request" | "join" | "decision" | "organization";
  /** Canonical Request/Join root used only to coalesce linked lifecycle rows. */
  operationGroupId?: string;
  state: string;
  /** Server-classified exception state. Presentation text never determines this. */
  attentionRequired: boolean;
  text: string;
  agentIds: string[];
  createdAt: string;
  updatedAt: string;
  /** Lightweight Request metadata. Full lifecycle payloads remain lazy. */
  request?: CoordinationRequestSummaryDto;
}

/** One canonical record shown in the read-only Agent work inspector. */
export interface AgentWorkItemDto {
  /** Namespaced stable identifier, for example `request:<uuid>`. */
  id: string;
  recordId: string;
  /** Alternate canonical references that may open this item (for example a scheduler Run ID). */
  referenceIds: string[];
  kind: "request" | "join" | "activation" | "run" | "decision";
  state: string;
  title: string;
  summary: string;
  agentIds: string[];
  /** Request roles remain explicit even when requester and recipient match. */
  requesterAgentId?: string;
  recipientAgentId?: string;
  /** Other canonical records structurally connected to this record. */
  relatedItemIds: string[];
  /** Exact canonical member Requests for a Join. Continuations remain separate relationships. */
  joinMemberRequestIds?: string[];
  /** Loaded on demand so the summary projection stays lightweight. */
  details?: Array<{ label: string; value: string }>;
  /** Present on the stable wake-up retained after a provider quota/capacity failure. */
  providerRecovery?: ProviderBlockedWorkDto;
  createdAt: string;
  updatedAt: string;
}

/** A connected component of canonical coordination records. */
export interface AgentWorkTraceDto {
  id: string;
  state: "active" | "attention" | "finished";
  title: string;
  summary: string;
  agentIds: string[];
  itemIds: string[];
  coordinationRecovery?: {
    state: "provider_blocked" | "synthesis_pending";
    classification: "capacity" | "rate_limit";
    retryEligible: boolean;
    nextRetryAt: string;
    activationIds: string[];
    requestIds: string[];
    joinIds: string[];
    completedChildResults: number;
  };
  createdAt: string;
  updatedAt: string;
}

/** Local API origin, not an authenticated human identity. */
export type ConversationTitleChangeDto = {
  previousTitle: string;
  title: string;
  requestId?: string;
} & (
  | { origin: "operator_request"; actor: { kind: "operator_api" } }
  | { origin: "automatic_title"; actor: { kind: "system" } }
);

/** Passive source evidence only: IDs and actors never authorize destination work. */
export interface PortableChatTitleChangeDto {
  sourceInstanceId: string;
  eventId: number;
  projectId: string;
  conversationId: string;
  createdAt: string;
  change: ConversationTitleChangeDto;
}

export function portableChatTitleHistoryError(value: unknown): string | undefined {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const fields = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(key => keys.includes(key));
  const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256;
  if (!Array.isArray(value)) return "Chat title history must be an array";
  const seen = new Set<string>();
  for (const row of value) {
    if (!object(row) || !fields(row,["sourceInstanceId","eventId","projectId","conversationId","createdAt","change"])
      || !id(row.sourceInstanceId) || !id(row.projectId) || !id(row.conversationId) || !Number.isSafeInteger(row.eventId) || Number(row.eventId) < 1
      || typeof row.createdAt !== "string" || !Number.isFinite(Date.parse(row.createdAt)) || !object(row.change)) return "Invalid passive Chat title history record";
    const c=row.change;
    if (!fields(c,["previousTitle","title","actor","origin","requestId"]) || typeof c.previousTitle !== "string" || typeof c.title !== "string"
      || !object(c.actor) || !fields(c.actor,["kind"]) || !(c.origin === "operator_request" && c.actor.kind === "operator_api" || c.origin === "automatic_title" && c.actor.kind === "system")
      || c.requestId !== undefined && !id(c.requestId)) return "Invalid passive Chat title change";
    const key=JSON.stringify([row.sourceInstanceId,row.projectId,row.conversationId,row.eventId]);
    if(seen.has(key)) return "Duplicate passive Chat title history identity";seen.add(key);
  }
}

export interface ConversationMutationDto {
  id: number;
  projectId: string;
  conversationId: string;
  createdAt: string;
  /** Absent on old generic settings events: do not invent a Rename or actor. */
  titleChange?: ConversationTitleChangeDto;
}

/** GET /api/projects/:id/agent-work response. This is a projection only. */
export interface AgentWorkInspectorDto {
  projectId: string;
  conversationId?: string;
  agentId?: string;
  generatedAt: string;
  /** True when the bounded relationship expansion omitted older connected records. */
  truncated?: boolean;
  agents: Array<{ id: string; title: string }>;
  chatChanges?: { items: ConversationMutationDto[]; truncated?: boolean };
  traces: AgentWorkTraceDto[];
  items: AgentWorkItemDto[];
}

/** Technical fields for one canonical Agent work record. */
export interface AgentWorkItemDetailsDto {
  projectId: string;
  itemId: string;
  recordId: string;
  details: Array<{ label: string; value: string }>;
  /** Operator-only, bounded projection of canonical message/Run associations. */
  messageTrace?: {
    inputs: Array<{ activationId: string; communicationEventId: string; sender: string; text: string; textTruncated?: true; recipient: string; createdAt?: string }>;
    runIds: string[];
    replies: Array<{ communicationEventId: string; messageId: string; runId: string; sender: string; text: string; textTruncated?: true; createdAt: string }>;
    truncated?: true;
  };
  /** Present only for Request records; loaded lazily from canonical updates. */
  requestLifecycle?: CoordinationRequestLifecycleDto;
}

export interface CoordinationRequestArtifactDto {
  id: string;
  title: string;
  mediaType: string;
  byteLength: number;
  /** Present only while the authorized managed artifact remains available. */
  previewUrl?: string;
  downloadUrl?: string;
}

export interface CoordinationRequestUpdateDto {
  /** Operator-only receipt for the scoped Request input in the reporting Run. */
  requestInputAcknowledgedAt?: string;
  /** Operator-only context from the lead and worker prompts, with no asserted Request binding. */
  steeringEvidence?: {
    instructionId: string;
    forwardingId: string;
    instruction: string;
    forwarding: string;
    leadAcknowledgedAt: string;
    workerAcknowledgedAt: string;
  };
  /** Exact host-authored stream binding; not provisional Communication. */
  replyStream?: ReplyStreamCorrelation;
  id: string;
  kind: CoordinationStoredRequestUpdateKind;
  historicalOrigin?: {restorationId:string;sourceRequestId:string;sourceUpdateId:string;sourceKind:string;sourceVersion:number};
  actorKind: "agent" | "user" | "system" | "supervisor";
  actorId?: string;
  inReplyToUpdateId?: string;
  text?: string;
  /** Bounded, canonical explanation for an uncertain terminal result. */
  outcomeCause?: OutcomeCause;
  /** The canonical payload is larger than the bounded operator projection. */
  textTruncated?: true;
  refs: string[];
  artifacts: CoordinationRequestArtifactDto[];
  resultingState: CoordinationRequestState;
  resultingVersion: number;
  createdAt: string;
}

/** Canonical, read-only lifecycle of one scoped coordination Request. */
export interface CoordinationRequestLifecycleDto {
  request: {
    /** Current canonical eligibility; the retry route remains authoritative. */
    retryAvailable?: boolean;
    /** The original peer Request is held before its settings handoff. */
    settingsTransitionHold?: "retry_available" | "review_required";
    id: string;
    requesterAgentId?: string;
    recipientAgentId: string;
    state: CoordinationRequestState;
    version: number;
    text?: string;
    /** The canonical payload is larger than the bounded operator projection. */
    textTruncated?: true;
    refs: string[];
    communicationEventId?: string;
    createdAt: string;
    updatedAt: string;
  };
  updates: CoordinationRequestUpdateDto[];
  /** Older updates remain canonical but were omitted from this bounded read. */
  updatesTruncated?: true;
}

/** GET /api/conversations/:id response. */
export interface ConversationDecisionEventDto {
  kind: "decision" | "decision_response";
  id: string;
  createdAt: string;
  /** Canonical Decision state that owns this timeline event. */
  decision: DecisionDto;
  /** Current identity resolved by decision.agentId; null means unavailable. Read-only presentation. */
  recipientAgent?: Pick<AgentDto, "id" | "title" | "handle"> | null;
}

export interface ConversationDetailDto {
  /** Unresolved provider failures outside the paginated message window. */
  providerFailureMessages?: ConversationMessageDto[];
  providerFailuresHasMore?: true;
  conversation: ConversationDto;
  messages: ConversationMessageDto[];
  /** Bounded initial member page. Use the scoped members endpoint for more. */
  agents: AgentDto[];
  members?: {
    total: number;
    limit: number;
    hasMore: boolean;
    cursor?: string;
  };
  /** Canonical Decision events for this Chat; they are not Communications. */
  decisionEvents?: ConversationDecisionEventDto[];
  history?: HistoryWindowDto;
}

/** POST /api/conversations/:id/messages body. */
export interface CreateConversationMessageRequest {
  text: string;
  attachments?: AssetDto[];
  /** Immutable #handle-to-Agent bindings that select Broadcast wake recipients. */
  recipientAgentMentions?: AgentMentionBindingDto[];
  /** Target-owned asset copies for safe delivery to each activated Agent. */
  recipientAttachments?: Array<{ agentId: string; attachmentIds: string[] }>;
  /** Per-turn runtime selection for every Agent activated by this message. */
  engine?: string;
  model?: string;
  effort?: string;
  speed?: string;
  /** Active recipients steer by default; queue preserves an explicit turn boundary. */
  activeRunDelivery?: "steer" | "queue";
  /** Stable across transport retries. */
  idempotencyKey?: string;
}

export type TargetedNextRunDeliveryState =
  | "pending"
  | "delivered"
  | "expired"
  | "unavailable";

export interface TargetedNextRunReceiptDto {
  deliveryId: string;
  projectId: string;
  conversationId: string;
  text: string;
  createdAt: string;
  expiresAt?: string;
  recipients: Array<{
    agentId: string;
    agentTitle: string;
    state: TargetedNextRunDeliveryState;
    deliveredRunId?: string;
    settledAt?: string;
    unavailableReason?: string;
  }>;
}

export interface CreateTargetedNextRunDeliveryResponse {
  receipt: TargetedNextRunReceiptDto;
  replayed: boolean;
}

export interface TargetedNextRunReceiptListDto {
  receipts: TargetedNextRunReceiptDto[];
}

/** POST /api/conversations/:id/collaboration/messages body. */
export interface CreateCollaborationMessageRequest {
  text: string;
  /** Stable IDs resolved by the client; display handles are never routing input. */
  recipientAgentIds: string[];
  /** Target-owned asset copies for safe delivery to each addressed runtime. */
  recipientAttachments?: Array<{ agentId: string; attachmentIds: string[] }>;
  /** Stable across transport retries so a collaboration message is appended once. */
  idempotencyKey?: string;
}

/** POST collaboration message response after its visible projection is available. */
export interface CompletedCollaborationMessageResponse {
  message: ConversationMessageDto;
  audience: "mention" | "everyone";
  notifiedAgentIds: string[];
}

/** Durable intake succeeded; the ordinary message projection is still repairing. */
export interface RecoveringCollaborationMessageResponse {
  communicationEventId: string;
  committed: true;
  recovering: true;
  notifiedAgentIds: string[];
}

export type CreateCollaborationMessageResponse =
  | CompletedCollaborationMessageResponse
  | RecoveringCollaborationMessageResponse;

export interface CreateMultiAgentDirectMessageRequest {
  /** Explicit call input; only one queued recipient, never inferred from prose. */
  voiceReply?: true;
  text: string;
  recipients: Array<{ agentId: string; attachmentIds?: string[] }>;
  /** Stable across retries; one user action creates one message and N deliveries. */
  idempotencyKey: string;
  activeRunDelivery?: "steer" | "queue";
  /** Per-turn runtime selection for every Agent receiving this message. */
  engine?: string;
  model?: string;
  effort?: string;
  speed?: string;
}

export interface MultiAgentDirectMessageResponse {
  messageId: string;
  /** Canonical saved message, absent while projection recovery is pending. */
  message?: ConversationMessageDto;
  replayed: boolean;
  recipients: Array<{
    agentId: string;
    queued: boolean;
    deliveryId?: string;
    state?: "queued" | "preparing" | "retrying" | "steered" | "started" |
      "delivered" | "failed" | "outcome_unknown" | "cancelled";
  }>;
  /** Addressed recipients that became unavailable before their delivery could start. */
  unavailableRecipients?: Array<{ agentId: string; reason: "missing" | "wrong_project" }>;
}

export interface QueuedConversationMessageDto {
  /** Exact review pins returned by the owning Agent queue. */
  canonicalRefreshDeliverySha256?: string;
  canonicalRefreshPolicySha256?: string;
  /** Canonical accepted per-recipient attachment count, independent of history hydration. */
  attachmentCount?: number;
  /** Exact authored source; presentation correlation, never dispatch authority. */
  communicationEventId?: string;
  deliveryId: string;
  messageId: string;
  conversationId: string;
  targetAgentId: string;
  text: string;
  /** One-based queue-query position; unavailable when a canonical receipt arrives first. */
  position?: number;
  createdAt: string;
  status: "queued" | "cancelled";
  cancelledAt?: string;
}

export interface CancelQueuedMessageRequest {
  /** Stable across retries so a repeated cancellation returns the same outcome. */
  idempotencyKey: string;
}

export interface CancelQueuedMessageResponse {
  cancelled: boolean;
  replayed: boolean;
  status: "cancelled" | "delivery_started";
  /** Current canonical evidence, including on an idempotent replay. */
  message?: { conversationId: string; communicationEventId: string; agentId?: string; deliveryReceipts: MessageDeliveryReceiptDto[] };
}

export interface EditQueuedMessageRequest {
  text: string;
  /** Stable across retries so repeated saves cannot apply conflicting edits. */
  idempotencyKey: string;
}

export interface EditQueuedMessageResponse {
  edited: boolean;
  replayed: boolean;
  status: "edited" | "delivery_started";
}

export interface SteerQueuedMessageRequest {
  /** Stable across retries so repeated clicks cannot create extra steering work. */
  idempotencyKey: string;
}

export interface SteerQueuedMessageResponse {
  prioritized: boolean;
  replayed: boolean;
  status: "prioritized" | "delivery_started";
}

// ─── Messages / Runs / Work items / Artifacts ────────────────────────────────

/** A Chat-pane message (SPEC §7 `messages`). Intent/conversation only. */
export interface MessageDto {
  /** Exact host-authored stream binding; not provisional Communication. */
  replyStream?: ReplyStreamCorrelation;
  /** Existing committed human-creation key; correlation only, never dispatch authority. */
  creationIdempotencyKey?: string;
  id: string;
  /** Canonical cross-surface event identity, absent only on pre-migration history. */
  communicationEventId?: string;
  /** Canonical scope used to explain where this audit projection originated. */
  communicationIntent?: CommunicationIntent;
  /** Sender from the canonical Communication, independent of the display role. */
  communicationSender?: CommunicationActor;
  collaborationRecipients?: CollaborationRecipientDto[];
  /** Stable Direct-message participants resolved to their current display names. */
  directMessageAgents?: Array<Pick<AgentDto, "id" | "title" | "handle">>;
  /** Immutable Project-chat scope of the canonical communication, when present. */
  conversationId?: string;
  agentId: string;
  seq: number;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  /** Stable agent author for explicit agent communication shown in this audit. */
  authorAgentId?: string;
  /** Stable recipients bound to the #handles captured in the authored text. */
  agentMentions?: AgentMentionBindingDto[];
  /** Originating provider execution for agent-authored communication. */
  executionId?: string;
  attachments?: CommunicationAttachmentDto[];
  /** Canonical managed-artifact identities behind agent-authored attachments. */
  artifactIds?: string[];
  document?: CommunicationDocumentReference;
  citations?: VerifiedCitationDto[];
  /** Durable per-recipient delivery evidence for operator-authored messages. */
  deliveryReceipts?: MessageDeliveryReceiptDto[];
  /** Requests created by this Communication, including terminal state. */
  coordinationRequests?: CoordinationRequestSummaryDto[];
}

// ─── Messaging / runs ────────────────────────────────────────────────────────

/** POST /api/agents/:id/messages body — send a user turn. */
export interface SendMessageRequest {
  text: string;
  /** Explicitly delegate a separate task from the Assistant composer. */
  assistantTask?: true;
  /** Stable across an exact transport retry so long-text artifact publication is idempotent. */
  idempotencyKey?: string;
  attachmentIds?: string[];
  /** Provider engine selected for this exact user turn. */
  engine?: string;
  model?: string;
  effort?: string;
  /** Per-turn processing tier. "standard" clears provider acceleration. */
  speed?: string;
  /** Set by a conversation client when this turn originated in that room. */
  sourceChannel?: "main";
  /** A plain Conversation request is shared context while still starting this agent. */
  shareWithOrganization?: boolean;
  /** Membership used for this main-chat turn; omitted by direct/legacy callers. */
  sourceConversationId?: string;
  /**
   * How a direct message should be delivered if this agent has an active turn.
   * Steering is the interactive default; queueing is always an explicit user choice.
   */
  activeRunDelivery?: "steer" | "queue";
}

/** POST /api/agents/:id/messages response when a turn starts immediately. */
export interface StartedMessageResponse {
  queued: false;
  runId: string;
  /** Which path started: fresh session (`seed`) or resumed (`continue`). */
  mode: "seed" | "continue" | "steer";
  /** True when the message was accepted by the already-active engine turn. */
  steered?: boolean;
  communicationEventId?: string;
}

/** POST /api/agents/:id/messages response when another turn is still active. */
export interface QueuedMessageResponse {
  queued: true;
  /** Exact pending queue row when canonical intake can already project it. */
  queuedMessage?: QueuedConversationMessageDto;
  /** One-based position among follow-ups waiting for this agent. */
  position: number;
  /** Stable queued-delivery identity used to follow this item until it starts. */
  deliveryId: string;
  communicationEventId?: string;
}

/** Canonical intake committed, but queue projections are still being repaired. */
export interface RecoveringMessageResponse {
  queued: true;
  queuedMessage?: QueuedConversationMessageDto;
  committed: true;
  recovering: true;
  position?: number;
  deliveryId?: string;
  communicationEventId?: string;
}

/** Exact replay after the delivery has left the queue. */
export interface SettledMessageResponse {
  queued: false;
  settled: true;
  replayed: true;
  deliveryId: string;
  deliveryState: "delivered" | "failed" | "outcome_unknown" | "cancelled";
  communicationEventId?: string;
  committed?: true;
  recovering?: true;
}

/** A message either starts now or is accepted into the per-agent FIFO queue. */
export type SendMessageResponse =
  | StartedMessageResponse
  | QueuedMessageResponse
  | RecoveringMessageResponse
  | SettledMessageResponse
  | { queued: false; communicationEventId: string; assistantTask: { id: string; wait?: "capacity" | "provider" | "access" } };

/** Internal source/projection channel after the server has routed an intent. */
export type AgentMessageChannel = "individual" | "main" | "collaboration";

interface AgentMessageRequestBase {
  text?: string;
  /** Existing Project-managed artifacts to attach by immutable identity. */
  artifactIds?: string[];
  /** Exact prompt-injection fence supplied by the latest steering prompt. */
  steeringInjectionId?: string;
  /** Optional long-form Markdown; `text` remains the concise scoped summary. */
  document?: { title: string; content: string; mediaType?: "text/markdown" };
  /** External sources are normalized into canonical citation metadata at the server edge. */
  citations?: Array<{ url: string; title: string }>;
  /** Stable across a transport retry so every durable effect occurs once. */
  idempotencyKey?: string;
}

export interface AssistantCorrectionChoice {
  taskId: string;
  revision: number;
  label: string;
}

export interface AssistantTaskResultReference {
  taskId: string;
  receipt: string;
}

type ImmediateAgentMessageRequest = AgentMessageRequestBase & (
  | { intent?: undefined; recipientAgentIds?: never; terminalResults?: Array<{requestId: string; version: number}>; taskResults?: AssistantTaskResultReference[]; taskResultsReplySourceEventId?: string }
  | { intent: "broadcast"; recipientAgentIds?: never }
  | { intent: "direct_to_user"; recipientAgentIds?: never; messagePurpose?: "progress"; taskProgress?: {taskId: string; instructionRevision: number; milestone: "queued"}; terminalResults?: Array<{requestId: string; version: number}>; taskResults?: AssistantTaskResultReference[]; taskResultsReplySourceEventId?: string }
  | {
      intent: "collaboration";
      /** Stable agent IDs; display handles are presentation only. Must be non-empty. */
      recipientAgentIds: string[];
      /** Instructions and questions steer; progress and FYIs do not interrupt. */
      messagePurpose?: "instruction" | "question" | "progress" | "fyi";
      /** Priority only; use messagePurpose to choose whether collaboration interrupts. */
      urgency?: "ordinary" | "urgent";
    }
) & { delivery?: never; expiresAt?: never; taskDelivery?: "final" | "blocked"; assistantCorrectionSourceEventId?: string;
  assistantCorrectionChoices?: AssistantCorrectionChoice[];
  assistantCorrectionAnswerEventId?: string;
};

type NextRunAgentMessageRequest = Omit<
  AgentMessageRequestBase,
  "artifactIds" | "document" | "citations"
> & {
  delivery: "next_run";
  text: string;
  recipientAgentIds: string[];
  expiresAt?: string;
  intent?: never;
  urgency?: never;
  messagePurpose?: never;
  taskDelivery?: never;
};

/** POST /api/agent-messages body. The server derives the author from the capability. */
export type SendAgentMessageRequest =
  | ImmediateAgentMessageRequest
  | NextRunAgentMessageRequest;

export interface CommunicationDocumentContentDto extends CommunicationDocumentReference {
  content: string;
}

// ─── Global chat search ─────────────────────────────────────────────────────

export interface GlobalChatTargetDto {
  kind: "conversation" | "agent";
  id: string;
  title: string;
}

export interface GlobalChatSearchAuthorDto {
  kind: "user" | "agent" | "system";
  label: string;
  agentId?: string;
}

export interface SearchHighlightRangeDto {
  start: number;
  length: number;
}

/** One human-facing message match from a rebuildable communication projection. */
export interface GlobalChatSearchResultDto {
  project: Pick<ProjectDto, "id" | "label">;
  chat: GlobalChatTargetDto;
  messageId: string;
  communicationEventId?: string;
  author: GlobalChatSearchAuthorDto;
  timestamp: string;
  snippet: string;
  highlights: SearchHighlightRangeDto[];
  unread: boolean;
}

export interface RecentGlobalChatDto {
  project: Pick<ProjectDto, "id" | "label">;
  chat: GlobalChatTargetDto;
  lastActivityAt: string;
  snippet?: string;
  unreadCount: number;
}

/** GET /api/search?q= response. Empty queries return unread messages + recent chats. */
export interface GlobalChatSearchResponseDto {
  query: string;
  results: GlobalChatSearchResultDto[];
  recentChats: RecentGlobalChatDto[];
  scannedMessages: number;
  truncated: boolean;
}

export interface GlobalFileSearchResponseDto {
  /** Opaque continuation bound to the exact query and working-folder scope. */
  nextCursor?: string;
  results: Array<{ project: { id: string; label: string }; conversationId: string; path: string; name: string }>;
  truncated: boolean;
  unavailableRoots: number;
}

/** Exactly one registered working-folder owner; the server validates its scope. */
export type WorkspaceFileOwnerDto =
  | { agentId: string; conversationId?: never }
  | { conversationId: string; agentId?: never };

// ─── Messages ───────────────────────────────────────────────────────────────────────

export type InboxSourceDto =
  | { kind: "project" | "team"; conversationId: string; title: string }
  | {
      kind: "agent";
      agentId: string;
      /** Stable source Chat; optional only for pre-upgrade projections. */
      conversationId?: string;
      title: string;
    };

/** One canonical authored communication in the workspace-wide aggregate view. */
export interface InboxItemDto {
  /** Existing committed human-creation key; correlation only, never dispatch authority. */
  creationIdempotencyKey?: string;
  communicationEventId: string;
  messageId: string;
  communicationIntent: CommunicationIntent;
  collaborationRecipients?: CollaborationRecipientDto[];
  coordinationRequests?: CoordinationRequestSummaryDto[];
  /** Stable Direct-message participants resolved to their current display names. */
  directMessageAgents?: Array<Pick<AgentDto, "id" | "title" | "handle">>;
  /** Authored routing handles bound to their stable Direct recipients. */
  agentMentions?: AgentMentionBindingDto[];
  project: Pick<ProjectDto, "id" | "label">;
  source: InboxSourceDto;
  author: GlobalChatSearchAuthorDto;
  text: string;
  createdAt: string;
  attachments?: CommunicationAttachmentDto[];
  artifactIds?: string[];
  document?: CommunicationDocumentReference;
  citations?: VerifiedCitationDto[];
  /** Durable per-recipient execution evidence for this authored Communication. */
  deliveryReceipts?: MessageDeliveryReceiptDto[];
  /** Present only when this source item determines one exact active DM target. */
  directMessageAgent?: Pick<AgentDto, "id" | "title" | "handle">;
}

/** One canonical Decision event projected into the workspace-wide aggregate timeline. */
export interface InboxDecisionEventDto {
  kind: "decision" | "decision_response";
  id: string;
  createdAt: string;
  decision: DecisionDto;
  recipientAgent?: ConversationDecisionEventDto["recipientAgent"];
  project: Pick<ProjectDto, "id" | "label">;
  source: { kind: "project"; conversationId: string; title: string };
}

/** GET /api/inbox response. Canonical items are oldest-first for timeline prepend. */
export interface InboxPageDto {
  items: InboxItemDto[];
  decisions?: InboxDecisionEventDto[];
  history: HistoryWindowDto;
}

export interface ChatArchivePreviewDto {
  workingDirectory?: string;
  pending: boolean;
  activeRuns: { agentId: string; runId: string; title: string }[];
}

export interface ChatArchivesDto {
  chats: Array<Pick<ConversationDto, "id" | "projectId" | "title" | "workingDirectory"> & { archivedAt: string }>;
  pendingChats: Array<Pick<ConversationDto, "id" | "projectId" | "title" | "workingDirectory">>;
  heldWork: Array<{ id: string; chatId: string; chatTitle: string; agentTitle: string; kind: string; createdAt: string; preview: string | null; blocksNewWork: boolean }>;
}
