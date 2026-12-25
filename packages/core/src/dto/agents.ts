import type {PortableChatTitleChangeDto} from "./conversations.js";
import { normalizeCanonicalText, unicodeCodePointLength } from "../text-policy.js";
import type { EngineId } from "../adapter.js";
import type { ArtifactKind } from "./artifacts.js";
import type {
  AgentLifecycleReason,
  AgentOperationalReason,
  AgentOperationalStatus,
  AgentRunStatus,
  ProviderBlockedWorkDto,
} from "./common.js";
import type { AgentPresetDto } from "./projects.js";
import type { AgentRunWakeCause } from "./runs.js";

// ─── Agents ─────────────────────────────────────────────────────────────────

/** Derived agent state (current branch/commit), from `state` events (SPEC §2). */
export interface AgentState {
  branch?: string;
  commit?: string;
}

export interface AgentManagementPermissionsDto {
  /** May cancel and atomically delete roots inside this Agent's descendant subtree. */
  allowAutomaticDescendantDeletion: boolean;
  /** May rearrange reporting lines inside this Agent's subtree, but never detach from it. */
  allowAutomaticDescendantReorganization: boolean;
}

export type AgentWorkingCopyMode = "shared" | "separate_git";
export type AgentWorkingCopyState = "ready" | "unavailable" | "removed";

export interface AgentWorkingCopyBranchCreationReceiptDto {
  /** Private Git ref created atomically with the owned branch. */
  ownershipRef: string;
  /** Exact ref value authorized before the atomic ref transaction. */
  branchHead: string;
}

export interface AgentWorkingCopyCleanupReceiptDto {
  /** Monotonic destructive boundary authorized after exact worktree validation. */
  phase: "worktree_removal_authorized" | "branch_marker_authorized" | "branch_removal_authorized";
  /** Exact owned ref value captured before worktree removal began. */
  branchHead: string;
  /** Exact creation marker to remove if cleanup began before registration. */
  creationOwnershipRef?: string;
  /** Unique Git-side proof consumed atomically with the owned branch. */
  cleanupOwnershipRef?: string;
}

/** Durable filesystem identity used by one Agent across Runs and provider sessions. */
export interface AgentWorkingCopyDto {
  /** Stable identity; provider sessions and provenance must not cross identities. */
  id: string;
  mode: AgentWorkingCopyMode;
  state: AgentWorkingCopyState;
  /** Exact authoritative host root. This is not a security sandbox boundary. */
  rootPath: string;
  /** Locally issued independent imported repository, always this managed root.
   * Never transported in an Agent package or accepted as a user path setting. */
  repositoryRoot?: string;
  /** Locally issued contained-root custody. Never imported from source data. */
  importedParent?: {parentAgentId:string;parentProjectId:string;parentPath:string;parentDevice:string;parentInode:string;relativePath:string;device:string;inode:string};
  /** Durable allocation evidence for fresh contained roots; not replay authority. */
  containedRootPreparations?:Array<{id:string;relativePath:string;rootPath:string;phase:'creating'|'created'|'binding'|'bound';parentDevice:string;parentInode:string;device?:string;inode?:string;childAgentId?:string}>;
  /** Separate Git copies have one stable branch owned by this Agent. */
  branch?: string;
  /** Commit used when the Separate Git copy was first created. */
  baseHead?: string;
  /** True only after Ponderosa itself successfully created this branch. */
  branchOwned?: true;
  /** Durable pre-mutation receipt used to recover a crash during Git creation. */
  branchCreationIntent?: true;
  /** Git-side proof created atomically with a new owned branch. */
  branchCreationReceipt?: AgentWorkingCopyBranchCreationReceiptDto;
  /** Durable receipt used to finish an interrupted owned-copy cleanup. */
  cleanupReceipt?: AgentWorkingCopyCleanupReceiptDto;
  /** Safe operator-facing reason when the requested mode cannot be used. */
  failure?: string;
  /** Host-written hash binding a fresh diagnostic to its redacted text. */
  failureDiagnosticSha256?: string;
  updatedAt: string;
}

