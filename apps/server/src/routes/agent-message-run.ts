import { ModeratorFollowups } from "../moderator-followup.js";
import {assistantIntakeDeadlineMs, assistantIntakeTextLimit} from "../assistant-message-intake.js";
import { branchAdmissionHoldsRun } from "@ponderosa/agents";
import { chatArchiveBlocksAgent } from "@ponderosa/agents";
import { acceptedGoalResumeCommand } from "../native-goal-command-availability.js";
import {localMemoryFor} from "../local-memory.js";
import { selectNativeCommand } from "../native-command-selection.js";
import { parseNativeTurnCommand } from "@ponderosa/core";
import { AgentEventPersistenceError } from "@ponderosa/agents";
import { createHash, randomUUID } from "node:crypto";
import {
  LONG_TEXT_MAX_UTF8_BYTES,
  type AssetDto,
  type CommunicationEvent,
  type ConversationMessageDto,
  type EngineCapabilities,
} from "@ponderosa/core";
import {
  type AgentStore,
  type CoordinationV3Store,
  type WorkspaceStore,
} from "@ponderosa/agents";
import type { FastifyInstance } from "fastify";
import { MAX_AGENT_MENTION_REPLAY_WINDOW } from "../agent-mentions.js";
import {
  ASSET_LIMITS,
  AssetError,
  type AssetStore,
} from "../assets.js";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_INTERNAL_DISPATCH_UTF8_BYTES,
  agentMessageEndpoint,
  type ActiveRun,
  type AgentMessageCapability,
  type AgentRuntimeAuthority,
  type CreateServerOptions,
  type EngineRegistration,
  type OneShotRuntimeTeardown,
  type OpeningPersistentRuntime,
  type PendingTurn,
  type PersistentRuntime,
  type PersistentRuntimeTeardown,
} from "../app-contracts.js";
import type { createAgentEventService } from "../agent-event-service.js";
import type { createCommunicationArtifactAuthority } from "../communication-artifacts.js";
import {
  ProviderAdapterBoundaryError,
  type createEngineControlPlane,
} from "../engine-control-plane.js";
import { projectProviderCapabilities } from "../provider-success-projection.js";
import type { EngineAvailabilityStore } from "../engine-availability-store.js";
import type { createRuntimeAuthority } from "../runtime-authority.js";
import type { createRuntimeEventAuthority } from "../runtime-event-authority.js";
import { secretEqual } from "../security.js";
import type { createServerReadModels } from "../server-read-models.js";
import type { createOperationalNotifications } from "../operational-notifications.js";
import type { createCommunicationDocumentAuthority } from "../communication-document-authority.js";
import type { ContextCursorStore } from "../context-cursors.js";
import type { RuntimeElicitationBroker } from "../runtime-elicitation-broker.js";
import type { AgentWorkingCopyService } from "../agent-working-copy-service.js";
import type { ProviderProcessAuthority } from "../provider-process-authority.js";
import {
  concreteRuntimeSelection,
  normalizedRuntimeSelection,
  runtimeSelectionError,
  runtimeSpeedSelectionError,
} from "../runtime-selection.js";
import type { DraftService } from "./drafts.js";
import {
  conversationDeliveryRequestFingerprint,
  type PreparedCommunicationArtifact,
} from "./conversation-deliveries.js";
import { cleanupRuntimeAttachments } from "../runtime-attachments.js";
import { leaseAgentDelivery, leaseConversationDelivery } from "../delivery-leases.js";
import { returnSettingsContractClaim, transitionFingerprint } from "../context-transition-admission.js";
import { prepareAgentRun, PromptContractAdmissionChanged } from "./agent-run-preparation.js";
import { startProviderRunExecution } from "./provider-run-executor.js";
import { canonicalDefaultReplyRoute } from "../required-reply-route.js";
import { ProviderDisabledError } from "../provider-admission.js";

type ArtifactAuthority = ReturnType<typeof createCommunicationArtifactAuthority>;
type EngineControlPlane = ReturnType<typeof createEngineControlPlane>;
type RuntimeAuthority = ReturnType<typeof createRuntimeAuthority>;
type RuntimeEventAuthority = ReturnType<typeof createRuntimeEventAuthority>;
type AgentEventService = ReturnType<typeof createAgentEventService>;
type ServerReadModels = ReturnType<typeof createServerReadModels>;
type OperationalNotifications = ReturnType<typeof createOperationalNotifications>;
type CommunicationDocumentAuthority = ReturnType<typeof createCommunicationDocumentAuthority>;

export function recoverRequiredReplyPublications(
  coordinationV3: CoordinationV3Store,
  runId: string,
  agentId: string,
): {
  fingerprints: Record<string, string>;
  communicationEventId?: string;
} {
  const fingerprints: Record<string, string> = {};
  const communicationEventIds = new Set<string>();
  for (const obligation of coordinationV3.requiredReplyObligationsForRun(runId)) {
    if (obligation.state !== "satisfied" || !obligation.satisfiedCommunicationId) continue;
    const runtime = coordinationV3.runtimeCommunication(obligation.satisfiedCommunicationId);
    const payload = runtime?.payload && typeof runtime.payload === "object" && !Array.isArray(runtime.payload)
      ? runtime.payload as Record<string, unknown>
      : undefined;
    const communication = payload?.communication && typeof payload.communication === "object"
      ? payload.communication as Partial<CommunicationEvent>
      : undefined;
    const fingerprint = payload?.requiredReplyFingerprint;
    if (
      typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(fingerprint) ||
      communication?.eventId !== obligation.satisfiedCommunicationId ||
      communication.sender?.kind !== "agent" ||
      communication.sender.agentId !== agentId ||
      communication.sender.executionId !== runId
    ) continue;
    const authorityKey = JSON.stringify({
      intent: obligation.replyAuthority.intent,
      ...(obligation.replyAuthority.recipientAgentIds?.length
        ? { recipientAgentIds: [...obligation.replyAuthority.recipientAgentIds].sort() }
        : {}),
    });
    const requestKey = typeof payload?.requiredReplyRequestKey === "string" ? payload.requiredReplyRequestKey : authorityKey;
    const existing = fingerprints[requestKey];
    if (existing && existing !== fingerprint) {
      throw new Error("durable required-reply publications conflict for one request");
    }
    fingerprints[requestKey] = fingerprint;
    communicationEventIds.add(obligation.satisfiedCommunicationId);
  }
  return {
    fingerprints,
    ...(communicationEventIds.size === 1
      ? { communicationEventId: [...communicationEventIds][0] }
      : {}),
  };
}

export type AgentMessageRunContext =
  Pick<EngineControlPlane,
    "cachedModelOptions" | "discoverEngineCapabilities" | "discoverEngineModelCatalog" | "markEngineModelUnavailable" |
    "reportRuntimeCapabilitiesChanged" | "reportProviderAccountChanged" | "refreshProviderUsageAfterRun"> &
  Pick<RuntimeAuthority,
    "cancelRuntimeIdleClose" | "ownsActiveRun" | "ownsActiveRunForAuditDrain" |
    "persistentRootExited" | "reconcileAgentRuntimeAuthority" |
    "retireCompletedContextRolloverSession" | "scheduleRuntimeIdleClose" |
    "teardownOneShotRuntime" | "teardownOpeningRuntime" | "teardownPersistentRuntime" |
    "teardownPersistentRuntimeInBackground"> &
  Pick<RuntimeEventAuthority,
    "claimActiveRun" | "persistRuntimeEvent" | "receiveRuntimeEvent" | "releaseActiveRun" |
    "renewExecutionLease" | "scheduleRuntimeLivenessHeartbeat"> &
  Pick<ArtifactAuthority,
    "communicationArtifactAccess" | "prepareUserCommunicationText" |
    "projectCommunicationArtifact" | "runtimeArtifactMetadata"> &
  Pick<AgentEventService, "projectCommunicationToAgentAudit" | "publish"> &
  Pick<ServerReadModels,
    "canonicalConversationContext" | "publishCoordinationV3Changed" |
    "publishMessageDeliveryChanged" | "observeRuntimeStalls"> &
  Pick<CommunicationDocumentAuthority, "agentCanReadRuntimeArtifact" | "authoritativeCommunicationDocument"> &
  Pick<OperationalNotifications,
    "createOperationalNotification" | "resolveOperationalNotification"> & {
    engineAuthStatuses: Pick<import("../engine-auth-cache.js").EngineAuthStatusCache, "snapshot" | "captureAuthentication" | "codexAccountBoundary">;
    opts: CreateServerOptions;
    assistantTaskStore(): import("@ponderosa/agents").AssistantTaskStore | undefined;
    assistantAssignmentWait(engineId: string, agentId: string): "capacity" | "provider" | "access" | undefined;
    isAssistantChatAgent(agentId: string, conversationId: string | undefined): boolean;
    store: AgentStore;
    workspace: WorkspaceStore;
    coordinationV3: CoordinationV3Store;
    assets: AssetStore;
    drafts: DraftService;
    engines: ReadonlyMap<string, EngineRegistration>;
    engineAvailability: EngineAvailabilityStore;
    contextCursors: ContextCursorStore;
    activeRuns: Map<string, ActiveRun>;
    agentMessageCapabilities: Map<string, AgentMessageCapability>;
    runtimeAuthorities: Map<string, AgentRuntimeAuthority>;
    organizationEnvelopeStates: Map<string, { sessionId: string; hash: string }>;
    scheduledSessionRollovers: Map<string, string>;
    contextRolloverPending: Map<string, {
      sessionId: string;
      usedTokens: number;
      at: string;
    }>;
    engineModelCatalogCache: EngineControlPlane["engineModelCatalogCache"];
    deletingProjectIds: ReadonlySet<string>;
    deletingAgentIds: ReadonlySet<string>;
    conversationDeletionInProgress(conversationId: string): boolean;
    attachmentDeletionInProgress(agentId: string, attachmentId: string): boolean;
    conversationDeliveryLeases: Map<string, number>;
    agentDeliveryLeases: Map<string, number>;
    assetReconciliationInProgress(agentId: string): boolean;
    onAssetMaintenanceWait(agentId: string, projectId: string, activationIds: readonly string[]): void;
    coordinationV3WorkerId: string;
    v3DispatchKey: string;
    deploymentDraining(): boolean;
    isClosed(): boolean;
    providerEnabled(engineId: string): boolean;
    resourceAdmissionHeld?(): Promise<boolean>;
    moderatorDispatchBlocked?(moderatorId: string, respondentId: string): boolean;
    leaseExpiry(): string;
    reusableRuntime(agentId: string): PersistentRuntime | undefined;
    openingRuntime(agentId: string): OpeningPersistentRuntime | undefined;
    closingRuntime(agentId: string): PersistentRuntimeTeardown | undefined;
    oneShotRuntime(agentId: string, runId: string): OneShotRuntimeTeardown | undefined;
    runtimeAuthority(agentId: string, create?: boolean): AgentRuntimeAuthority | undefined;
    pruneRuntimeAuthority(agentId: string, authority: AgentRuntimeAuthority): void;
    clearAgentResumeSession(agentId: string, reason: string): void;
    assetMetadata(agentId: string, id: string): Promise<(AssetDto & {
      projectId: string;
      agentId: string;
      originalFile?: string;
      previewFile?: string;
      associatedAt?: string;
    }) | undefined>;
    recordCommunication(event: CommunicationEvent): CommunicationEvent;
    reconcileRuntimeCommunicationProjections(filter?: {
      projectId?: string;
      communicationEventId?: string;
    }): Promise<number>;
    notifyManagerOfChildFailure(agentId: string, executionId: string, failure: string): void;
    notifyScheduler(): void;
    reconcileProjectWorkspace(
      project: { id: string; hostPath: string },
      agent: { id: string; conversationId?: string },
    ): Promise<string | undefined>;
    drainDeploymentIdleAuthorities(): void;
    publishWorkspaceSince(cursor: number): void;
    runtimeElicitations: RuntimeElicitationBroker;
    providerProcessAuthority: ProviderProcessAuthority;
    workingCopies: AgentWorkingCopyService;
  };