/** A stable, addressable agent identity. Mirrors the `agents` projection. */
export interface AgentDto {
  id: string;
  projectId: string;
  /** Server-allocated, Project-scoped structural mention handle. */
  handle: string;
  /** The single Project Chat that owns this live Agent and supplies its Chat context. */
  conversationId: string;
  title: string;
  /** Operator-authored standing role; distinct from provenance and work requests. */
  role?: string;
  /** The engine currently bound to this agent. */
  activeEngine: EngineId;
  /** Durable provider selection used when a turn does not override it. */
  model?: string;
  /** Durable reasoning-effort selection used when a turn does not override it. */
  effort?: string;
  /** Durable provider processing tier used when a turn does not override it. */
  speed?: string;
  state: AgentState;
  createdAt: string;
  updatedAt: string;
  /** Direct manager in the mutable agent organization. Undefined means the agent reports to the user. */
  managerAgentId?: string;
  /** Explicit operator-granted authority over this Agent's descendants. */
  managementPermissions: AgentManagementPermissionsDto;
  /** Explicit Shared folder or opt-in Separate Git copy contract. */
  workingCopy: AgentWorkingCopyDto;
  /** Pending operator folder choice; never substitutes for the canonical workingCopy. */
  workingCopyChange?: { rolloverId:string; mode:AgentWorkingCopyMode;
    phase:"handoff"|"preparing"|"verifying"|"held"|"completed"|"kept_current"; retryable:boolean; canKeepCurrent:boolean; canUseFreshContext?:boolean; freshContext?:boolean; message?:string };

  /** Stable creation provenance for an agent spawned by another agent. */
  spawnedByAgentId?: string;
  spawnedByExecutionId?: string;
  /** Exact optional message supplied by the spawning agent. */
  spawnPrompt?: string;
  /** Immutable-at-spawn preset provenance and guidance snapshot. */
  presetSnapshot?: Pick<AgentPresetDto, "id" | "name" | "description" | "guidance" | "engine" | "model" | "effort">;
  importedHistoryCount?: number;
  importedFrom?: string;
}

export const FULL_PACKAGE_EXPORT_WARNING = 'History and stored data may contain sensitive information. Known credential fields are excluded; re-enter credentials after import. Global memory, installation permissions, live work and provider sessions are excluded.';

export type AgentExportMode = "template" | "context" | "full";
export interface PortableAgentHistoryMessageDto {
  role: "user" | "assistant" | "system"; text: string; createdAt?: string;
  /** Original immutable scope and provenance; never live destination routing authority. */
  communication?: import("../communication.js").CommunicationEvent;
  communicationRevisions?: import("../communication.js").CommunicationRevisionEvent[];
  /** Portable managed originals, in source attachment order. */
  attachmentRefs?: string[];
  /** Original source artifact identity to destination managed original. */
  artifactRefs?: Record<string,string>;
}
export interface PortableArtifactDto {
  ref: string;
  kind: ArtifactKind;
  path: string;
  summary?: string;
  createdAt: string;
  mediaType?: string;
  visibility?: "project" | "published";
  pinned?: boolean;
  sourcePath?: string;
  dataBase64: string;
  /** Lossless wire encoding; managed storage always receives the original bytes. */
  dataEncoding?: "gzip";
  decodedSize?: number;
}
/** Transport parts remain one logical working original; refs are ordered. */
export interface PortableWorkingFilePartsDto {
  schema: "ponderosa.working-file-parts.v1";
  refs: string[];
  byteLength: number;
  sha256: string;
}
export interface PortableWorkingFileDto {
  path: string;
  artifactRef: string;
  mode?: number;
  mtime?: string;
  parts?: PortableWorkingFilePartsDto;
}
export const WORKING_FILE_PART_MEDIA_TYPE = "application/vnd.ponderosa.working-file-part.v1";
export const MAX_WORKING_FILE_PARTS = 1024;
/** Use only after the package contract has been validated. */
export function workingFileArtifactRefs(file: PortableWorkingFileDto): string[] {
  return file.parts ? [...file.parts.refs] : [file.artifactRef];
}

/** Passive topology inside one selected root; never imports an external/native owner. */
export interface PortableWorkingLinkDto {path:string;kind:'symlink'|'hardlink';target:string;mtime?:string;sourceTarget?:string;targetRootRef?:string}
export interface PortableAgentNodeDto {
  ref: string;
  title: string;
  engine: string;
  model?: string;
  effort?: string;
  speed?: string;
  role?: string;
  presetSnapshot?: AgentDto["presetSnapshot"];
  initialInstructions?: string;
  managerRef?: string;
  managementPermissions: AgentManagementPermissionsDto;
  /** Source effective restrictions; destination application always requires human review. */
  accessSettings?: { restrictedCapabilityIds: string[];
    /** Inert review suggestions; apply only through existing human Settings APIs. */
    readGlobalMemory?:boolean; savedBrowserAllowed?:boolean; browserMode?:"disposable"|"trusted"; sourceProfileName?:string;
  };
  /** Setup intent only. Native ownership receipts are never portable. */
  workingCopyMode?: AgentWorkingCopyMode;
  sourceChat?: {ref:string;title:string};
  /** Opaque package-local identity; equal refs share one exported folder. */
  workingRootRef?: string;
  workingFiles?: PortableWorkingFileDto[];
  workingFolder?: {cyclicLinks?:'refuse'|'passive_in_root';mode?:number;mtime?:string;directories:Array<{path:string;mode:number;mtime:string}>;excludedPaths:string[];links?:PortableWorkingLinkDto[]};
  history?: PortableAgentHistoryMessageDto[];
  artifacts?: PortableArtifactDto[];
}
export interface PortableMemorySourceStamp {
  format:1; principal:string; id:string; scope:string; audience:string; ownerChat:string;
  sourceType:'user_statement'|'ai_inference';
  provenance:{actor:{kind:'agent'|'user';id:string};runId:string;fenceToken:string;at:string};
  origin?:PortableMemorySourceStamp['provenance'];
}
export interface PortableMemoryRowDto {id:string;text:string;metadata:Record<string,string|number|boolean>;embedding:number[];stamp:PortableMemorySourceStamp}
export interface PortableChatMemorySnapshotDto {
  schema:'ponderosa.chat-memory.v1';signature:string;sourceChatId:string;agentIds:string[];excludedScopes:['global'];chunks:PortableMemoryRowDto[];conflicts:PortableMemoryRowDto[];
}
/** Separately selected operator data; never contains permissions, grants or live work. */
export interface PortableGlobalMemorySnapshotDto {
  schema:'ponderosa.selected-global-memory.v1';signature:string;sourcePrincipal:string;chunks:PortableMemoryRowDto[];conflicts:PortableMemoryRowDto[];
}
export interface GlobalMemorySelectionDto {chunkIds:string[];conflictIds:string[]}
export interface GlobalMemoryInventoryDto {snapshot:PortableGlobalMemorySnapshotDto;inventoryHash:string}
export interface GlobalMemoryTransferReviewDto {
  snapshot:PortableGlobalMemorySnapshotDto;destination:PortableGlobalMemorySnapshotDto;reviewHash:string;
}
export interface PortablePackageMemoryDto {snapshot:PortableChatMemorySnapshotDto;agentRefs:Record<string,string>}
/** Portable intent only; the destination import review controls activation. */
export interface PortableOutputRoleDto { ref: string; output: boolean; speaker: boolean }
export interface OutputRoleImportReviewDto { id: string; warning?: string; inactive: boolean; speaker: 'activate' | 'inactive' | 'unchanged'; targets: Array<{ref:string;output:boolean;speaker:boolean}> }
export interface WorkingFolderOmissions { count: number; paths: string[] }