export function registerAgentMessageRunRoute(
  app: FastifyInstance,
  runContext: AgentMessageRunContext,
): void {
  const {
    opts,
    store,
    workspace,
    coordinationV3,
    assets,
    drafts,
    engines,
    activeRuns,
    agentMessageCapabilities,
    deletingProjectIds,
    deletingAgentIds,
    conversationDeletionInProgress,
    attachmentDeletionInProgress,
    conversationDeliveryLeases,
    agentDeliveryLeases,
    assetReconciliationInProgress,
    onAssetMaintenanceWait,
    coordinationV3WorkerId,
    v3DispatchKey,
    leaseExpiry,
    reusableRuntime,
    assetMetadata,
    reconcileRuntimeCommunicationProjections,
    notifyScheduler,
    isClosed,
    reconcileProjectWorkspace,
    cachedModelOptions,
    discoverEngineCapabilities,
    claimActiveRun,
    prepareUserCommunicationText,
    runtimeArtifactMetadata,
    publish,
    publishCoordinationV3Changed,
    publishMessageDeliveryChanged,
    workingCopies,
  } = runContext;

  app.post<{
    Params: { id: string };
    Body: {
      text: string;
      assistantTask?: true;
      idempotencyKey?: string;
      engine?: string;
      model?: string;
      effort?: string;
      speed?: string;
      agentMentionDepth?: number;
      agentMentionTrail?: string[];
      sourceChannel?: "main";
      shareWithOrganization?: boolean;
      activeRunDelivery?: "steer" | "queue";
      sourceConversationId?: string;
      attachmentIds?: string[];
      draftAttachmentIds?: string[];
      draftId?: string;
      draftOwnerId?: string;
      /** Server-only Communication V3 execution identity. */
      v3SchedulerRunId?: string;
      v3FencingToken?: number;
      v3InjectionId?: string;
      /** Server-only provider-cache disposition derived from durable V3 causes. */
      v3FreshProviderSession?: boolean;
      /** Server-only durable activation bundle assembled by the scheduler. */
      v3ActivationPrompt?: string;
      v3ModeratorChallengeScope?: Record<string,string[]>;
      /** Server-only canonical authored communication referenced by the activation. */
      v3CommunicationEventId?: string;
    };
  }>(
    "/api/agents/:id/messages",
    async (request, reply) => {
      const rawBody = request.body as unknown;
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return reply.code(400).send({ error: "message body must be an object" });
      }
      const candidate = rawBody as Record<string, unknown>;
      const allowedMessageFields = new Set([
        "text", "assistantTask", "idempotencyKey", "engine", "model", "effort", "speed", "agentMentionDepth", "agentMentionTrail", "sourceChannel",
        "shareWithOrganization", "activeRunDelivery", "sourceConversationId",
        "attachmentIds", "draftAttachmentIds", "draftId", "draftOwnerId", "v3SchedulerRunId", "v3FencingToken", "v3InjectionId",
        "v3FreshProviderSession", "v3ActivationPrompt", "v3CommunicationEventId", "v3ModeratorChallengeScope",
      ]);
      const unknownMessageFields = Object.keys(candidate).filter((key) => !allowedMessageFields.has(key));
      if (unknownMessageFields.length) {
        return reply.code(400).send({ error: `unknown message field(s): ${unknownMessageFields.join(", ")}` });
      }
      for (const key of ["text", "idempotencyKey", "engine", "model", "effort", "speed", "sourceConversationId", "draftId", "draftOwnerId", "v3SchedulerRunId", "v3InjectionId", "v3ActivationPrompt", "v3CommunicationEventId"] as const) {
        if (candidate[key] !== undefined && typeof candidate[key] !== "string") {
          return reply.code(400).send({ error: `${key} must be a string` });
        }
      }
      if (candidate.agentMentionDepth !== undefined &&
          (!Number.isInteger(candidate.agentMentionDepth) || (candidate.agentMentionDepth as number) < 0)) {
        return reply.code(400).send({ error: "agentMentionDepth must be a non-negative integer" });
      }
      if (candidate.v3FencingToken !== undefined &&
          (!Number.isInteger(candidate.v3FencingToken) || (candidate.v3FencingToken as number) < 0)) {
        return reply.code(400).send({ error: "v3FencingToken must be a non-negative integer" });
      }
      for (const key of ["shareWithOrganization", "v3FreshProviderSession"] as const) {
        if (candidate[key] !== undefined && typeof candidate[key] !== "boolean") {
          return reply.code(400).send({ error: `${key} must be a boolean` });
        }
      }
      for (const key of ["agentMentionTrail", "attachmentIds", "draftAttachmentIds"] as const) {
        if (candidate[key] !== undefined &&
            (!Array.isArray(candidate[key]) || candidate[key].some((item) => typeof item !== "string"))) {
          return reply.code(400).send({ error: `${key} must be an array of strings` });
        }
      }
      if (candidate.sourceChannel !== undefined && candidate.sourceChannel !== "main") {
        return reply.code(400).send({ error: "sourceChannel must be main" });
      }
      if (candidate.activeRunDelivery !== undefined &&
          candidate.activeRunDelivery !== "steer" && candidate.activeRunDelivery !== "queue") {
        return reply.code(400).send({ error: "activeRunDelivery must be steer or queue" });
      }
      const agentId = request.params.id;
      const agent = store.getAgent(agentId);
      const projectId = agent?.projectId ?? store.getAgentProjectId(agentId);
      if (!projectId) return reply.code(404).send({ error: "agent not found" });
      // Historical delivery receipts must remain replayable after Chat/Agent deletion.
      // Resolve live Chat context only after the historical replay path below.
      let project = store.getProject(projectId);
      if (!project) return reply.code(404).send({ error: "project not found" });
      const explicitTask = candidate.assistantTask === true;
      if (candidate.assistantTask !== undefined && !explicitTask) return reply.code(400).send({error: "assistantTask must be true"});
      const text = request.body?.text?.trim() ?? "";
      const userMessageIdempotencyKey = request.body?.idempotencyKey?.trim();
      if (userMessageIdempotencyKey && userMessageIdempotencyKey.length > 200) {
        return reply.code(400).send({ error: "idempotencyKey must be 200 characters or fewer" });
      }
      if ((request.body.engine?.trim().length ?? 0) > 200) {
        return reply.code(400).send({ error: "engine must be 200 characters or fewer" });
      }
      const proposedCommunicationEventId = userMessageIdempotencyKey
        ? `user-message-${createHash("sha256").update(`${project.id}\0${agentId}\0${userMessageIdempotencyKey}`).digest("hex")}`
        : undefined;
      const requestFingerprint = proposedCommunicationEventId
        ? conversationDeliveryRequestFingerprint({
            version: 1,
            ...(explicitTask ? {assistantTask: true} : {}),
            agentId,
            text,
            idempotencyKey: userMessageIdempotencyKey,
            ...(request.body.engine?.trim()
              ? { engine: request.body.engine.trim() }
              : {}),
            model: request.body.model?.trim() ?? null,
            effort: request.body.effort?.trim() ?? null,
            speed: request.body.speed?.trim() ?? null,
            sourceChannel: request.body.sourceChannel ?? null,
            sourceConversationId: request.body.sourceConversationId ?? null,
            shareWithOrganization: request.body.shareWithOrganization === true,
            activeRunDelivery: request.body.activeRunDelivery ?? "steer",
            attachmentIds: request.body.attachmentIds ?? [],
            draftAttachmentIds: request.body.draftAttachmentIds ?? [],
            draftId: request.body.draftId ?? null,
            draftOwnerId: request.body.draftOwnerId ?? null,
            agentMentionDepth: request.body.agentMentionDepth ?? 0,
            agentMentionTrail: request.body.agentMentionTrail ?? [],
          })
        : undefined;
      const carriesSchedulerIdentity = [
        candidate.v3SchedulerRunId,
        candidate.v3FencingToken,
        candidate.v3InjectionId,
        candidate.v3FreshProviderSession,
        candidate.v3ActivationPrompt,
        candidate.v3ModeratorChallengeScope,
        candidate.v3CommunicationEventId,
      ].some((value) => value !== undefined);
      const savedUserRuntime = () => !carriesSchedulerIdentity && proposedCommunicationEventId
        ? coordinationV3.runtimeCommunication(`dispatch:${proposedCommunicationEventId}:${agentId}`)
        : undefined;
      const replayUserSubmission = async (existingUserRuntime: NonNullable<ReturnType<typeof savedUserRuntime>>) => {
        const existingPayload = existingUserRuntime.payload as {
          requestFingerprint?: unknown;
          assistantAssignment?: string;
          assistantInterpretation?: boolean;
          communication?: CommunicationEvent;
        } | undefined;
        if (!existingPayload?.requestFingerprint || existingPayload.requestFingerprint !== requestFingerprint) {
          return reply.code(409).send({ error: "runtime communication ID collision" });
        }
        const activationId = existingUserRuntime.activations
          ?.find((activation) => activation.agentId === agentId)?.id;
        const replayConversationId = existingPayload.communication?.conversationId ?? agent?.conversationId;
        if (existingPayload.assistantAssignment === agentId && proposedCommunicationEventId && replayConversationId) {
          const id = runContext.assistantTaskStore()?.taskForSource({
            projectId, agentId, conversationId: replayConversationId,
          }, proposedCommunicationEventId);
          const assignment = id && (!existingPayload.assistantInterpretation || runContext.assistantTaskStore()?.composerAssignment({
            projectId, agentId, communicationEventId: proposedCommunicationEventId,
          }));
          if (id && assignment) return reply.code(202).send({queued: false, communicationEventId: proposedCommunicationEventId, assistantTask: {id}, replayed: true});
          if (!existingPayload.assistantInterpretation) return reply.code(409).send({error: "Saved Assistant task is unavailable"});
        }
        const canonicalActivation = activationId
          ? coordinationV3.activation(activationId, projectId)
          : undefined;
        const settledReplay = canonicalActivation &&
          canonicalActivation.state !== "pending" &&
          canonicalActivation.state !== "retry_pending"
          ? {
              queued: false as const,
              settled: true as const,
              replayed: true as const,
              deliveryId: canonicalActivation.id,
              deliveryState: canonicalActivation.state === "failed" ||
                canonicalActivation.state === "outcome_unknown" ||
                canonicalActivation.state === "cancelled"
                ? canonicalActivation.state
                : "delivered" as const,
              communicationEventId: proposedCommunicationEventId,
            }
          : undefined;
        const releaseReplayLease = replayConversationId
          ? leaseConversationDelivery(
              conversationDeliveryLeases,
              agentDeliveryLeases,
              replayConversationId,
              [agentId],
            )
          : leaseAgentDelivery(agentDeliveryLeases, [agentId]);
        try {
          await reconcileRuntimeCommunicationProjections({
            projectId,
            communicationEventId: proposedCommunicationEventId,
          });
          if (settledReplay) return settledReplay;
          let position: number | undefined;
          try {
            const pending = coordinationV3.pendingActivations(projectId)
              .filter((activation) => activation.agentId === agentId);
            const index = pending.findIndex((activation) => activation.id === activationId);
            if (index >= 0) position = index + 1;
          } catch { /* queue position remains a repairable projection */ }
          return reply.code(202).send({
            queued: true,
            ...(position !== undefined ? { position } : {}),
            ...(activationId ? { deliveryId: activationId } : {}),
            communicationEventId: proposedCommunicationEventId,
            ...((position === undefined || !activationId)
              ? { committed: true, recovering: true }
              : {}),
          });
        } catch {
          if (settledReplay) return reply.code(202).send({
            ...settledReplay,
            committed: true,
            recovering: true,
          });
          return reply.code(202).send({
            queued: true,
            ...(activationId ? { deliveryId: activationId } : {}),
            communicationEventId: proposedCommunicationEventId,
            committed: true,
            recovering: true,
          });
        } finally {
          releaseReplayLease();
        }
      };
      const existingUserRuntime = savedUserRuntime();
      if (existingUserRuntime) return replayUserSubmission(existingUserRuntime);
      if (!agent) return reply.code(404).send({ error: "agent not found" });
      if (deletingAgentIds.has(request.params.id)) {
        return reply.code(404).send({ error: "agent not found" });
      }
      if (deletingProjectIds.has(project.id)) {
        return reply.code(409).send({ error: "Project deletion is already in progress" });
      }
      if (chatArchiveBlocksAgent(store.sqlite, agentId)) return reply.code(409).send({ error: "Restore the Chat before starting work" });
      const agentConversation = agent.conversationId
        ? store.getConversation(agent.conversationId)
        : undefined;
      if (agent.conversationId && (!agentConversation ||
          conversationDeletionInProgress(agent.conversationId))) {
        return reply.code(409).send({ error: "Agent Chat is unavailable; retry safely" });
      }
      const chatContext = store.getChatContext(agent.conversationId);
      if (!chatContext || chatContext.id !== projectId) {
        return reply.code(409).send({ error: "Agent Chat context is unavailable; retry safely" });
      }
      // Defaults, capability discovery and workspace checks must use the same
      // owner as run preparation, including queued and scheduler dispatches.
      project = chatContext;
      const internalV3Dispatch = typeof request.headers["x-ponderosa-v3-dispatch"] === "string" &&
        secretEqual(request.headers["x-ponderosa-v3-dispatch"], v3DispatchKey);
      if (assetReconciliationInProgress(agent.id)) {
        const { v3SchedulerRunId, v3FencingToken, v3InjectionId } = request.body;
        if (internalV3Dispatch && v3SchedulerRunId && v3FencingToken !== undefined && v3InjectionId) {
          const returned = coordinationV3.deferAssetMaintenanceRun({
            runId:v3SchedulerRunId, fencingToken:v3FencingToken, injectionId:v3InjectionId,
            workerId:coordinationV3WorkerId, agentId:agent.id, projectId:project.id,
          });
          if (returned.disposition === "returned") onAssetMaintenanceWait(agent.id, project.id, returned.activationIds);
          if (returned.disposition !== "unsafe") {
            return reply.code(409).send({code:"asset_maintenance_wait", disposition:returned.disposition});
          }
        }
        return reply.code(409).send({ error: "Agent asset maintenance is in progress; retry safely" });
      }
      const assistantDirectInput = !internalV3Dispatch && !request.body.sourceChannel &&
        runContext.isAssistantChatAgent(agent.id, agent.conversationId);
      const tasks = assistantDirectInput ? runContext.assistantTaskStore() : undefined;
      const canSaveAssignment = tasks && userMessageIdempotencyKey &&
        !request.body.shareWithOrganization && request.body.activeRunDelivery !== "queue" &&
        !request.body.agentMentionDepth;
      if (explicitTask && !canSaveAssignment) {
        return reply.code(400).send({error: "Task intake requires a new, direct Assistant composer submission."});
      }
      if (explicitTask) {
        try {
          if (parseNativeTurnCommand(text)) return reply.code(400).send({error: "Native commands require the original Agent session."});
        } catch (error) {
          return reply.code(400).send({error: error instanceof Error ? error.message : "Invalid native action"});
        }
      }
      const requestedAttachmentIds = request.body?.attachmentIds ?? [];
      if (!Array.isArray(requestedAttachmentIds) ||
          requestedAttachmentIds.some((attachmentId) => typeof attachmentId !== "string" || !attachmentId) ||
          requestedAttachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE ||
          new Set(requestedAttachmentIds).size !== requestedAttachmentIds.length) {
        return reply.code(400).send({ error: `at most ${MAX_ATTACHMENTS_PER_MESSAGE} unique attachments are allowed` });
      }
      if (requestedAttachmentIds.some((attachmentId) =>
        attachmentDeletionInProgress(agent.id, attachmentId))) {
        return reply.code(409).send({ error: "Asset deletion is in progress; retry safely" });
      }
      const releaseAgentDelivery = agent.conversationId
        ? leaseConversationDelivery(
            conversationDeliveryLeases,
            agentDeliveryLeases,
            agent.conversationId,
            [agent.id],
          )
        : leaseAgentDelivery(agentDeliveryLeases, [agent.id]);
      try {
      const latestRun = store.getLatestRun(agent.id);
      // Saved Agent runtime settings are next-Run defaults. A message delivered
      // into an already-running Run must keep that Run's captured provider and
      // runtime selection, even if Settings changed while it was working.
      const activeRunSnapshot = !assistantDirectInput && latestRun?.status === "running" ? latestRun : undefined;
      const requestedEngineId = request.body.engine?.trim();
      const runtimeEngineId = activeRunSnapshot?.engine ?? requestedEngineId ?? agent.activeEngine;
      const engine = engines.get(runtimeEngineId);
      if (!engine) return reply.code(400).send({ error: "unknown engine" });
      const v3SchedulerRunId = request.body.v3SchedulerRunId;
      const v3FencingToken = request.body.v3FencingToken;
      const v3InjectionId = request.body.v3InjectionId;
      const v3FreshProviderSession = request.body.v3FreshProviderSession;
      const v3ActivationPrompt = request.body.v3ActivationPrompt;
      const v3CommunicationEventId = request.body.v3CommunicationEventId;
      if ((v3SchedulerRunId !== undefined || v3FencingToken !== undefined || v3InjectionId !== undefined ||
          v3FreshProviderSession !== undefined || v3ActivationPrompt !== undefined ||
          v3CommunicationEventId !== undefined || request.body.v3ModeratorChallengeScope !== undefined) && !internalV3Dispatch) {
        return reply.code(403).send({ error: "V3 scheduler identity is server-controlled" });
      }
      if (internalV3Dispatch && (!v3SchedulerRunId || !Number.isSafeInteger(v3FencingToken) || !v3InjectionId ||
          typeof v3FreshProviderSession !== "boolean" || !v3ActivationPrompt)) {
        return reply.code(400).send({ error: "V3 scheduler run, fencing token, injection ID, and provider-session disposition are required" });
      }
      const sourceConversationId = request.body.sourceConversationId;
      if (sourceConversationId !== undefined && agent.conversationId !== sourceConversationId) {
        return reply.code(400).send({ error: "conversation does not belong to agent" });
      }
      if (request.body.sourceChannel === "main" && sourceConversationId) {
        const sourceMaster = store.getConversation(sourceConversationId);
        if (!sourceMaster) {
          return reply.code(400).send({ error: "unavailable conversations cannot route new turns" });
        }
      }
      const shareWithOrganization = request.body.shareWithOrganization === true;
      if (shareWithOrganization && (request.body.sourceChannel !== "main" || !sourceConversationId)) {
        return reply.code(400).send({ error: "shared turns must originate from a Conversation" });
      }
      const mentionDepth = request.body.agentMentionDepth;
      if (
        mentionDepth !== undefined &&
        (!Number.isInteger(mentionDepth) || mentionDepth < 0 || mentionDepth > MAX_AGENT_MENTION_REPLAY_WINDOW)
      ) {
        return reply.code(400).send({ error: "agentMentionDepth must be an integer from 0 to 64" });
      }
      const mentionTrail = request.body.agentMentionTrail ?? [];
      if (
        !Array.isArray(mentionTrail) ||
        mentionTrail.length > MAX_AGENT_MENTION_REPLAY_WINDOW ||
        mentionTrail.some((fingerprint) => typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) ||
        mentionTrail.length !== (mentionDepth ?? 0)
      ) {
        return reply.code(400).send({
          error: "agentMentionTrail must contain one relay fingerprint for each agentMentionDepth step",
        });
      }
      if (internalV3Dispatch && Buffer.byteLength(text, "utf8") > MAX_INTERNAL_DISPATCH_UTF8_BYTES) {
        return reply.code(400).send({ error: "internal dispatch text exceeds the 256 KiB limit" });
      }
      if (!internalV3Dispatch && Buffer.byteLength(text, "utf8") > LONG_TEXT_MAX_UTF8_BYTES) {
        return reply.code(413).send({ error: "text exceeds the 8 MiB limit" });
      }
      const stagedDraftIds = request.body?.draftAttachmentIds ?? [];
      const stagedDraftOwner = drafts.normalizedOwner(request.body?.draftOwnerId);
      const stagedDraftSurface = request.body?.draftId;
      if (!Array.isArray(stagedDraftIds) || stagedDraftIds.length > MAX_ATTACHMENTS_PER_MESSAGE || new Set(stagedDraftIds).size !== stagedDraftIds.length) {
        return reply.code(400).send({ error: `at most ${MAX_ATTACHMENTS_PER_MESSAGE} unique draft attachments are allowed` });
      }
      if (requestedAttachmentIds.length + stagedDraftIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        return reply.code(400).send({ error: `at most ${MAX_ATTACHMENTS_PER_MESSAGE} unique attachments are allowed` });
      }
      if (stagedDraftIds.length && (
        !stagedDraftOwner ||
        stagedDraftSurface !== `agent:${agent.id}` ||
        !drafts.validId(stagedDraftSurface)
      )) {
        return reply.code(400).send({
          error: "draft attachments must belong to this Agent's draft surface and owner",
        });
      }
      if (!text && requestedAttachmentIds.length === 0 && stagedDraftIds.length === 0) {
        return reply.code(400).send({ error: "text or an attachment is required" });
      }
      if (internalV3Dispatch) {
        const workspaceIssue = await reconcileProjectWorkspace(project, agent);
        if (workspaceIssue) {
          return reply.code(422).send({
            code: "project_workspace_unavailable",
            error: workspaceIssue,
          });
        }
      }
      let activeRunDelivery = request.body?.activeRunDelivery ?? "steer";
      if (activeRunDelivery !== "steer" && activeRunDelivery !== "queue") {
        return reply.code(400).send({ error: "activeRunDelivery must be steer or queue" });
      }
      // Exact Decision and task feedback routes own continuation authority.
      if (assistantDirectInput) activeRunDelivery = "queue";
      const projectModelOptions = cachedModelOptions(engine.adapter, project.id);
      const recovered = concreteRuntimeSelection(engine.adapter, [
        activeRunSnapshot
          ? { model: activeRunSnapshot.model, effort: activeRunSnapshot.effort }
          : {
              model: agent.model ?? agent.presetSnapshot?.model,
              effort: agent.effort ?? agent.presetSnapshot?.effort,
            },
        project.defaultEngine === runtimeEngineId ? { model: project.defaultModel, effort: project.defaultEffort } : undefined,
        workspace.getPreferences().engineDefaults?.[runtimeEngineId],
      ], projectModelOptions);
      // Blank overrides inherit the Agent selection, including in already queued work.
      const requestedModel = request.body.model?.trim() || undefined;
      const hasModelOverride = !activeRunSnapshot && requestedModel !== undefined;
      if (hasModelOverride) {
        const modelError = runtimeSelectionError(engine.adapter, requestedModel, undefined, projectModelOptions);
        if (modelError) return reply.code(400).send({ error: modelError });
      }
      // A saved Agent selection is a pin, even if a newer inventory omits it.
      // Let the provider explain its rejection; never silently route this work
      // to another model when discovery refreshes.
      const effectiveModel = hasModelOverride ? requestedModel
        : activeRunSnapshot?.model ?? agent.model ?? agent.presetSnapshot?.model ?? recovered.model;
      const requestedEffort = request.body.effort?.trim() || undefined;
      const hasEffortOverride = !activeRunSnapshot && request.body.effort !== undefined &&
        (!assistantDirectInput || requestedEffort !== undefined);
      if (hasEffortOverride) {
        const effortError = runtimeSelectionError(engine.adapter, effectiveModel, requestedEffort, projectModelOptions);
        if (effortError) return reply.code(400).send({ error: effortError });
      }
      const effectiveEffort = hasEffortOverride
        ? requestedEffort
        : hasModelOverride
          ? concreteRuntimeSelection(engine.adapter, [{ model: effectiveModel }, workspace.getPreferences().engineDefaults?.[runtimeEngineId]], projectModelOptions).effort
          : effectiveModel && projectModelOptions && !projectModelOptions.some(model => model.id === effectiveModel)
            ? activeRunSnapshot?.effort ?? agent.effort ?? agent.presetSnapshot?.effort
            : normalizedRuntimeSelection(engine.adapter, effectiveModel,
                activeRunSnapshot?.effort ?? agent.effort ?? agent.presetSnapshot?.effort ?? recovered.effort,
                projectModelOptions).effort;
      const hasSpeedOverride =
        !activeRunSnapshot && request.body.speed !== undefined;
      const requestedSpeed = request.body.speed?.trim() || undefined;
      if (hasSpeedOverride) {
        const speedError = runtimeSpeedSelectionError(
          engine.adapter,
          effectiveModel,
          requestedSpeed,
          projectModelOptions,
        );
        if (speedError) return reply.code(400).send({ error: speedError });
      }
      const effectiveSpeed =
        hasSpeedOverride && requestedSpeed ? requestedSpeed : "standard";
      const providerSlash = !internalV3Dispatch ? /^\/([\p{L}\p{N}_:-]+)(?:\s|$)/u.exec(text) : undefined;
      if (providerSlash) {
        const runtimeSession = activeRuns.get(agent.id)?.runtimeSession ?? reusableRuntime(agent.id)?.session;
        let catalog: EngineCapabilities;
        try {
          const rawCapabilities = await Promise.resolve(runtimeSession?.capabilities
            ? runtimeSession.capabilities()
            : engine.adapter.capabilities
              ? discoverEngineCapabilities(project.id, project.hostPath, engine.adapter, effectiveModel, false)
              : { steering: false, persistentSessions: false, commands: [], mcpServers: [], composerCapabilities: [] });
          catalog = projectProviderCapabilities(rawCapabilities);
        } catch (error) {
          throw error instanceof ProviderAdapterBoundaryError
            ? error
            : new ProviderAdapterBoundaryError(
                engine.adapter.id,
                "read runtime capabilities",
                error,
              );
        }
        const discovered = catalog.commands.find((candidate) => candidate.name === providerSlash[1]);
        const command = discovered && acceptedGoalResumeCommand(discovered,
          runtimeEngineId === "codex" && agent.activeEngine === runtimeEngineId && Boolean(store.resumeSessionState(agent.id)?.sessionId));
        if (!command || command.status !== "available") {
          return reply.code(409).send({
            error: command?.unavailableReason ?? `the active provider does not expose /${providerSlash[1]}`,
            catalogVersion: catalog.catalogVersion,
          });
        }
        if (command.invocation !== "prompt") {
          return reply.code(409).send({ error: `/${command.name} must be invoked through its structured provider action` });
        }
      }
      if (!internalV3Dispatch) {
        try {
          const action = parseNativeTurnCommand(text);
          if (action && !engine.adapter.nativeTurnActions?.includes(action.kind)) return reply.code(409).send({ error: "This provider does not implement the selected native action" });
          // Native work must remain next-Run work even if another Run starts
          // between human intake and scheduler delivery.
          if (action) activeRunDelivery = "queue";
        } catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : "Invalid native action" }); }
      }
      const promotedDraftAssets: AssetDto[] = [];
      try {
        for (const draftAttachmentId of stagedDraftIds) {
          const attachment = await drafts.prepared(
            stagedDraftSurface!,
            stagedDraftOwner!,
            draftAttachmentId,
          );
          if (!attachment) throw new AssetError(404, "draft attachment is missing or belongs to another draft");
          promotedDraftAssets.push(await assets.stage({
            projectId: agent.projectId,
            agentId: agent.id,
            body: attachment.body,
            prepared: attachment.prepared,
          }));
        }
      } catch (error) {
        await Promise.allSettled(promotedDraftAssets.map((attachment) => assets.remove(agent.projectId, agent.id, attachment.id)));
        if (error instanceof AssetError) return reply.code(error.statusCode).send({ error: error.message });
        throw error;
      }
      let promotedDraftAssetsCommitted = false;
      try {
      const attachmentIds = [...requestedAttachmentIds, ...promotedDraftAssets.map((item) => item.id)];
      if (new Set(attachmentIds).size !== attachmentIds.length) {
        return reply.code(400).send({ error: `at most ${MAX_ATTACHMENTS_PER_MESSAGE} unique attachments are allowed` });
      }
      if (attachmentIds.some((attachmentId) =>
        attachmentDeletionInProgress(agent.id, attachmentId))) {
        return reply.code(409).send({ error: "Asset deletion is in progress; retry safely" });
      }
      const attached = (await Promise.all(attachmentIds.map((id) => assetMetadata(agent.id, id))));
      if (attached.some((item) => !item || item.agentId !== agent.id)) return reply.code(404).send({ error: "asset not found" });
      const messageAttachments = (attached as NonNullable<(typeof attached)[number]>[]).map(({ projectId: _projectId, originalFile: _originalFile, previewFile: _previewFile, associatedAt: _associatedAt, ...item }) => ({ ...item, state: "associated" as const })) as AssetDto[];
      if (messageAttachments.reduce((sum, item) => sum + item.size, 0) > ASSET_LIMITS.maxMessageBytes) return reply.code(413).send({ error: "message asset quota exceeded" });
      if (!text && messageAttachments.length === 0) return reply.code(400).send({ error: "text or an attachment is required" });
      const directMessageConversationId = sourceConversationId ?? agent.conversationId;
      const communicationEventIdentity = internalV3Dispatch
        ? undefined
        : proposedCommunicationEventId ?? randomUUID();
      const committedUserRuntime = communicationEventIdentity
        ? coordinationV3.runtimeCommunication(`dispatch:${communicationEventIdentity}:${agent.id}`)
        : undefined;
      const communicationCreatedAt = committedUserRuntime?.createdAt ?? new Date().toISOString();
      let userTextArtifact: PreparedCommunicationArtifact | undefined;
      let publishedText = text;
      let userDocument: CommunicationEvent["document"];
      if (communicationEventIdentity) {
        try {
          const prepared = await prepareUserCommunicationText({
            projectId: project.id, communicationId: communicationEventIdentity, text, createdAt: communicationCreatedAt,
          });
          publishedText = prepared.publishedText;
          userTextArtifact = prepared.artifact;
          userDocument = prepared.document;
        } catch (error) {
          const status = error instanceof AssetError ? error.statusCode : 409;
          return reply.code(status).send({ error: error instanceof Error ? error.message : "long-text artifact staging failed" });
        }
      }
      const proposedCommunication: CommunicationEvent | undefined = internalV3Dispatch
        ? undefined
        : shareWithOrganization ? {
            eventId: communicationEventIdentity!, schemaVersion: 2, projectId: project.id, conversationId: sourceConversationId!,
            sender: { kind: "user", userId: "local-operator" }, intent: "broadcast",
            audience: { kind: "organization", organizationId: project.id }, text: publishedText,
            ...(messageAttachments.length ? { attachments: messageAttachments } : {}),
            ...(userDocument ? { document: userDocument } : {}),
            createdAt: communicationCreatedAt,
            ...(userMessageIdempotencyKey ? { idempotencyKey: `user-message:${agent.id}:${userMessageIdempotencyKey}` } : {}),
          } : {
            eventId: communicationEventIdentity!, schemaVersion: 2, projectId: project.id,
            ...((sourceConversationId ?? agent.conversationId) ? { conversationId: sourceConversationId ?? agent.conversationId } : {}),
            sender: { kind: "user", userId: "local-operator" }, intent: "user_dm",
            audience: { kind: "user_agent", userId: "local-operator", agentId: agent.id }, text: publishedText,
            ...(messageAttachments.length ? { attachments: messageAttachments } : {}),
            ...(userDocument ? { document: userDocument } : {}),
            createdAt: communicationCreatedAt,
            ...(userMessageIdempotencyKey ? { idempotencyKey: `user-message:${agent.id}:${userMessageIdempotencyKey}` } : {}),
          };
      // Preparation can overlap a retry or a Run transition. Choose the lane
      // at intake, and let a prior receipt win before either lane writes.
      const concurrentReceipt = savedUserRuntime();
      if (concurrentReceipt) return replayUserSubmission(concurrentReceipt);
      const intendedCommunicationEventId = proposedCommunication?.eventId;
      const assignmentSource = !explicitTask && canSaveAssignment && !providerSlash && text && !userDocument &&
        Buffer.byteLength(text) <= assistantIntakeTextLimit &&
        runContext.assistantAssignmentWait(runtimeEngineId, agent.id) !== "access";
      const intakeEligible = assignmentSource && engine.adapter.interpretAssistantIntake;
      const activeIntakeRun = intakeEligible ? coordinationV3.activeAgentRun(agent.id) : undefined;
      const intakeRun = activeIntakeRun && Date.parse(activeIntakeRun.leaseExpiresAt) > Date.now() &&
        coordinationV3.ownsRun(activeIntakeRun.id, activeIntakeRun.fencingToken, coordinationV3WorkerId)
        ? activeIntakeRun : undefined;
      const idleIntake = Boolean(intakeEligible && !activeIntakeRun && !messageAttachments.length);
      // A declined, isolated or timed-out classification still reaches the normal
      // Assistant with its original authority to commit an exact handoff.
      const foregroundHandoff = assignmentSource && !messageAttachments.length;
      const separateTask = canSaveAssignment && explicitTask;
      const assignmentWait = separateTask ? runContext.assistantAssignmentWait(runtimeEngineId, agent.id) : undefined;
      if (explicitTask && assignmentWait === "access") {
        return reply.code(403).send({error: "Assistant assignment access is restricted."});
      }
      if (separateTask && assignmentWait !== "access" && tasks && proposedCommunication && directMessageConversationId) {
        const owner = {projectId: project.id, conversationId: directMessageConversationId, agentId: agent.id};
        const dispatch = {
          text: publishedText,
          engine: runtimeEngineId, model: effectiveModel, effort: effectiveEffort, speed: effectiveSpeed,
          conversationAttachmentIds: attachmentIds,
          recipients: [{agentId: agent.id, attachments: messageAttachments.map(({id,name,mediaType,size}) => ({id,name,mediaType,size}))}],
        };
        let taskId: string;
        try {
          taskId = store.sqlite.transaction(() => {
            const runtimeId = `dispatch:${proposedCommunication.eventId}:${agent.id}`;
            coordinationV3.recordRuntimeCommunication({
              id: runtimeId, projectId: project.id, sender: proposedCommunication.sender,
              audience: proposedCommunication.audience, intent: proposedCommunication.intent,
              scopeKey: `conversation:${directMessageConversationId}`,
              payload: {communication: proposedCommunication, requestFingerprint, assistantAssignment: agent.id, dispatch},
              ...(userTextArtifact ? {artifacts: [runtimeArtifactMetadata(userTextArtifact)]} : {}),
            });
            return tasks.create(owner, {
              communicationEventId: proposedCommunication.eventId,
              outcome: Buffer.byteLength(text) <= 4096 && text ? text : text ? "Complete the attached user assignment." : "Review the attached files.",
              acceptanceCriteria: ["Complete the assignment and report the result."],
            }).id;
          }).immediate();
          promotedDraftAssetsCommitted = true;
        } catch (error) {
          return reply.code(409).send({error: error instanceof Error ? error.message : "Assistant task intake failed"});
        }
        try {
          await reconcileRuntimeCommunicationProjections({projectId: project.id, communicationEventId: proposedCommunication.eventId});
        } catch { /* The durable intake and exact task receipt remain available. */ }
        notifyScheduler();
        return reply.code(202).send({
          queued: false, communicationEventId: proposedCommunication.eventId,
          assistantTask: {id: taskId, ...(assignmentWait ? {wait: assignmentWait} : {})},
        });
      }
      let v3Intake: ReturnType<CoordinationV3Store["recordRuntimeCommunication"]> | undefined;
      if (!internalV3Dispatch && intendedCommunicationEventId && proposedCommunication) {
        try {
          v3Intake = new ModeratorFollowups(store,coordinationV3).recordOperatorInstruction(proposedCommunication,()=>coordinationV3.recordRuntimeCommunication({
            id: `dispatch:${intendedCommunicationEventId}:${agent.id}`,
            projectId: project.id,
            sender: proposedCommunication.sender,
            intent: proposedCommunication.intent,
            audience: proposedCommunication.audience,
            payload: {
              communication: proposedCommunication,
              ...(requestFingerprint && !committedUserRuntime ? { requestFingerprint } : {}),
              ...(assistantDirectInput ? {assistantForegroundInput:true} : {}),
              ...(intakeRun || idleIntake || foregroundHandoff ? {assistantInterpretation:true, assistantAssignment:agent.id} : {}),
              ...(foregroundHandoff ? {assistantForegroundSelection:{
                engine:runtimeEngineId, model:effectiveModel, effort:effectiveEffort, speed:effectiveSpeed,
              }} : {}),
              ...(intakeRun ? {assistantIntakeRun:{id:intakeRun.id, fence:intakeRun.fencingToken}} : {}),
              ...(idleIntake ? {assistantIdleSelection:{
                engine:runtimeEngineId, model:effectiveModel, effort:effectiveEffort, speed:effectiveSpeed,
              }} : {}),
              dispatch: {
                text: publishedText,
                ...(shareWithOrganization ? { conversationText: publishedText } : {}),
                conversationAttachmentIds: messageAttachments.map((attachment) => attachment.id),
                ...(userTextArtifact ? {
                  artifactId: userTextArtifact.id,
                  resultRef: `ponderosa://artifact/${userTextArtifact.id}`,
                } : {}),
                communicationEventId: intendedCommunicationEventId,
                sourceConversationId: sourceConversationId ?? null,
                sourceChannel: request.body.sourceChannel ?? null,
                shareWithOrganization,
                activeRunDelivery,
                attachments: messageAttachments.map((item) => ({
                  id: item.id, name: item.name, mediaType: item.mediaType, size: item.size,
                })),
                engine: intakeRun ? runtimeEngineId : request.body.engine ?? null,
                model: intakeRun ? effectiveModel : requestedModel ?? null,
                effort: intakeRun ? effectiveEffort : request.body.effort ?? null,
                speed: intakeRun ? effectiveSpeed : request.body.speed ?? null,
              },
            },
            ...(userTextArtifact ? { artifacts: [runtimeArtifactMetadata(userTextArtifact)] } : {}),
            activation: {
              agentId: agent.id,
              kind: "human_message",
              priority: request.body.activeRunDelivery === "steer" && activeRunDelivery === "steer" ? 120 : 100,
              dispatchPolicy: activeRunDelivery === "steer" ? "steer_or_run" : "next_run",
              promptClass: "human",
              ...(intakeRun ? {availableAt:new Date(Date.now() + assistantIntakeDeadlineMs).toISOString()} : {}),
            },
            now: assistantDirectInput ? new Date().toISOString() : proposedCommunication.createdAt,
          }));
        } catch (error) {
          return reply.code(409).send({ error: error instanceof Error ? error.message : "message intake failed" });
        }
      }
      const communicationEventId = internalV3Dispatch
        ? v3CommunicationEventId
        : proposedCommunication?.eventId;
      if (!internalV3Dispatch && proposedCommunication) {
        try {
          await reconcileRuntimeCommunicationProjections({
            projectId: proposedCommunication.projectId,
            communicationEventId: proposedCommunication.eventId,
          });
          promotedDraftAssetsCommitted = true;
        } catch {
          // SQLite now owns both the promoted assets and their communication.
          // Projection repair must still be able to read them after this request.
          promotedDraftAssetsCommitted = true;
          try {
            notifyScheduler();
            publishMessageDeliveryChanged(agent.id);
          } catch { /* the committed response remains recoverable */ }
          return reply.code(202).send({
            queued: true,
            deliveryId: v3Intake?.activationId,
            communicationEventId,
            committed: true,
            recovering: true,
          });
        }
      }
      let communication;
      try {
        communication = communicationEventId
          ? store.getCommunicationEvent(project.id, communicationEventId)
          : undefined;
      } catch {
        promotedDraftAssetsCommitted = true;
        try { notifyScheduler(); } catch { /* the committed response remains recoverable */ }
        return reply.code(202).send({
          queued: true,
          deliveryId: v3Intake?.activationId,
          communicationEventId,
          committed: true,
          recovering: true,
        });
      }
      const sharedCommunication = communication?.intent === "broadcast" ? communication : undefined;
      const sharedTaskTurn = Boolean(sharedCommunication && shareWithOrganization);
      const directUserTaskTurn = Boolean(
        communication?.intent === "user_dm" &&
        communication.sender.kind === "user" &&
        (communication.audience.kind === "user_agent"
          ? communication.audience.agentId === agent.id
          : communication.audience.kind === "user_agents" && communication.audience.agentIds.includes(agent.id)),
      );
      let sourceMasterMessage: ConversationMessageDto | undefined;
      try {
        sourceMasterMessage = communication && directMessageConversationId
          ? store.getProjectedConversationMessageById(
            directMessageConversationId, "main", communication.eventId,
          )
          : undefined;
      } catch {
        promotedDraftAssetsCommitted = true;
        try { notifyScheduler(); } catch { /* the committed response remains recoverable */ }
        return reply.code(202).send({
          queued: true,
          deliveryId: v3Intake?.activationId,
          communicationEventId,
          committed: true,
          recovering: true,
        });
      }
      const pendingTurn: PendingTurn = {
        text: publishedText,
        communicationEventId,
        model: requestedModel,
        effort: request.body.effort,
        speed: request.body.speed,
        agentMentionDepth: mentionDepth ?? 0,
        agentMentionTrail: mentionTrail,
        sourceChannel: request.body.sourceChannel === "main" ? "main" : undefined,
      };
      if (!internalV3Dispatch) {
        if (!v3Intake?.activationId) {
          promotedDraftAssetsCommitted = true;
          try { notifyScheduler(); } catch { /* the committed response remains recoverable */ }
          return reply.code(202).send({
            queued: true,
            communicationEventId,
            committed: true,
            recovering: true,
          });
        }
        promotedDraftAssetsCommitted = true;
        let position: number | undefined;
        let queuedMessage: import('@ponderosa/core').QueuedConversationMessageDto | undefined;
        try {
          const pendingForAgent = coordinationV3.pendingActivations(project.id)
            .filter((activation) => activation.agentId === agent.id);
          const pendingIndex = pendingForAgent.findIndex((activation) => activation.id === v3Intake.activationId);
          position = pendingIndex >= 0 ? pendingIndex + 1 : 1;
          const queued=pendingForAgent[pendingIndex];
          if(queued?.dispatchPolicy==='next_run'&&communication&&directMessageConversationId)queuedMessage={
            deliveryId:queued.id,messageId:communication.eventId,communicationEventId:communication.eventId,
            conversationId:directMessageConversationId,targetAgentId:agent.id,text:publishedText,position,createdAt:queued.createdAt,status:'queued',attachmentCount:messageAttachments.length,
          };
        } catch {
          // Queue position is a projection; omit it while repair catches up.
        }
        try {
          notifyScheduler();
          publishMessageDeliveryChanged(agent.id);
        } catch { /* the committed activation remains authoritative */ }
        return reply.code(202).send({
          queued: true,
          ...(position !== undefined ? { position } : {}),
          ...(queuedMessage?{queuedMessage}:{}),
          deliveryId: v3Intake.activationId,
          communicationEventId,
          ...(position === undefined ? { committed: true, recovering: true } : {}),
        });
      }
      const existingRun = activeRuns.get(agent.id);
      if (existingRun) {
        return reply.code(409).send({ error: "agent already has an active run", retryable: true });
      }

      const sourceActivations = internalV3Dispatch
        ? coordinationV3.activationPayloads(agent.id,
            coordinationV3.activationIdsForInjection(v3InjectionId!, v3SchedulerRunId!), v3SchedulerRunId)
        : [];
      const sourceIds = internalV3Dispatch
        ? sourceActivations.flatMap(({ payload }) => {
            const source = payload && typeof payload === "object"
              ? (payload as { communication?: { eventId?: unknown } }).communication : undefined;
            return typeof source?.eventId === "string" ? [source.eventId] : [];
          })
        : communicationEventId ? [communicationEventId] : [];
      let nativeAction: import("@ponderosa/core").NativeTurnAction | undefined;
      try {
        nativeAction = selectNativeCommand({
          projectId: project.id, agentId: agent.id, conversationId: agent.conversationId,
          communicationIds: sourceIds,
          read: id => store.getCommunicationEvent(project.id, id),
          documentText: event => {
            const found = event.document && runContext.authoritativeCommunicationDocument(project.id, event.document.id);
            return found && found.event.eventId === event.eventId ? found.document.content : undefined;
          },
        });
      } catch (error) {
        return reply.code(422).send({ error: error instanceof Error ? error.message : "Invalid canonical native command" });
      }
      if ((nativeAction?.kind === "review" || nativeAction?.kind === "goal-resume" || nativeAction?.kind === "goal-create") && sourceActivations.length > 1) {
        return reply.code(422).send({ error: "This native action cannot consume coalesced sources; submit it as a separate Run" });
      }
      if (nativeAction && !engine.adapter.nativeTurnActions?.includes(nativeAction.kind)) {
        return reply.code(422).send({ error: "Native action is unsupported by the selected provider" });
      }

      const agentMessageUrl = agentMessageEndpoint(request, opts.agentBaseUrl);
      const contractContext = { app, opts, store, workspace, coordinationV3, engineAuthStatuses: runContext.engineAuthStatuses };
      const returnContractClaim = (error: PromptContractAdmissionChanged) => {
        const returned = returnSettingsContractClaim(contractContext, {
          projectId: agent.projectId, agentId: agent.id, runId: v3SchedulerRunId!, fencingToken: v3FencingToken!,
        });
        publishCoordinationV3Changed(agent.id);
        notifyScheduler();
        return returned
          ? { error: error.message, queued: true, claimReturned: true }
          : { error: "The scheduler claim changed during preparation.", claimOwnershipChanged: true };
      };
      const primaryActivation = sourceActivations[0];
      const preflightSession = internalV3Dispatch && primaryActivation &&
        !primaryActivation.kind.startsWith("context_rollover_") ? store.resumeSessionState(agent.id)?.sessionId : undefined;
      const readPreflightContract = preflightSession && primaryActivation ?
        () => transitionFingerprint(contractContext, agent.projectId, agent.id, primaryActivation.id) : undefined;
      const preflightContract = readPreflightContract?.();
      let preparedRun: Awaited<ReturnType<typeof prepareAgentRun>>;
      try { preparedRun = await prepareAgentRun(runContext, {
        agent,
        project,
        runtimeEngineId,
        engine,
        memory:localMemoryFor(app),
        text,
        internalV3Dispatch,
        v3SchedulerRunId,
        v3FencingToken,
        v3InjectionId,
        v3FreshProviderSession,
        v3ActivationPrompt,
        moderatorChallengeScope:request.body.v3ModeratorChallengeScope,
        effectiveModel,
        effectiveEffort,
        effectiveSpeed,
        messageAttachments,
        sourceConversationId,
        communicationEventId,
        communication,
        sharedCommunication,
        sharedTaskTurn,
        sourceMasterMessage,
        pendingTurn,
        requestedSourceChannel: request.body.sourceChannel,
      }); } catch(error) {
        if(error instanceof PromptContractAdmissionChanged && internalV3Dispatch && v3SchedulerRunId && v3FencingToken!==undefined) {
          return reply.code(409).send(returnContractClaim(error));
        }
        throw error;
      }
      const {
        routingConversationId,
        sourceChannel,
        runId,
        controller,
        reusablePersistentRuntime,
        messageCapability,
        resumeSessionId,
        continuationHandoff,
        mode,
        seedHistory,
        cursorChannel,
        cursorConversationId,
        cursorModel,
        previousCursor,
        incremental,
        roomMessages,
        roomCanonicalTipId,
        previousBroadcastCursor,
        broadcastIncremental,
        initialBroadcastContext,
        broadcastCanonicalTipId,
        roomDeltaOmitted,
        broadcastDeltaOmitted,
        routingHash,
        policySnapshotHash,
        systemPrompt,
        runtimeSessionContractHash: effectiveRuntimeSessionContractHash,
        retainedVerifiedContext,
        assertOrdinaryResumeCurrent: preparedOrdinaryResumeCheck,
        assertUncertainSteeringHistoryCurrent,
        codexAccountBoundary,
        assertRetainedContextPolicy,
        assertIndependentWorkflowRefresh,
        assertBrowserRefresh,
        memoryRefreshSession,
        assertSettingsTransitionPolicy,
        validateSettingsTransitionSources,
        workingCopy,
        availableRuntimeTools,
        capabilityRestrictions,
        connectedToolApprovals,
        availableRuntimeToolNames,
        assistantSpeakerAtPreparation,
        replayingExactProviderPacket,
        historyRetrievalBoundary,
        importedHistoryArchiveVersion,
        historyRetrievalFrozenExclusions,
        prompt,
        freshPrompt,
        providerSessionDisposition,
        exactProviderInput,
        freshExactProviderInput,
        activationWakeCause,
        providerInputManifest,
        freshProviderInputManifest,
        manifestArtifactIds,
        pendingCommunicationV4NextRunDeliveryIds,
        assertAssistantAssignmentCurrent,
        inputFiles,
        runtimeAttachmentDirectory,
        runtimeAttachmentCleanupAfterRun,
      } = preparedRun;

      if (nativeAction && memoryRefreshSession) {
        const response = returnContractClaim(new PromptContractAdmissionChanged(
          "A native command cannot reopen the retired memory context. Continue with an ordinary Assistant message.",
        ));
        if (runtimeAttachmentCleanupAfterRun) await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        return reply.code(409).send(response);
      }
      if (nativeAction) {
        if ((nativeAction.kind === "goal-resume" || nativeAction.kind === "goal-create") && inputFiles.length) throw new Error("Native goals do not accept attached files; submit them separately.");
        if (!engine.adapter.nativeTurnActions?.includes(nativeAction.kind)) throw new Error("Native action is unsupported by the selected provider");
        if ((nativeAction.kind === "review" || nativeAction.kind === "goal-resume") && !resumeSessionId) throw new Error("This native action requires this Agent’s accepted retained session");
        if (providerInputManifest.schemaVersion !== 3 || freshProviderInputManifest.schemaVersion !== 3) throw new Error("Native action requires an exact structured input manifest");
        providerInputManifest.nativeAction = nativeAction;
        freshProviderInputManifest.nativeAction = nativeAction;
      }

      // Check deletion before attachment promotion as well as at the final
      // synchronous claim boundary below.
      if (deletingAgentIds.has(agent.id) || !store.getAgent(agent.id)) {
        if (runtimeAttachmentCleanupAfterRun) {
          await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        }
        return reply.code(404).send({ error: "agent not found" });
      }
      let durableClaim: { generation: number };
      // Finish asynchronous preparation before the final admission/claim
      // boundary. A disabled provider must hold the exact work, not consume a
      // failure retry or launch a session after the operator switch changed.
      try {
        await assets.associate(agent.projectId, agent.id, attachmentIds);
        promotedDraftAssetsCommitted = true;
      } catch (error) {
        coordinationV3.failRun({ runId, fencingToken: v3FencingToken!, workerId: coordinationV3WorkerId, sameRunResumable: false, retryDelayMs: 0 });
        if (runtimeAttachmentCleanupAfterRun) await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        throw error;
      }
      // No await between these final checks and the durable claim. Preparation
      // may have yielded while deletion or a working-folder change began.
      if (deletingAgentIds.has(agent.id) || !store.getAgent(agent.id)) {
        if (runtimeAttachmentCleanupAfterRun) await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        return reply.code(404).send({ error: "agent not found" });
      }
      try {
        workingCopies.assertRunAdmission(agent.id, workingCopy);
      } catch (error) {
        try {
          coordinationV3.failRun({ runId, fencingToken: v3FencingToken!, workerId: coordinationV3WorkerId, sameRunResumable: false, retryDelayMs: 0 });
        } catch { /* ownership may already have changed */ }
        if (runtimeAttachmentCleanupAfterRun) await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        return reply.code(409).send({ error: error instanceof Error ? error.message : "working folder changed; retry safely", retryable: true });
      }
      const resourceHeld = await runContext.resourceAdmissionHeld?.() === true;
      // Preparation can yield across shutdown. No provider or Run authority
      // may be claimed after the server starts closing; keep the work queued.
      if (isClosed()) {
        coordinationV3.deferUninjectedRun(runId, v3FencingToken!);
        if (runtimeAttachmentCleanupAfterRun) await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        return reply.code(409).send({ error: "Server is shutting down; work remains queued", queued: true, claimReturned: true });
      }
      const branchHeld = branchAdmissionHoldsRun(store.sqlite, runId);
      if (branchHeld || resourceHeld || !runContext.providerEnabled(runtimeEngineId)) {
        coordinationV3.deferUninjectedRun(runId, v3FencingToken!);
        if (runtimeAttachmentCleanupAfterRun) await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        publishCoordinationV3Changed(agent.id);
        if (branchHeld) return reply.code(409).send({ error: "Branch admission is held by the host", queued: true, claimReturned: true });
        if (resourceHeld) return reply.code(409).send({ error: "Waiting for host resource headroom", code: "host_resource_pressure", queued: true, claimReturned: true });
        const error = new ProviderDisabledError(runtimeEngineId);
        return reply.code(409).send({ error: error.message, code: error.code, engineId: error.engineId, queued: true, claimReturned: true });
      }
      if (internalV3Dispatch && runContext.moderatorDispatchBlocked &&
          sourceActivations.some(({payload})=>typeof (payload as {moderatorFollowupId?: unknown}|undefined)?.moderatorFollowupId === "string") &&
          new ModeratorFollowups(store,coordinationV3).deferProviderBlockedRun(runId,v3FencingToken!,plan=>
            runContext.moderatorDispatchBlocked!(plan.moderator_id,plan.respondent_id))) {
        if (runtimeAttachmentCleanupAfterRun) await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        publishCoordinationV3Changed(agent.id);
        return reply.code(409).send({ error: "The moderator follow-up is waiting for provider readiness.", queued: true, claimReturned: true });
      }
      const assertOrdinaryResumeCurrent = !nativeAction ? preparedOrdinaryResumeCheck : undefined;
      try {
        assertOrdinaryResumeCurrent?.();
        assertUncertainSteeringHistoryCurrent?.();
        // Resource admission can yield after preparation and before durable input.
        if (resumeSessionId && resumeSessionId === preflightSession && readPreflightContract?.() !== preflightContract) {
          throw new PromptContractAdmissionChanged(
            "Settings or access changed during final admission. The original work remains queued.",
          );
        }
      } catch (error) {
        if (!(error instanceof PromptContractAdmissionChanged)) throw error;
        const response = returnContractClaim(error);
        if (runtimeAttachmentCleanupAfterRun) await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        return reply.code(409).send(response);
      }
      try {
        const speaker = assistantSpeakerAtPreparation ||
          workspace.getPreferences().outputApps?.speakerAgentId === agent.id ? agent.id : null;
        for (const manifest of [providerInputManifest, freshProviderInputManifest]) {
          if (manifest.schemaVersion === 3 && !replayingExactProviderPacket) {
            manifest.assistantSpeakerAgentId = speaker;
          }
        }
        coordinationV3.markRunStarted(runId, v3FencingToken!);
        coordinationV3.setRunContextDisposition(
          runId,
          v3FencingToken!,
          providerSessionDisposition,
        );
        coordinationV3.recordProviderInputAndCommitContextRolloverReplacement({
          executionId: runId,
          schedulerRunId: runId,
          fencingToken: v3FencingToken!,
          agentId: agent.id,
          projectId: project.id,
          prompt: nativeAction?.kind === "review" ? JSON.stringify({ method: "review/start", params: {
            threadId: resumeSessionId, target: nativeAction.target, delivery: "inline",
          } }) : nativeAction?.kind === "goal-resume" ? JSON.stringify({
            method: "thread/goal/set", params: { threadId: resumeSessionId, status: "active", origin: "user" },
          }) : nativeAction?.kind === "goal-create" ? JSON.stringify({
            method: "thread/goal/set", params: { ...(resumeSessionId ? {threadId:resumeSessionId} : {}),
              objective:nativeAction.objective, ...(Object.hasOwn(nativeAction,"tokenBudget") ? {tokenBudget:nativeAction.tokenBudget} : {}),
              status:"active", origin:"user" },
          }) : exactProviderInput,
          systemPrompt,
          sourceManifest: providerInputManifest,
        });
        publishCoordinationV3Changed(agent.id, {
          conversationIds: routingConversationId ? [routingConversationId] : [],
        });
        durableClaim = { generation: v3FencingToken! };
      } catch {
        try {
          coordinationV3.failRun({
            runId,
            fencingToken: v3FencingToken!,
            workerId: coordinationV3WorkerId,
            sameRunResumable: false,
            retryDelayMs: 0,
          });
        } catch { /* ownership may already have changed */ }
        if (runtimeAttachmentCleanupAfterRun) {
          await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        }
        return reply.code(409).send({ error: "agent run ownership changed; retry safely", retryable: true });
      }
      const failUnstartedClaim = (cancelled = false): void => {
        if (cancelled) coordinationV3.cancelAgentRun({ agentId: agent.id, idempotencyKey: `unstarted:${runId}` });
        else coordinationV3.failRun({
          runId, fencingToken: v3FencingToken!, workerId: coordinationV3WorkerId,
          sameRunResumable: false, retryDelayMs: 0,
        });
      };
      if (deletingAgentIds.has(agent.id) || !store.getAgent(agent.id)) {
        failUnstartedClaim(true);
        if (runtimeAttachmentCleanupAfterRun) {
          await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        }
        return reply.code(404).send({ error: "agent not found" });
      }

      const startedAt = new Date().toISOString();
      const trackedV3FencingToken = internalV3Dispatch ? v3FencingToken : undefined;
      const admittedHumanSource = sourceIds.map(id => store.getCommunicationEvent(project.id,id))
        .find(event => event?.sender.kind === "user" && event.conversationId === routingConversationId);
      let runningLifecycle: ReturnType<typeof store.appendEvent>;
      try {
        runningLifecycle = store.appendEvent(agent.id, {
        type: "agent_lifecycle", status: "running", reason: "active_run", executionId: runId,
        engine: runtimeEngineId,
        sourceCommunication: admittedHumanSource ? {
          eventId: admittedHumanSource.eventId, text: admittedHumanSource.text.slice(0,80),
        } : null,
        wakeCause: activationWakeCause ?? (sharedTaskTurn
          ? "project_request"
          : directUserTaskTurn
            ? "direct_message"
              : "collaboration"),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        });
      } catch (error) {
        if (!(error instanceof AgentEventPersistenceError)) throw error;
        app.log.error({ agentId: agent.id, runId, persistenceFailure: error.diagnostic }, "Agent audit failed before provider admission");
        coordinationV3.fenceRunSideEffects(runId, v3FencingToken!, coordinationV3WorkerId);
        coordinationV3.failRun({ runId, fencingToken: v3FencingToken!, workerId: coordinationV3WorkerId,
          sameRunResumable: false, retryable: false, internalFailureCode: "internal_runtime_error",
          error: `Agent event persistence failed (${error.diagnostic.code}, sequence ${error.diagnostic.seq}).` });
        if (runtimeAttachmentCleanupAfterRun) await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
        return reply.code(503).send({ error: "Agent event persistence requires repair before new work", retryable: false });
      }
      const activeRun: ActiveRun = {
        runId, runtimeEngineId, homeConversationId:agent.conversationId, startedAt, executionId: runId, leaseExpiresAt: leaseExpiry(), controller, messageCapability,
        workingCopy,
        ...(routingConversationId ? { conversationId: routingConversationId } : {}),
        ...(trackedV3FencingToken !== undefined
          ? { v3SchedulerRunId: runId, v3FencingToken: trackedV3FencingToken }
          : {}),
        generation: durableClaim.generation,
        ownershipState: "running",
      };
      claimActiveRun(agent.id, activeRun);
      // Publish only after the in-memory execution authority reflects the
      // durable lifecycle transition. Workspace consumers refetch active Run
      // state when they receive this event, so publishing first can leave the
      // Project Overview falsely idle until another event or manual refresh.
      publish(agent.id, runningLifecycle);
      const recoveredRequiredReply = recoverRequiredReplyPublications(
        coordinationV3,
        runId,
        agent.id,
      );
      // A convenient reply route and a durable reply obligation are separate
      // authorities. Ordinary/urgent peer input may make a bare message
      // unambiguous without manufacturing acknowledgement or recovery work.
      const defaultReply = canonicalDefaultReplyRoute(coordinationV3, runId, agent.id);
      agentMessageCapabilities.set(messageCapability, {
        ...((assertSettingsTransitionPolicy || memoryRefreshSession || assertBrowserRefresh) && runtimeEngineId === 'claude' ? {inputVerificationPending:true} : {}),
        agentId: agent.id,
        conversationId: routingConversationId,
        runId,
        v3SchedulerRunId: runId,
        v3FencingToken: trackedV3FencingToken!,
        mentionDepth: mentionDepth ?? 0,
        mentionTrail,
        ...(!memoryRefreshSession && !assertSettingsTransitionPolicy && sourceActivations.some(({payload}) =>
          typeof (payload as {assistantForegroundSelection?: unknown} | undefined)?.assistantForegroundSelection === "object")
          ? {assistantForegroundRuntime:{engine:runtimeEngineId, model:effectiveModel, effort:effectiveEffort, speed:effectiveSpeed}} : {}),
        reachableArtifactIds: manifestArtifactIds,
        availableToolNames: availableRuntimeToolNames,
        historyRetrievalExcludedCommunicationEventIds: historyRetrievalFrozenExclusions,
        ...(historyRetrievalBoundary ? { historyRetrievalBoundary } : {}),
        ...(importedHistoryArchiveVersion ? { importedHistoryArchiveVersion } : {}),
        ...(sharedTaskTurn ? { plainSharedReply: true } : {}),
        ...(defaultReply ? { defaultReply } : {}),
        ...(Object.keys(recoveredRequiredReply.fingerprints).length
          ? { requiredReplyFingerprints: recoveredRequiredReply.fingerprints }
          : {}),
        ...(recoveredRequiredReply.communicationEventId
          ? { inferredReplyCommunicationEventId: recoveredRequiredReply.communicationEventId }
          : {}),
      });

      // The active Run is now the lifecycle authority. Release delivery
      // deletion guards before provider execution continues in background.
      releaseAgentDelivery();
      startProviderRunExecution(app, runContext, {
        nativeAction,
        activeRun,
        agent,
        agentMessageUrl,
        broadcastCanonicalTipId,
        broadcastDeltaOmitted,
        broadcastIncremental,
        communicationEventId,
        continuationHandoff,
        controller,
        cursorChannel,
        cursorConversationId,
        cursorModel,
        effectiveEffort,
        effectiveModel,
        effectiveSpeed,
        engine,
        freshExactProviderInput,
        freshPrompt,
        freshProviderInputManifest,
        incremental,
        initialBroadcastContext,
        manifestArtifactIds,
        messageCapability,
        policySnapshotHash,
        pendingCommunicationV4NextRunDeliveryIds,
        previousBroadcastCursor,
        previousCursor,
        project,
        prompt,
        resumeSessionId,
        reusablePersistentRuntime,
        roomCanonicalTipId,
        roomDeltaOmitted,
        roomMessages,
        routingConversationId,
        routingHash,
        runId,
        runtimeEngineId,
        runtimeSessionContractHash: effectiveRuntimeSessionContractHash,
        retainedVerifiedContext,
        assertOrdinaryResumeCurrent,
        codexAccountBoundary,
        assertRetainedContextPolicy,
        assertIndependentWorkflowRefresh,
        assertBrowserRefresh,
        memoryRefreshSession,
        assertSettingsTransitionPolicy,
        validateSettingsTransitionSources,
        workingCopy,
        availableRuntimeTools,
        capabilityRestrictions,
        connectedToolApprovals,
        assertAssistantAssignmentCurrent,
        moderatorChallengeScope:request.body.v3ModeratorChallengeScope,
        inputFiles,
        runtimeAttachmentDirectory,
        runtimeAttachmentCleanupAfterRun,
        seedHistory,
        sourceChannel,
        systemPrompt,
        v3FencingToken,
        v3InjectionId,
      });

      return { queued: false, runId, mode, communicationEventId };
      } finally {
        if (!promotedDraftAssetsCommitted) {
          await Promise.all(promotedDraftAssets.map((attachment) =>
            assets.remove(agent.projectId, agent.id, attachment.id)));
        }
      }
      } finally {
        releaseAgentDelivery();
      }
    },
  );
}