export interface AgentPortablePackageDto {
  /** Immediate explicitly selected physical child roots; all destination overlaps must match. */
  workingRootNesting?:Array<{parentRootRef:string;childRootRef:string;path:string}>;
  schema: "ponderosa.agent-package.v1";
  mode: AgentExportMode;
  kind: "agent" | "organization";
  exportedAt: string;
  sourceLabel: string;
  /** Full-copy Chat instructions; applying to an existing Chat requires an explicit conflict choice. */
  sourceProjectInstructions?: string;
  /** Explicit operator full export only; passive historical metadata. */
  chatTitleHistory?: PortableChatTitleChangeDto[];
  rootRef: string;
  /** Explicit independent same-Chat roots for grouped imports; never synthesizes reporting edges. */
  rootRefs?: string[];
  agents: PortableAgentNodeDto[];
  /** Inert selected-root association evidence; never destination authority. */
  gitStorageBindings?: import('../portable-reviewed-user-data.js').PortableGitStorageBinding[];
  outputRoles?: PortableOutputRoleDto[];
  /** Full-mode selected Chat/team and included Agent private memory; grants are never transported. */
  memory?: PortablePackageMemoryDto[];
}
export interface AgentImportChatInstructionsResolution {
  action: "keep_destination" | "use_source";
  /** Bind the choice to the destination instructions the user reviewed. */
  expectedDestinationSha256: string;
}
export interface ImportAgentPackageRequest {
  omitMemory?: boolean;
  package: AgentPortablePackageDto;
  outputRoleReviewId?: string;
  workingFilesDestination?: string;
  workingRootDestinations?: Record<string,string>;
  /** Explicitly populate fresh native roots; Shared requires the NEW managed Chat root confirmation. */
  workingFilesActivation?: {sharedRoot?:string};
  reviewedUserDataActivation?: import('../portable-reviewed-user-data.js').ReviewedUserDataActivation;
  reviewedMetadataActivation?: import('../portable-reviewed-user-data.js').ReviewedMetadataActivation;
  accessSettingsResolution?: {action:"keep_destination"|"use_source";reviewSha256:string;
    /** Exhaustive per-node human choices for one reviewed organization import. */
    agentActions?:Record<string,"keep_destination"|"use_source">};
  /** Human-selected destination folder mode; omitted retains source mode. */
  workingCopyMode?: AgentWorkingCopyMode;
  conversationId: string;
  engineMapping: Record<string, string>;
  chatInstructionsResolution?: AgentImportChatInstructionsResolution;
  /** Required when any imported Agent receives autonomous destructive authority. */
  acknowledgeElevatedManagementPermissions?: boolean;
}
export interface CopyAgentPackageRequest {
  sourceAgentId: string;
  conversationId: string;
  chatInstructionsResolution?: AgentImportChatInstructionsResolution;
  accessSettingsResolution?: ImportAgentPackageRequest['accessSettingsResolution'];
  workingCopyMode?: AgentWorkingCopyMode;
  workingFilesDestination?: string;
  workingRootDestinations?: Record<string,string>;
  /** Explicitly populate fresh native roots; Shared requires the NEW managed Chat root confirmation. */
  workingFilesActivation?: {sharedRoot?:string};
  reviewedUserDataActivation?: import('../portable-reviewed-user-data.js').ReviewedUserDataActivation;
  reviewedMetadataActivation?: import('../portable-reviewed-user-data.js').ReviewedMetadataActivation;
  /** Optional new name for the copied organization root; descendants retain their names. */
  rootTitle?: string;
  /** Template copies omit history and files. Defaults to full. */
  mode?: "template" | "full";
  /** Copy the source Agent's complete managed descendant organization. */
  organization?: boolean;
  /** Required when any copied Agent receives autonomous destructive authority. */
  acknowledgeElevatedManagementPermissions?: boolean;
}
export interface ImportAgentPackageResponse {
  reviewedMetadataApplications?:Array<{ref:string;path:string;originalSha256:string;state:'applying'|'completed'|'incomplete';error?:{message?:string;code?:string;partialStatePossible:boolean;observed:unknown}}>;
  reviewedUserDataApplications?:Array<{ref:string;path:string;originalSha256:string;selection:import('../portable-reviewed-user-data.js').ReviewedUserDataActivation;state:'applying'|'completed'|'incomplete';error?:{message?:string;code?:string;partialStatePossible:boolean;observed:unknown}}>;
  rootAgentId: string; agentIds: string[]; agentRefs?:Record<string,string>; workingFilesDestination?:string;
  liveWorkingRoots?:Array<{ref:string;path:string;agentIds:string[]}>;
  workingRoots?:Array<{ref:string;destination:string;agentIds:string[]}>;
  accessSettingsToReview?:Array<{agentId:string;source:NonNullable<PortableAgentNodeDto["accessSettings"]>;conversationId:string}>;
}
export type AgentImportPhase =
  | "queued"
  | "creating_records"
  | "importing_agents"
  | "importing_history"
  | "importing_artifacts"
  | "finalizing"
  | "completed"
  | "failed";
export interface AgentImportOperationDto {
  id: string;
  /** Stable client submission identity; exact transport retries reuse one operation. */
  requestId: string;
  /** SHA-256 of the exact submitted payload bound to requestId. */
  payloadHash: string;
  /** Optional versioned bounded-stream fingerprint of the entire upload. */
  requestFingerprint?: string;
  projectId: string;
  /** Immutable destination admitted from the bounded upload header. */
  conversationId:string;
  product:'dev'|'branches';
  sourceLabel: string;
  phase: AgentImportPhase;
  status: "pending" | "completed" | "failed";
  createdAt: string;
  updatedAt: string;
  result?: ImportAgentPackageResponse;
  outputRoleRecoveryId?: string;
  error?: string;
}

export interface AgentCreationRecoveryDto {
  committed: true;
  recovering: true;
  operationId: string;
  agentId: string;
}
export type CreateAgentResponse = AgentDto | AgentCreationRecoveryDto;

export const AGENT_CREATION_DRAFT_ATTACHMENTS_EXPIRED = "AGENT_CREATION_DRAFT_ATTACHMENTS_EXPIRED";

/** Reuse the existing preset-guidance ceiling for bounded standing setup. */
export function normalizeAgentRole(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("Agent Role must be text");
  const normalized = normalizeCanonicalText(value).trim();
  if (unicodeCodePointLength(normalized) > 8000) throw new Error("Agent Role must be 8000 characters or fewer");
  return normalized || undefined;
}

export interface AgentRoleProfile {
  role: string;
  description: string;
}

/**
 * Present a spawned agent's durable identity as its role instead of silently
 * calling every agent without a preset a Generalist. Keep the prompt-derived
 * description compact because this profile is also injected into team discovery.
 */
export function agentRoleProfile(
  agent: Pick<AgentDto, "title" | "role" | "spawnPrompt" | "presetSnapshot">,
): AgentRoleProfile {
  const prompt = (agent.role ?? agent.spawnPrompt)?.replace(/\s+/g, " ").trim();
  const compactPrompt = prompt && prompt.length > 160
    ? `${prompt.slice(0, 160).replace(/\s+\S*$/, "").trimEnd()}…`
    : prompt;
  if (agent.role && compactPrompt) return { role: agent.title, description: compactPrompt };
  if (agent.presetSnapshot) {
    return { role: agent.presetSnapshot.name, description: agent.presetSnapshot.description };
  }
  if (compactPrompt) {
    return { role: agent.title, description: compactPrompt };
  }
  return { role: "Generalist", description: `General-purpose agent ${agent.title}` };
}

export interface TeamDirectoryAgentDto {
  agentId: string;
  displayName: string;
  role: string;
  description: string;
  status: AgentOperationalStatus;
  currentActivity?: string;
  work?: TeamDirectoryWorkDto;
  /** Fetch this Agent's focused directory entry for omitted bounded details. */
  workSummaryOmitted?: true;
  admissionBlocker?: import("./common.js").QueuedAdmissionBlockerDto;
  managerAgentId?: string;
  childAgentIds: string[];
  engine: EngineId;
  preset?: { id: string; name: string };
}

export interface TeamDirectoryDto {
  projectId: string;
  generatedAt: string;
  agents: TeamDirectoryAgentDto[];
  totalAgents?: number;
  hasMoreAgents?: boolean;
  agentCursor?: string;
}

/** Supplied by authenticated server callers, never by directory query parameters. */
export type TeamDirectoryCaller = { kind: "operator" } | {
  kind: "agent"; agentId: string; projectId: string; conversationId?: string;
};

export interface TeamDirectoryWorkDto {
  assignments: Array<{
    requestId: string;
    summary?: string;
    requesterAgentId?: string;
    requesterName?: string;
    requestState: import("../coordination-v3.js").CoordinationRequestState;
    deliveryState: string;
    executionState?: string;
    dependencyState?: "open" | "satisfied" | "impossible" | "expired" | "cancelled";
    progress?: { text: string; createdAt: string };
  }>;
  /** Counts only further authorized items, never restricted assignments. */
  hasMoreAssignments: boolean;
  activeAssignmentDetails: "available" | "restricted" | "none";
}

export const TEAM_DIRECTORY_LIMITS = {
  agents: 100,
  assignmentsPerAgent: 3,
  textCharacters: 240,
  identityCharacters: 80,
  responseUtf8Bytes: 256 * 1024,
} as const;

/** POST /api/projects/:id/agents body. */
export interface CreateAgentRequest {
  title: string;
  /** Standing guidance; does not dispatch an opening task. */
  role?: string;
  engine: EngineId;
  /** Every live Agent belongs to exactly one Chat. */
  conversationId: string;
  model?: string;
  effort?: string;
  /** Per-opening-turn processing tier. "standard" clears provider acceleration. */
  speed?: string;
  /** Optional first turn, dispatched atomically with agent creation. */
  initialMessage?: string;
  /** Conversation-scoped staged assets committed with the optional first turn. */
  draftAttachmentIds?: string[];
  /** Browser-private draft owner used to resolve staged first-turn attachments. */
  draftOwnerId?: string;
  presetId?: string;
  /** Optional existing agent this new agent reports to. User-authorized creation only. */
  managerAgentId?: string;
  /** Persisted Agent settings. Omitted creation defaults both permissions off. */
  managementPermissions?: AgentManagementPermissionsDto;
  /** Stable across transport retries so one requested Agent is created once. */
  idempotencyKey?: string;
}

/** PATCH /api/agents/:id body (persistent Agent settings). */
export interface AgentRuntimeSettingsSnapshot {
  activeEngine: EngineId;
  model: string | null;
  effort: string | null;
  speed: string | null;
}
export interface UpdateAgentRequest {
  /** Optional human edit baseline; stale runtime changes fail before any write. */
  expectedRuntimeSettings?: AgentRuntimeSettingsSnapshot;
  title?: string;
  /** Optional exact saved name; stale human edits fail before any write. */
  expectedTitle?: string;
  /** Applies at the next Run; null clears the explicit standing role. */
  role?: string | null;
  /** Optional exact standing-role baseline; null represents an empty role. */
  expectedRole?: string | null;
  /** Provider used when the next Run starts. Does not reconfigure an active Run. */
  activeEngine?: EngineId;
  /** Durable next-Run model. Null clears the Agent override. */
  model?: string | null;
  /** Durable next-Run reasoning effort. Null clears the Agent override. */
  effort?: string | null;
  /** Durable next-Run processing tier. Null clears the Agent override. */
  speed?: string | null;
  /** Changes the next-Run filesystem identity. Never falls back to Shared. */
  workingCopyMode?: AgentWorkingCopyMode;
  managementPermissions?: AgentManagementPermissionsDto;
}

export interface AgentDeletionPreviewRequest {
  rootAgentIds: string[];
}

export interface AgentDeletionAffectedAgentDto {
  id: string;
  title: string;
  managerAgentId?: string;
}

export interface AgentDeletionPreviewDto {
  projectId: string;
  /** Server-normalized roots; descendants of another selected root are omitted. */
  rootAgentIds: string[];
  affectedAgents: AgentDeletionAffectedAgentDto[];
  /** Hash of the exact confirmed roots, affected IDs, names, and reporting edges. */
  previewHash: string;
}

export interface CommitAgentDeletionRequest {
  rootAgentIds: string[];
  previewHash: string;
}

export interface CommitAgentDeletionResponse {
  deleted: true;
  deletedAgentIds: string[];
  deletionReceiptId: string;
  cleanupPending: boolean;
  replayed?: boolean;
}

/** PUT /api/agents/:id/manager body. Null promotes to top level. */
export interface UpdateAgentOrganizationRequest {
  managerAgentId: string | null;
}

/** Canonical append-only record for mutable agent organization. */
export interface AgentOrganizationEvent {
  eventId: string;
  type: "manager_changed";
  projectId: string;
  agentId: string;
  managerAgentId: string | null;
  createdAt: string;
}

export type AgentOrganizationScope = "roots" | "children" | "orphaned" | "deleted";

export type AgentOrganizationRelationDto =
  | { kind: "independent" }
  | { kind: "managed"; manager: { id: string; title: string } }
  | { kind: "orphaned"; managerAgentId: string }
  | { kind: "deleted"; deletedAt: string };

/** The exact live status evidence allowed on the bounded organization surface. */
export type AgentOrganizationHealthDto = Pick<
  AgentHealthDto,
  | "status"
  | "statusTimestamp"
  | "reason"
  | "phase"
  | "executionId"
  | "schedulerRunId"
  | "runtimeOwnership"
  | "leaseExpiresAt"
  | "lastMeaningfulActivityAt"
  | "providerSessionLive"
  | "attention"
>;

export type AgentOrganizationNodeDto =
  | {
      id: string;
      projectId: string;
      title: string;
      activeEngine: EngineId;
      updatedAt: string;
      relation: Exclude<AgentOrganizationRelationDto, { kind: "deleted" }>;
      directReportCount: number;
      health?: AgentOrganizationHealthDto;
    }
  | {
      id: string;
      title: string;
      relation: Extract<AgentOrganizationRelationDto, { kind: "deleted" }>;
      /** A deleted Agent's Separate Git copy remains until explicit cleanup. */
      retainedWorkingCopy?: AgentWorkingCopyDto;
    };

export interface AgentOrganizationPageDto {
  scope: AgentOrganizationScope;
  items: AgentOrganizationNodeDto[];
  total: number;
  limit: number;
  nextCursor?: string;
  collectionGeneration: string;
  specialGroupCounts: {
    independent: number;
    orphaned: number;
    deleted: number;
  };
}

export interface AgentHealthRunSummaryDto {
  runId: string;
  status: AgentRunStatus;
  reason: AgentLifecycleReason;
  wakeCause?: AgentRunWakeCause;
  updatedAt: string;
}

export interface AgentHealthAttentionDto {
  status: Extract<AgentOperationalStatus, "needs_decision" | "blocked" | "stalled" | "interrupted">;
  reason: AgentOperationalReason;
  observedAt: string;
}

export type AgentPhaseKind =
  | "running_command"
  | "using_tool"
  | "waiting_on_request"
  | "waiting_on_join"
  | "stopping";

export type AgentPhaseDto =
  | {
      kind: "running_command" | "using_tool";
      observedAt: string;
      /** Exact current execution and open call identities; no call payload is exposed. */
      executionId: string;
      schedulerRunId?: string;
      callId: string;
    }
  | {
      kind: "waiting_on_request";
      observedAt: string;
      requestId: string;
      /** Total canonical dependencies, including any omitted from the bounded identities. */
      dependencyCount: number;
      additionalDependencyCount: number;
      counterpartyAgentIds: string[];
    }
  | {
      kind: "waiting_on_join";
      observedAt: string;
      joinId: string;
      /** Bounded unresolved Request identities selected from the open Join set. */
      requestIds: string[];
      dependencyCount: number;
      additionalDependencyCount: number;
      counterpartyAgentIds: string[];
    }
  | {
      kind: "stopping";
      observedAt: string;
      executionId?: string;
      schedulerRunId?: string;
    };

export interface AgentHealthDto {
  /** Stable agent identity; titles and mention handles are presentation only. */
  agentId: string;
  managerAgentId?: string;
  childAgentIds: string[];
  status: AgentOperationalStatus;
  /** Timestamp of the authoritative observation that selected `status`. */
  statusTimestamp: string;
  reason: AgentOperationalReason;
  admissionBlocker?: import("./common.js").QueuedAdmissionBlockerDto;
  deliveryQueue?: {
    ready: number;
    timed: number;
    held: number;
    attached: number;
    nextAt?: string;
    holds?: { reason: NonNullable<import("./conversations.js").DeliveryEligibilityDto["reason"]>; count: number; since: string }[];
  };
  /** Optional evidence-backed detail decorating the coarse operational status. */
  phase?: AgentPhaseDto;
  /** Runtime generation and bounded liveness window, when work is active. */
  executionId?: string;
  /** Durable scheduler lease authority, even before a provider process exists. */
  schedulerRunId?: string;
  leaseStartedAt?: string;
  leaseExpiresAt?: string;
  promptInjectionState?: "not_injected" | "injecting" | "injected";
  runtimeOwnership?: "running" | "stalled" | "cancelling" | "interrupted";
  /** Last meaningful event recorded for the observed runtime, including interrupted work. */
  lastMeaningfulActivityAt?: string;
  /** Present only while the server canonically owns an active execution. */
  runtimeActivity?: {
    state: "responding";
    /** Chat to which the Run is routed, when applicable. */
    conversationId?: string;
    executionId: string;
    startedAt: string;
    /** Meaningful execution evidence, not a heartbeat or this projection's clock. */
    lastActivityAt?: string;
  };
  /** Most recent execution, regardless of whether it represented assigned work or incidental coordination. */
  latestRun?: AgentHealthRunSummaryDto;
  /** Most recent non-incidental assignment outcome. Coordination and collaboration wake-ups never overwrite it. */
  assignedWorkOutcome?: AgentHealthRunSummaryDto;
  /** Current actionable issue, separate from current availability and historical Run outcomes. */
  attention?: AgentHealthAttentionDto;
  /** A provider process currently owns this Agent's resumable session. */
  providerSessionLive?: boolean;
  /** Present while canonical work is retained for provider quota/capacity retry. */
  providerBlocked?: ProviderBlockedWorkDto;
}

export interface AgentHealthProjectionDto {
  scope: { type: "project" | "conversation"; id: string };
  generatedAt: string;
  agents: AgentHealthDto[];
}

/** Exact local import ownership; no portable source facts or authority are returned. */
export interface ImportedAgentProvenanceDto {
 actorScope:string;sourceLabel?:string;destinationChatId:string;destinationChatTitle:string;
 createdAt:string;creationOperationId:string;requestId:string;operationId?:string;
  agentTitle?:string;agentCount?:number;reviewedDataState?:'applying'|'incomplete'|'completed';
}
/** Owning-Agent historical provenance only; source identities convey no destination authority. */
export interface ImportedCommunicationsPageDto {
  importProvenance?:ImportedAgentProvenanceDto;
  chatTitleHistory?: PortableChatTitleChangeDto[];
  source:string; importedAt:string; archiveVersion?:string;
  /** Total in the retained archive, never the current page length; absent when unavailable. */
  messageCount?:number;
  messages:PortableAgentHistoryMessageDto[];
  artifacts:import('./artifacts.js').ArtifactDto[];
  hasMore:boolean; nextOffset?:number;
}

/** Canonical-state mutation-free staged upload preview. Digest is rechecked by import. */
export interface AgentAccessImportReviewDto {
  reviewSha256:string;
  source:Array<{ref:string;settings?:PortableAgentNodeDto['accessSettings']}>;
  destination:import('../capability-policy.js').EffectiveCapabilityPolicy;
}
