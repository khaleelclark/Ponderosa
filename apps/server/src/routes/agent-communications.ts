import { assistantAssignmentSource } from "../assistant-assignment-source.js";
import { ModeratorFollowups } from "../moderator-followup.js";
import { correctionSelectionForAnswer, correctionExchangeForAnswer } from "../assistant-correction-choices.js";
import { acknowledgedInputSequence } from "../request-steering-evidence.js";
import { CapabilityPolicyStore } from "@ponderosa/agents";
import { CAPABILITY_IDS } from "@ponderosa/core";
import { activeChatResourceOwner, artifactInProduct } from "../product-scope.js";
import { assistantTaskReceiptPath, assistantWorkLink, recordAssistantResult, reportedAssistantResult, requestResultKey, requestResultVersion, assistantRequestDeliveryKey, assistantTaskResultCoverage, commitAssistantTaskResult, assistantProjectTitle, verifiedAssistantTaskResult } from "../assistant-result-delivery.js";
import { requestUpdateCommunicationEventId } from "../request-update-communication.js";
import {textReplyPublicationCorrelation} from "../reply-stream-publication.js";
import { createHash, randomUUID } from "node:crypto";
import {
  PONDEROSA_MESSAGE_TOOL,
  LONG_TEXT_MAX_UTF8_BYTES,
  canonicalizeProviderText,
  shouldBackTextWithArtifact,
  unicodeCodePointLength,
  type CommunicationEvent,
  type AssistantTask,
  type SendAgentMessageRequest,
  type VerifiedCitationDto,
} from "@ponderosa/core";
import type {
  AgentStore,
  AssistantTaskStore,
  ConversationDeliveryIntent,
  CoordinationV3Store,
  StoredLogEvent,
  WorkspaceStore,
} from "@ponderosa/agents";
import type { FastifyInstance } from "fastify";
import { AssetError } from "../assets.js";
import { stripLeadingScopeTag } from "../agent-mentions.js";
import type {
  ActiveRun,
  AgentMessageCapability,
} from "../app-contracts.js";
import type { createAgentEventService } from "../agent-event-service.js";
import {
  cleanupUncommittedCommunicationArtifact,
  communicationArtifactId,
  type createCommunicationArtifactAuthority,
} from "../communication-artifacts.js";
import { derivedRunActionKey } from "../security.js";
import { normalizeExternalCitations } from "../external-content.js";
import { requiredReplyAuthorityKey, requiredReplyRequest, selectsRequiredReply } from "../required-reply-route.js";
import { leaseAgentDelivery, leaseConversationDelivery } from "../delivery-leases.js";
import {
  conversationDeliveryRequestFingerprint,
  type PreparedCommunicationArtifact,
} from "./conversation-deliveries.js";

type AgentEventService = ReturnType<typeof createAgentEventService>;
type CommunicationArtifactAuthority = ReturnType<typeof createCommunicationArtifactAuthority>;

interface AgentCommunicationRoutesContext {
  assistantTaskStore(): AssistantTaskStore | undefined;
  store: AgentStore;
  coordinationV3: CoordinationV3Store;
  workspace: WorkspaceStore;
  agentMessageCapabilities: ReadonlyMap<string, AgentMessageCapability>;
  activeRuns: ReadonlyMap<string, ActiveRun>;
  projectDeletionInProgress(projectId: string): boolean;
  conversationDeletionInProgress(conversationId: string): boolean;
  agentDeletionInProgress(agentId: string): boolean;
  conversationDeliveryLeases: Map<string, number>;
  agentDeliveryLeases: Map<string, number>;
  capabilityOwnsAuthoritativeRun(
    capability: AgentMessageCapability,
    run: ActiveRun | undefined,
  ): boolean;
  runAuthorization(capability: AgentMessageCapability): {
    runId: string;
    agentId: string;
    fencingToken: number;
  };
  recordCommunication(event: CommunicationEvent): CommunicationEvent;
  projectBroadcastToAgentAudits: AgentEventService["projectBroadcastToAgentAudits"];
  projectCommunicationToAgentAudit: AgentEventService["projectCommunicationToAgentAudit"];
  resolveExplicitCollaborationIntents: AgentEventService["resolveExplicitCollaborationIntents"];
  appendBlockedMentionWarnings: AgentEventService["appendBlockedMentionWarnings"];
  communicationArtifactAccess: CommunicationArtifactAuthority["communicationArtifactAccess"];
  projectCommunicationArtifact: CommunicationArtifactAuthority["projectCommunicationArtifact"];
  runtimeArtifactMetadata: CommunicationArtifactAuthority["runtimeArtifactMetadata"];
  stageCommunicationArtifact: CommunicationArtifactAuthority["stageCommunicationArtifact"];
  removeRuntimeArtifactReservation(projectId: string, artifactId: string): void;
  publishCoordinationV3Changed(
    agentId: string,
    options?: { conversationIds?: string[] },
  ): void;
  publishWorkspaceSince(cursor: number): void;
  resolveOperationalNotification(dedupeKey: string): void;
  notifyScheduler(): void;
  reconcileRuntimeCommunicationProjections(filter?: {
    projectId?: string;
    communicationEventId?: string;
  }): Promise<number>;
  publish(agentId: string, stored: StoredLogEvent): void;
}

const escapeChoiceText = (text: string) => text.replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/gu,"\\$&");

const AGENT_MESSAGE_FIELDS = new Set([
  "intent", "text", "artifactIds", "steeringInjectionId", "recipientAgentIds",
  "urgency", "messagePurpose", "taskProgress", "idempotencyKey", "document", "citations", "delivery", "expiresAt",
  "taskDelivery", "terminalResults", "taskResults", "taskResultsReplySourceEventId", "assistantCorrectionSourceEventId", "assistantCorrectionChoices", "assistantCorrectionAnswerEventId",
]);

export function validateAgentMessageBodyShape(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "message body must be an object";
  const candidate = body as Record<string, unknown>;
  const unknownKeys = Object.keys(candidate).filter((key) => !AGENT_MESSAGE_FIELDS.has(key));
  if (unknownKeys.length > 0) {
    return `unknown message field${unknownKeys.length === 1 ? "" : "s"}: ${unknownKeys.join(", ")}; collaboration recipients must use recipientAgentIds as an array`;
  }
  for (const key of ["intent", "text", "steeringInjectionId", "idempotencyKey", "expiresAt"] as const) {
    if (candidate[key] !== undefined && typeof candidate[key] !== "string") {
      return `${key} must be a string`;
    }
  }
  if (candidate.intent !== undefined &&
      !["broadcast", "direct_to_user", "collaboration"].includes(candidate.intent as string)) {
    return "intent must be broadcast, direct_to_user, or collaboration";
  }
  if (candidate.assistantCorrectionSourceEventId !== undefined &&
      (typeof candidate.assistantCorrectionSourceEventId !== "string" ||
        !candidate.assistantCorrectionSourceEventId.trim() || candidate.assistantCorrectionSourceEventId.length > 200 ||
        (candidate.intent !== undefined && candidate.intent !== "direct_to_user") || candidate.delivery !== undefined ||
        candidate.taskDelivery !== undefined || candidate.terminalResults !== undefined || candidate.taskResults !== undefined ||
        candidate.document !== undefined || candidate.artifactIds !== undefined || candidate.citations !== undefined)) {
    return "assistantCorrectionSourceEventId requires a plain private Assistant task-target question";
  }
  if (candidate.assistantCorrectionSourceEventId !== undefined || candidate.assistantCorrectionChoices !== undefined ||
      candidate.assistantCorrectionAnswerEventId !== undefined) {
    const choices = candidate.assistantCorrectionChoices;
    const answerId = candidate.assistantCorrectionAnswerEventId;
    if (!candidate.assistantCorrectionSourceEventId ||
        (answerId !== undefined && (typeof answerId !== "string" || !answerId.trim() || answerId.length > 200)) ||
        !Array.isArray(choices) || choices.length < 1 || choices.length > 10 ||
        choices.some(choice => !choice || typeof choice !== "object" || Array.isArray(choice) ||
          Object.keys(choice).length !== 3 || typeof choice.taskId !== "string" || !choice.taskId.trim() ||
          choice.taskId.length > 200 || !Number.isSafeInteger(choice.revision) || choice.revision < 0 ||
          typeof choice.label !== "string" || !choice.label.trim() || choice.label.length > 160 ||
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(choice.label)) ||
        new Set(choices.map(choice => choice.taskId)).size !== choices.length) {
      return "Task-target clarification requires distinct exact task revisions and short single-line choice labels";
    }
  }
  if (candidate.taskProgress !== undefined) {
    const progress = candidate.taskProgress as Record<string, unknown> | null;
    if (!progress || typeof progress !== "object" || Array.isArray(progress) ||
        Object.keys(progress).length !== 3 || typeof progress.taskId !== "string" || !progress.taskId.trim() ||
        progress.taskId.length > 200 || typeof progress.instructionRevision !== "number" ||
        !Number.isSafeInteger(progress.instructionRevision) || progress.instructionRevision < 1 ||
        progress.milestone !== "queued" || candidate.intent !== "direct_to_user" ||
        candidate.messagePurpose !== "progress" || candidate.delivery !== undefined ||
        candidate.idempotencyKey !== undefined || candidate.citations !== undefined ||
        typeof candidate.text !== "string" || candidate.text.length > 1000) {
      return "taskProgress requires short private progress with exact {taskId, instructionRevision, milestone: queued}";
    }
  }
  if (candidate.terminalResults !== undefined &&
      ((candidate.intent !== undefined && candidate.intent !== "direct_to_user") || candidate.delivery !== undefined ||
        !Array.isArray(candidate.terminalResults) || candidate.terminalResults.length < 1 || candidate.terminalResults.length > 20 ||
        candidate.terminalResults.some(ref => !ref || typeof ref !== "object" || Array.isArray(ref) ||
          Object.keys(ref).length !== 2 || typeof ref.requestId !== "string" || !ref.requestId.trim() ||
          ref.requestId.length > 200 || !Number.isSafeInteger(ref.version) || ref.version < 1) ||
        new Set(candidate.terminalResults.map(ref => requestResultKey(ref.requestId, ref.version))).size !== candidate.terminalResults.length)) {
    return "terminalResults takes exact {requestId, version} entries on a private reply. For a Task report use taskResults with the Task get references.";
  }
  if (candidate.taskResults !== undefined &&
      ((candidate.intent !== undefined && candidate.intent !== "direct_to_user") || candidate.delivery !== undefined ||
        candidate.taskDelivery !== undefined || candidate.terminalResults !== undefined ||
        !Array.isArray(candidate.taskResults) || candidate.taskResults.length < 1 || candidate.taskResults.length > 20 ||
        candidate.taskResults.some(ref => !ref || typeof ref !== "object" || Array.isArray(ref) ||
          Object.keys(ref).length !== 2 || typeof ref.taskId !== "string" || !ref.taskId.trim() ||
          ref.taskId.length > 200 || typeof ref.receipt !== "string" || !ref.receipt.trim() || ref.receipt.length > 200) ||
        new Set(candidate.taskResults.map(ref => ref.taskId)).size !== candidate.taskResults.length)) {
    return "taskResults requires 1 to 20 distinct {taskId, receipt} entries on a private reply. Copy each Task get taskResultRef unchanged.";
  }
  if (candidate.taskResultsReplySourceEventId !== undefined &&
      (!candidate.taskResults || typeof candidate.taskResultsReplySourceEventId !== "string" ||
        !candidate.taskResultsReplySourceEventId.trim() || candidate.taskResultsReplySourceEventId.length > 200)) {
    return "taskResultsReplySourceEventId requires verified Task coverage and an exact human message ID";
  }
  if (candidate.taskDelivery !== undefined && candidate.taskDelivery !== 'final' && candidate.taskDelivery !== 'blocked') {
    return 'taskDelivery must be final or blocked';
  }
  if (candidate.taskDelivery !== undefined && (candidate.delivery !== undefined || candidate.intent === 'collaboration')) {
    return 'taskDelivery is only an immediate operator-facing outcome';
  }
  if (candidate.urgency !== undefined &&
      candidate.urgency !== "ordinary" && candidate.urgency !== "urgent") {
    return "urgency must be ordinary or urgent";
  }
  if (candidate.messagePurpose !== undefined && !["instruction", "question", "progress", "fyi"].includes(candidate.messagePurpose as string)) {
    return "messagePurpose must be instruction, question, progress, or fyi";
  }
  if ((candidate.messagePurpose === "progress" || candidate.messagePurpose === "fyi") && candidate.urgency === "urgent") {
    return "progress and fyi cannot be urgent";
  }
  if (candidate.recipientAgentIds !== undefined &&
      (!Array.isArray(candidate.recipientAgentIds) ||
        candidate.recipientAgentIds.some((id) => typeof id !== "string"))) {
    return "recipientAgentIds must be an array of strings";
  }
  if (candidate.artifactIds !== undefined &&
      (!Array.isArray(candidate.artifactIds) || candidate.artifactIds.some((id) => typeof id !== "string"))) {
    return "artifactIds must be an array of strings";
  }
  if (candidate.document !== undefined) {
    if (!candidate.document || typeof candidate.document !== "object" || Array.isArray(candidate.document)) {
      return "document must be an object";
    }
    const document = candidate.document as Record<string, unknown>;
    const unknownDocumentKeys = Object.keys(document).filter((key) => !["title", "content", "mediaType"].includes(key));
    if (unknownDocumentKeys.length || typeof document.title !== "string" ||
        typeof document.content !== "string" ||
        (document.mediaType !== undefined && typeof document.mediaType !== "string")) {
      return "document must contain only string title, content, and optional mediaType fields";
    }
  }
  if (candidate.citations !== undefined && !Array.isArray(candidate.citations)) {
    return "citations must be an array";
  }
  if (candidate.delivery !== undefined && candidate.delivery !== "next_run") {
    return "delivery must be next_run when supplied";
  }
    if (candidate.delivery === "next_run") {
      if (candidate.intent !== undefined || candidate.urgency !== undefined || candidate.messagePurpose !== undefined ||
        candidate.artifactIds !== undefined || candidate.document !== undefined ||
        candidate.citations !== undefined) {
      return "next_run accepts only text, recipientAgentIds, optional expiresAt, idempotencyKey, and steeringInjectionId";
    }
    if (candidate.expiresAt !== undefined && typeof candidate.expiresAt !== "string") {
      return "expiresAt must be a string";
    }
    return undefined;
  }
  if (candidate.expiresAt !== undefined) return "expiresAt is valid only for next_run";
  if (candidate.recipientAgentIds !== undefined && candidate.intent !== "collaboration") {
    return "recipientAgentIds is valid only when intent is collaboration";
  }
  if (candidate.urgency !== undefined && candidate.intent !== "collaboration") {
    return "urgency is valid only when intent is collaboration";
  }
  return undefined;
}

export function registerAgentCommunicationRoutes(
  app: FastifyInstance,
  context: AgentCommunicationRoutesContext,
): void {
  const {
    store,
    coordinationV3,
    workspace,
    agentMessageCapabilities,
    activeRuns,
    projectDeletionInProgress,
    conversationDeletionInProgress,
    agentDeletionInProgress,
    conversationDeliveryLeases,
    agentDeliveryLeases,
    capabilityOwnsAuthoritativeRun,
    runAuthorization,
    resolveExplicitCollaborationIntents,
    appendBlockedMentionWarnings,
    runtimeArtifactMetadata,
    stageCommunicationArtifact,
    removeRuntimeArtifactReservation,
    publishCoordinationV3Changed,
    resolveOperationalNotification,
    notifyScheduler,
    reconcileRuntimeCommunicationProjections,
  } = context;

  app.post<{
    Body: SendAgentMessageRequest;
  }>("/api/agent-messages", async (request, reply) => {
    const token = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const capability = token ? agentMessageCapabilities.get(token) : undefined;
    if (!capability) return reply.code(401).send({ error: "invalid or expired agent messaging capability" });
    const active = activeRuns.get(capability.agentId);
    if (!capabilityOwnsAuthoritativeRun(capability, active) || active!.messageCapability !== token) {
      return reply.code(401).send({ error: "invalid or expired agent messaging capability" });
    }
    if (!capability.availableToolNames?.includes(PONDEROSA_MESSAGE_TOOL.name)) {
      return reply.code(403).send({ error: "Message tool is not authorized for this Run" });
    }
    const bodyShapeError = validateAgentMessageBodyShape(request.body);
    if (bodyShapeError) return reply.code(400).send({ error: bodyShapeError });
    const steeringInjectionIds = coordinationV3.steeringInjectionIds(capability.runId);
    const latestPrompt = coordinationV3.latestAcknowledgedPromptInjection(capability.runId);
    const requiredSteeringFence = latestPrompt?.kind === "steer" ? latestPrompt.id : undefined;
    const discloseSteeringFence = requiredSteeringFence &&
      !coordinationV3.runHasSteeredPeerWork(capability.runId);
    const inferredReply = request.body?.intent === undefined;
    const candidateIntent = request.body?.intent ?? capability.defaultReply?.intent;
    const questionText = request.body?.text === undefined
      ? ""
      : canonicalizeProviderText(request.body.text, steeringInjectionIds).trim();
    const assistantCorrectionChoices = "assistantCorrectionChoices" in request.body
      ? request.body.assistantCorrectionChoices?.map(({taskId,revision,label}) => ({taskId,revision,label:label.trim()}))
      : undefined;
    const assistantCorrectionAnswerEventId = "assistantCorrectionAnswerEventId" in request.body
      ? request.body.assistantCorrectionAnswerEventId
      : undefined;
    const text = assistantCorrectionChoices && questionText
      ? escapeChoiceText(questionText.replace(/\s+/gu, " ")) + "\n\n" +
        assistantCorrectionChoices.map(({label}, index) => `${index + 1}. ${escapeChoiceText(label)}`).join("\n")
      : questionText;
    const artifactIds = request.body && "artifactIds" in request.body
      ? request.body.artifactIds
      : undefined;
    if (artifactIds !== undefined && (!Array.isArray(artifactIds) || artifactIds.length === 0 ||
        artifactIds.length > 20 || new Set(artifactIds).size !== artifactIds.length ||
        artifactIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)))) {
      return reply.code(400).send({ error: "artifactIds must contain 1 to 20 unique managed artifact IDs" });
    }
    const v3Urgency = (request.body as SendAgentMessageRequest & { urgency?: "ordinary" | "urgent" })?.urgency;
    const messagePurpose = (request.body as SendAgentMessageRequest & { messagePurpose?: "instruction" | "question" | "progress" | "fyi" })?.messagePurpose;
    const currentAuthor = store.getAgent(capability.agentId);
    const taskProgress = request.body && "taskProgress" in request.body ? request.body.taskProgress : undefined;
    if (request.body?.delivery === "next_run") {
      const suppliedSteeringFence = request.body.steeringInjectionId?.trim();
      const recipientAgentIds = request.body.recipientAgentIds;
      if (!Array.isArray(recipientAgentIds) || recipientAgentIds.length < 1 ||
          recipientAgentIds.length > 100) {
        return reply.code(400).send({ error: "next_run requires 1 to 100 recipientAgentIds" });
      }
      const normalizedRecipients: string[] = [];
      for (let index = 0; index < recipientAgentIds.length; index += 1) {
        const recipient = recipientAgentIds[index];
        if (typeof recipient !== "string" || !recipient.trim() ||
            unicodeCodePointLength(recipient.trim()) > 200) {
          return reply.code(400).send({
            error: `recipientAgentIds[${index}] must contain 1 to 200 Unicode code points`,
          });
        }
        normalizedRecipients.push(recipient.trim());
      }
      if (new Set(normalizedRecipients).size !== normalizedRecipients.length) {
        return reply.code(400).send({ error: "next_run recipientAgentIds must be unique" });
      }
      if (!text || unicodeCodePointLength(text) > 20_000) {
        return reply.code(400).send({
          error: "next_run text must contain 1 to 20000 Unicode code points",
        });
      }
      const expiresAt = request.body.expiresAt?.trim();
      if (expiresAt && (
        unicodeCodePointLength(expiresAt) > 100 ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(expiresAt) ||
        !Number.isFinite(Date.parse(expiresAt))
      )) {
        return reply.code(400).send({ error: "expiresAt must be a valid ISO timestamp" });
      }
      const requestedIdempotencyKey = request.body.idempotencyKey?.trim();
      if (requestedIdempotencyKey && unicodeCodePointLength(requestedIdempotencyKey) > 200) {
        return reply.code(400).send({ error: "idempotencyKey must be 200 characters or fewer" });
      }
      const idempotencyKey = requestedIdempotencyKey ?? derivedRunActionKey(
        capability.runId,
        "message-next-run",
        { text, recipientAgentIds: [...normalizedRecipients].sort(), expiresAt: expiresAt ?? null },
      );
      if (currentAuthor && capability.conversationId) {
        try {
          const replay = coordinationV3.replayAgentNextRunDelivery({
            projectId: currentAuthor.projectId,
            conversationId: capability.conversationId,
            publisherAgentId: currentAuthor.id,
            sourceRunId: capability.runId,
            idempotencyKey,
            text,
            recipientAgentIds: normalizedRecipients,
            ...(expiresAt ? { expiresAt } : {}),
          });
          if (replay) return {
            delivery: "next_run",
            deliveryId: replay.delivery.id,
            recipientAgentIds: replay.delivery.recipientAgentIds,
            replayed: true,
            executionDirective: "Information will enter each recipient's next otherwise-authorized Run; no Run or reply was created.",
          };
        } catch (error) {
          return reply.code(409).send({
            error: error instanceof Error ? error.message : "next-run delivery replay failed",
          });
        }
      }
      try {
        coordinationV3.requireCurrentPromptInjection(runAuthorization(capability), suppliedSteeringFence ?? null);
      } catch (error) {
        return reply.code(409).send({
          error: error instanceof Error ? error.message : "output prompt authority is invalid",
          ...(discloseSteeringFence ? { requiredSteeringInjectionId: requiredSteeringFence } : {}),
        });
      }
      if (!currentAuthor) {
        return reply.code(409).send({ error: "agent is no longer available" });
      }
      if (!capability.conversationId ||
          currentAuthor.conversationId !== capability.conversationId) {
        return reply.code(409).send({ error: "next_run requires an active Team Chat scope" });
      }
      const conversation = store.getConversation(capability.conversationId);
      const leasedAgentIds = [currentAuthor.id, ...normalizedRecipients];
      if (projectDeletionInProgress(currentAuthor.projectId) ||
          conversationDeletionInProgress(capability.conversationId) ||
          leasedAgentIds.some(agentDeletionInProgress) ||
          !conversation || conversation.projectId !== currentAuthor.projectId) {
        return reply.code(409).send({ error: "next-run delivery participants are no longer available" });
      }
      const releaseDeliveryLease = leaseConversationDelivery(
        conversationDeliveryLeases,
        agentDeliveryLeases,
        capability.conversationId,
        leasedAgentIds,
      );
      try {
        const currentParticipants = leasedAgentIds.map((agentId) => store.getAgent(agentId));
        if (projectDeletionInProgress(currentAuthor.projectId) ||
            conversationDeletionInProgress(capability.conversationId) ||
            leasedAgentIds.some(agentDeletionInProgress) ||
            currentParticipants.some((agent) => !agent ||
              agent.projectId !== currentAuthor.projectId ||
              agent.conversationId !== capability.conversationId)) {
          return reply.code(409).send({ error: "next-run delivery participants are no longer available" });
        }
        const result = coordinationV3.publishAgentNextRunDelivery({
          projectId: currentAuthor.projectId,
          conversationId: capability.conversationId,
          publisherAgentId: currentAuthor.id,
          sourceRunId: capability.runId,
          runAuthorization: runAuthorization(capability),
          steeringInjectionId: suppliedSteeringFence ?? null,
          idempotencyKey,
          text,
          recipientAgentIds: normalizedRecipients,
          ...(expiresAt ? { expiresAt } : {}),
        });
        try {
          for (const recipientAgentId of normalizedRecipients) {
            publishCoordinationV3Changed(recipientAgentId, {
              conversationIds: [capability.conversationId],
            });
          }
        } catch { /* durable next-run delivery remains authoritative */ }
        return {
          delivery: "next_run",
          deliveryId: result.delivery.id,
          recipientAgentIds: result.delivery.recipientAgentIds,
          replayed: result.replayed,
          executionDirective: "Information will enter each recipient's next otherwise-authorized Run; no Run or reply was created.",
        };
      } catch (error) {
        return reply.code(409).send({
          error: error instanceof Error ? error.message : "next-run delivery failed",
        });
      } finally {
        releaseDeliveryLease();
      }
    }
    if (!candidateIntent || !(["broadcast", "direct_to_user", "collaboration"] as const).includes(candidateIntent)) {
      return reply.code(400).send({
        error: 'this Run has no unambiguous reply route; use intent "broadcast", "direct_to_user", or "collaboration" explicitly',
      });
    }
    const intent: "broadcast" | "direct_to_user" | "collaboration" = candidateIntent;
    const assistantProgress = request.body?.intent === "direct_to_user" && messagePurpose === "progress";
    if (messagePurpose !== undefined && intent !== "collaboration" && !assistantProgress) {
      return reply.code(400).send({ error: "Use messagePurpose for immediate collaboration or a private Assistant progress update" });
    }
    if (assistantProgress && (
        workspace.getPreferences().outputApps?.speakerAgentId !== capability.agentId ||
        !capability.conversationId || currentAuthor?.conversationId !== capability.conversationId)) {
      return reply.code(403).send({ error: "Only the current Assistant can send private progress in its Chat" });
    }
    if (assistantProgress && (!text || "taskDelivery" in request.body || artifactIds || request.body.document !== undefined ||
        "terminalResults" in request.body || "taskResults" in request.body || "assistantCorrectionSourceEventId" in request.body)) {
      return reply.code(400).send({ error: "Send private progress as its own text message without result or clarification fields" });
    }
    const actionableCollaboration = intent === "collaboration" && (
      messagePurpose === "instruction" || messagePurpose === "question" ||
      messagePurpose === undefined
    );
    if (v3Urgency !== undefined && v3Urgency !== "ordinary" && v3Urgency !== "urgent") {
      return reply.code(400).send({ error: "urgency must be ordinary or urgent" });
    }
    if (intent === "broadcast" && currentAuthor?.managerAgentId) {
      return reply.code(409).send({
        error: "managed agents cannot broadcast; use collaboration with the agents who need the information",
        managerAgentId: currentAuthor.managerAgentId,
      });
    }
    if (!text && !artifactIds?.length) return reply.code(400).send({ error: "text or at least one artifactId is required" });
    const scopedText = intent === "broadcast" ? stripLeadingScopeTag(text, "broadcast") : text;
    if (text && !scopedText) return reply.code(400).send({ error: "text is required after the broadcast scope" });
    if (Buffer.byteLength(text, "utf8") > LONG_TEXT_MAX_UTF8_BYTES) {
      return reply.code(413).send({ error: "text exceeds the 8 MiB limit" });
    }
    const requestedDocument = request.body?.document;
    if (requestedDocument && (requestedDocument.mediaType && requestedDocument.mediaType !== "text/markdown")) {
      return reply.code(400).send({ error: "document mediaType must be text/markdown" });
    }
    const documentTitle = requestedDocument?.title === undefined
      ? undefined
      : canonicalizeProviderText(requestedDocument.title, steeringInjectionIds).trim();
    const documentContent = requestedDocument?.content === undefined
      ? undefined
      : canonicalizeProviderText(requestedDocument.content, steeringInjectionIds);
    if (requestedDocument && (!documentTitle || !documentContent?.trim())) return reply.code(400).send({ error: "document title and content are required" });
    if (documentTitle && unicodeCodePointLength(documentTitle) > 160) return reply.code(400).send({ error: "document title must be 160 characters or fewer" });
    if (documentContent && Buffer.byteLength(documentContent, "utf8") > LONG_TEXT_MAX_UTF8_BYTES) {
      return reply.code(413).send({ error: "document exceeds the 8 MiB limit" });
    }
    let citations: VerifiedCitationDto[];
    try {
      const citationInput = Array.isArray(request.body?.citations)
        ? request.body.citations.map((citation) => {
            if (!citation || typeof citation !== "object") return citation;
            const source = citation as { url?: unknown; title?: unknown };
            const citationUrl = typeof source.url === "string" ? source.url : undefined;
            if (citationUrl && steeringInjectionIds.some((identifier) => citationUrl.includes(identifier))) {
              throw new Error("citation URL contains an internal steering reference");
            }
            return {
              ...source,
              ...(typeof source.title === "string"
                ? { title: canonicalizeProviderText(source.title, steeringInjectionIds) }
                : {}),
            };
          })
        : request.body?.citations;
      citations = normalizeExternalCitations(citationInput);
    }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : "invalid citations" }); }
    const inferredRecipientAgentIds = intent === "collaboration"
      ? [...new Set(request.body?.recipientAgentIds ?? capability.defaultReply?.recipientAgentIds ?? [])]
      : [];
    const selectedReplyAuthority = {
      intent,
      ...(inferredRecipientAgentIds.length
        ? { recipientAgentIds: [...inferredRecipientAgentIds].sort() }
        : {}),
    };
    const taskDelivery = request.body?.taskDelivery;
    if (taskDelivery && !coordinationV3.requiredReplyObligationsForRun(capability.v3SchedulerRunId)
      .some(o => o.deliveryPhase === 'final' && ['pending','satisfied'].includes(o.state) &&
        requiredReplyAuthorityKey(o.replyAuthority) === requiredReplyAuthorityKey(selectedReplyAuthority))) {
      return reply.code(400).send({ error: 'taskDelivery requires this exact task origin and operator reply route' });
    }
    if (taskDelivery) {
      // Also check canonical Decisions after a possible association failure;
      // a missing/superseded SQLite wait must never imply permission answered.
      const origins = new Set(coordinationV3.taskOriginRunIds(capability.v3SchedulerRunId));
      const blockers = workspace.decisionsForRuns(origins).filter(d => d.blocking && d.status === 'pending' &&
          d.agentId === capability.agentId && d.projectId === currentAuthor?.projectId &&
          d.conversationId === capability.conversationId);
      for (const decision of blockers) if (decision.coordinationRunId) coordinationV3.reconcileTaskDecision({
        decisionId: decision.id, runId: decision.coordinationRunId, projectId: decision.projectId,
        agentId: decision.agentId, scopeKey: decision.conversationId ? `conversation:${decision.conversationId}` : `agent:${decision.agentId}`,
      });
      if (taskDelivery === 'final' && blockers.length) {
        return reply.code(409).send({ error: 'task_delivery_dependencies_pending: answer the exact blocking Decision first' });
      }
      if (taskDelivery === 'blocked' && !blockers.length) {
        return reply.code(409).send({ error: 'task_delivery_blocker_required: create an actionable blocking Decision; otherwise continue the unfinished task and use an ordinary progress message' });
      }
    }
    const suppliedSteeringFence = request.body?.steeringInjectionId?.trim();
    let replyStream;
    try { replyStream=textReplyPublicationCorrelation(request.headers['x-ponderosa-text-publication'],active,capability,
      {kind:'message',intent,...(inferredRecipientAgentIds.length?{recipientAgentIds:inferredRecipientAgentIds}:{}),
       ...(documentTitle?{documentTitle}:{}),...(taskDelivery?{taskDelivery}:{})},suppliedSteeringFence); }
    catch(error){return reply.code(409).send({error:(error as Error).message});}
    const replyRequest = requiredReplyRequest(coordinationV3, capability.runId, selectedReplyAuthority, taskDelivery);
    if (intent !== "collaboration" && !replyRequest.sourceActivationIds.length && currentAuthor &&
        assistantAssignmentSource(store,currentAuthor,capability.runId)?.coordinatorBound) {
      return reply.code(403).send({error:"Return this assignment through its exact Request. The Assistant owns the operator reply."});
    }
    let nativeSource = replyStream ? active?.voiceReply?.nativeSource : undefined;
    const nativeTextCommitCurrent = () => !nativeSource || (
      replyRequest.sourceActivationIds.length === 1 && replyRequest.sourceActivationIds[0] === nativeSource.activationId &&
      active?.voiceReply?.nativeSource === nativeSource && active.nativeTextReplyCurrent?.() === true &&
      active.validateVoiceReplyCommit?.() === true);

    const terminalResults = "terminalResults" in request.body
      ? request.body.terminalResults?.map(ref => ({requestId: ref.requestId, version: ref.version}))
        .sort((a,b) => requestResultKey(a.requestId,a.version).localeCompare(requestResultKey(b.requestId,b.version)))
      : undefined;
    const taskResults = "taskResults" in request.body ? request.body.taskResults : undefined;
    const taskResultsReplySourceEventId = "taskResultsReplySourceEventId" in request.body
      ? request.body.taskResultsReplySourceEventId : undefined;
    if ((terminalResults || taskResults) && intent !== "direct_to_user") {
      return reply.code(400).send({ error: "Terminal milestone coverage requires an authorized private reply" });
    }
    const assistantCorrectionSourceEventId = "assistantCorrectionSourceEventId" in request.body
      ? request.body.assistantCorrectionSourceEventId
      : undefined;
    if (assistantCorrectionSourceEventId && (intent !== "direct_to_user" ||
        !text || shouldBackTextWithArtifact(text))) {
      return reply.code(400).send({error: "Send a short private task-target question for the exact saved instruction"});
    }
    const candidateRequiredReplyFingerprint = createHash("sha256").update(JSON.stringify({
      intent, text, recipientAgentIds: inferredRecipientAgentIds,
      artifactIds: artifactIds ?? [],
      document: documentTitle && documentContent ? { title: documentTitle, content: documentContent, mediaType: "text/markdown" } : null,
      citations,
      steeringInjectionId: suppliedSteeringFence ?? null,
      ...(taskDelivery ? { taskDelivery } : {}),
      ...(messagePurpose ? { messagePurpose } : {}),
      ...(terminalResults ? { terminalResults } : {}),
      ...(taskResults ? { taskResults, taskResultsReplySourceEventId } : {}),
      ...(assistantCorrectionSourceEventId ? { assistantCorrectionSourceEventId, assistantCorrectionChoices, assistantCorrectionAnswerEventId } : {}),
    })).digest("hex");
    const baseRequestFingerprint = conversationDeliveryRequestFingerprint({
      version: 1,
      intent,
      text,
      recipientAgentIds: [...inferredRecipientAgentIds].sort(),
      artifactIds: artifactIds ?? [],
      document: documentTitle && documentContent
        ? { title: documentTitle, content: documentContent, mediaType: "text/markdown" }
        : null,
      citations,
      urgency: v3Urgency ?? "ordinary",
    });
    const requestFingerprint = createHash('sha256').update(JSON.stringify({
      baseRequestFingerprint, steeringInjectionId: suppliedSteeringFence ?? null, taskDelivery: taskDelivery ?? null,
      ...(messagePurpose ? { messagePurpose } : {}),
      ...(terminalResults ? { terminalResults } : {}),
      ...(taskResults ? { taskResults, taskResultsReplySourceEventId } : {}),
      ...(assistantCorrectionSourceEventId ? { assistantCorrectionSourceEventId, assistantCorrectionChoices, assistantCorrectionAnswerEventId } : {}),
    })).digest('hex');
    const requestedIdempotencyKey = request.body?.idempotencyKey?.trim();
    if (requestedIdempotencyKey && requestedIdempotencyKey.length > 200) {
      return reply.code(400).send({ error: "idempotencyKey must be 200 characters or fewer" });
    }
    // Probe the original inferred-reply receipt even when a retry now names
    // its route explicitly (the Run may have acquired another reply route).
    const replayIdempotencyKey = requestedIdempotencyKey ?? derivedRunActionKey(capability.runId, "reply", {
      authority: selectedReplyAuthority,
      fingerprint: candidateRequiredReplyFingerprint,
    });
    const requestedReceiptKey = replayIdempotencyKey
      ? `${capability.runId}:${intent}:${replayIdempotencyKey}`
      : undefined;
    const requestedCommunicationEventId = requestedReceiptKey
      ? `runtime-${createHash("sha256").update(`${currentAuthor?.projectId ?? "unknown"}\0${requestedReceiptKey}`).digest("hex")}`
      : undefined;
    const requestedReplay = requestedCommunicationEventId
      ? coordinationV3.runtimeCommunication(requestedCommunicationEventId)
      : undefined;
    const requestedReplayPayload = requestedReplay?.payload &&
      typeof requestedReplay.payload === "object" &&
      !Array.isArray(requestedReplay.payload)
      ? requestedReplay.payload as {
          requestFingerprint?: unknown;
          requiredReplyFingerprint?: unknown;
          communication?: CommunicationEvent;
          assistantTaskResults?: ReturnType<typeof assistantTaskResultCoverage>[];
        }
      : undefined;
    if (requestedReplayPayload?.requestFingerprint && requestedReplayPayload.requestFingerprint !== requestFingerprint) {
      return reply.code(409).send({ error: "runtime communication ID collision" });
    }
    // A current Task retry can settle new authority while a stale keyed retry
    // retains its read-only receipt.
    const keyedCoverage = requestedReplayPayload?.assistantTaskResults;
    const keyedTaskStore = keyedCoverage?.length ? context.assistantTaskStore() : undefined;
    const settleKeyedTaskReplay = Boolean((taskResults || terminalResults) && keyedTaskStore &&
      currentAuthor && capability.conversationId && suppliedSteeringFence === requiredSteeringFence &&
      keyedCoverage!.every(({taskId,resultKey}) => {
        const task = keyedTaskStore.get({agentId:capability.agentId,projectId:currentAuthor.projectId,
          conversationId:capability.conversationId!},taskId);
        return task && keyedTaskStore.verifiedResultKey(task) === resultKey;
      }));
    if (requestedReplay && requestedReplayPayload?.requestFingerprint && !settleKeyedTaskReplay) {
      const communication = requestedReplayPayload.communication;
      const replayAgentIds = [...new Set([
        ...(communication?.sender.kind === "agent" ? [communication.sender.agentId] : []),
        ...(requestedReplay.activations ?? []).map((activation) => activation.agentId),
      ])];
      const releaseReplayLease = communication?.conversationId
        ? leaseConversationDelivery(
            conversationDeliveryLeases,
            agentDeliveryLeases,
            communication.conversationId,
            replayAgentIds,
          )
        : leaseAgentDelivery(agentDeliveryLeases, replayAgentIds);
      try {
        await reconcileRuntimeCommunicationProjections({
          projectId: requestedReplay.projectId,
          communicationEventId: requestedReplay.id,
        });
      } catch {
        return reply.code(202).send({
          intent,
          eventId: requestedReplay.id,
          committed: true,
          recovering: true,
          replayed: true,
          ...(communication?.document?.artifactId
            ? { resultRef: `ponderosa://artifact/${communication.document.artifactId}` }
            : {}),
        });
      } finally {
        releaseReplayLease();
      }
      return {
        intent,
        eventId: requestedReplay.id,
        messageId: requestedReplay.id,
        replayed: true,
        ...(communication?.document?.artifactId
          ? { resultRef: `ponderosa://artifact/${communication.document.artifactId}` }
          : {}),
      };
    }
    const keyedReplayRequiredReplyFingerprint =
      typeof requestedReplayPayload?.requiredReplyFingerprint === "string"
        ? requestedReplayPayload.requiredReplyFingerprint
        : undefined;
    try {
      coordinationV3.requireCurrentPromptInjection(runAuthorization(capability), suppliedSteeringFence ?? null);
    } catch (error) {
      return reply.code(409).send({
        error: error instanceof Error ? error.message : "output prompt authority is invalid",
        ...(discloseSteeringFence ? { requiredSteeringInjectionId: requiredSteeringFence } : {}),
      });
    }
    const pendingRequiredReplyAuthorities = coordinationV3.requiredReplyAuthoritiesForRun(capability.runId);
    const interimRoutes = new Set(coordinationV3.requiredReplyObligationsForRun(capability.runId)
      .filter(o => o.state === 'pending' && o.deliveryPhase === 'final' && o.interimCommunicationId)
      .map(o => requiredReplyAuthorityKey(o.replyAuthority)));
    // An initial/interim receipt must not fence out the exact task's later
    // final reply on this same Run. Already-final fingerprints stay fenced.
    const routeKey = requiredReplyAuthorityKey(selectedReplyAuthority);
    const previousRequestFingerprint = replyRequest.publishedReplyFingerprint ?? capability.requiredReplyFingerprints?.[replyRequest.key];
    const publishedReplyFingerprints = previousRequestFingerprint && !interimRoutes.has(routeKey)
      ? { [routeKey]: previousRequestFingerprint }
      : {};
    const {
      selectedReplyAuthorityKey,
      requiredReplyAction,
    } = selectsRequiredReply({
      inferredReply,
      selectedReplyAuthority,
      pendingReplyAuthorities: pendingRequiredReplyAuthorities,
      publishedReplyFingerprints,
      requestedIdempotencyKey,
      candidateReplyFingerprint: candidateRequiredReplyFingerprint,
      keyedReplayRequiredReplyFingerprint,
      steeringFenceMatches: !requiredSteeringFence || suppliedSteeringFence === requiredSteeringFence,
    });
    const inferredReplyFingerprint = requiredReplyAction && !taskResults && !assistantProgress
      ? candidateRequiredReplyFingerprint
      : undefined;
    const nativeReply = active?.voiceReply;
    const nativeSnapshot = nativeReply?.snapshot;
    if (!replyStream && inferredReplyFingerprint && !taskDelivery && nativeReply?.nativeSource &&
        nativeSnapshot?.publication?.kind === "message" && nativeSnapshot.publication.intent === intent &&
        active?.nativeTextReplyCurrent?.() && active.validateVoiceReplyCommit?.() &&
        replyRequest.sourceActivationIds.length === 1 && replyRequest.sourceActivationIds[0] === nativeReply.nativeSource.activationId) {
      // An explicit publication that satisfies this exact pending obligation
      // adopts the host preview. A tool caller cannot pass a stream identity.
      nativeSource = nativeReply.nativeSource;
      replyStream = {streamId:nativeSnapshot.streamId,sourceId:nativeSnapshot.messageId,
        runId:nativeSnapshot.runId,fence:nativeSnapshot.fence};
    }
    const previousRequiredReplyFingerprint = requiredReplyAction
      ? publishedReplyFingerprints[selectedReplyAuthorityKey]
      : undefined;
    if (inferredReplyFingerprint && previousRequiredReplyFingerprint && previousRequiredReplyFingerprint !== inferredReplyFingerprint) {
      return reply.code(409).send({ error: "this request already has its required reply; supply an idempotencyKey for an additional advanced communication" });
    }
    const idempotencyKey = requestedIdempotencyKey || (inferredReplyFingerprint
      ? derivedRunActionKey(capability.runId, "reply", {
          authority: selectedReplyAuthority,
          fingerprint: inferredReplyFingerprint,
        })
      : undefined);
    const receiptKey = idempotencyKey ? `${capability.runId}:${intent}:${idempotencyKey}` : undefined;
    const progressOwner = currentAuthor && capability.conversationId
      ? {agentId:capability.agentId,projectId:currentAuthor.projectId,conversationId:capability.conversationId}
      : undefined;
    const readTaskProgress = () => {
      if (!taskProgress || !progressOwner ||
          workspace.getPreferences().outputApps?.speakerAgentId !== progressOwner.agentId ||
          new CapabilityPolicyStore(store.sqlite).resolveForAgent(progressOwner.agentId, capability.runId)
            .restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead)) return;
      const task = context.assistantTaskStore()?.get(progressOwner,taskProgress.taskId);
      if (task && (task.corrections?.at(-1)?.revision ?? task.instructionRevision ?? 1) === taskProgress.instructionRevision) {
        return task;
      }
    };
    const progressTask = taskProgress ? readTaskProgress() : undefined;
    if (taskProgress && !progressTask) {
      return reply.code(409).send({error:"The Task progress revision is unavailable. Reload the current Task."});
    }
    const progressEventId = progressTask && taskProgress ? "assistant-task-progress-" + createHash("sha256")
      .update(JSON.stringify([1, progressTask.projectId, progressTask.conversationId, progressTask.agentId,
        progressTask.communicationEventId, progressTask.id, taskProgress.instructionRevision, taskProgress.milestone]))
      .digest("hex") : undefined;
    const communicationEventId = progressEventId ?? (receiptKey
      ? `runtime-${createHash("sha256").update(`${currentAuthor?.projectId ?? "unknown"}\0${receiptKey}`).digest("hex")}`
      : randomUUID());
    const replay = requestedCommunicationEventId === communicationEventId
      ? requestedReplay
      : coordinationV3.runtimeCommunication(communicationEventId);
    const replayPayload = replay?.payload && typeof replay.payload === "object"
      ? replay.payload as { communication?: CommunicationEvent }
      : undefined;
    const replayCommunication = replayPayload?.communication ?? replay?.payload as CommunicationEvent | undefined;

    if (!replay) {
      try {
        coordinationV3.requireCurrentPromptInjection(runAuthorization(capability), suppliedSteeringFence ?? null);
      } catch (error) {
        return reply.code(409).send({
          error: error instanceof Error ? error.message : "output prompt authority is invalid",
          ...(discloseSteeringFence ? { requiredSteeringInjectionId: requiredSteeringFence } : {}),
        });
      }
    }

    if (!currentAuthor) {
      return reply.code(409).send({ error: "agent is no longer available" });
    }
    const conversation = capability.conversationId
      ? store.getConversation(capability.conversationId)
      : undefined;
    if (projectDeletionInProgress(currentAuthor.projectId)) {
      return reply.code(409).send({ error: "Project deletion is in progress" });
    }
    if (capability.conversationId &&
        (!conversation || conversation.projectId !== currentAuthor.projectId ||
          conversationDeletionInProgress(capability.conversationId) ||
          currentAuthor.conversationId !== capability.conversationId)) {
      return reply.code(409).send({ error: "agent Chat is no longer available" });
    }
    if (intent !== "direct_to_user" && !conversation) {
      return reply.code(409).send({ error: "agent is not linked to a conversation" });
    }
    const recipientAgents = intent === "collaboration"
      ? inferredRecipientAgentIds.map((agentId) => store.getAgent(agentId))
      : [];
    if (!replay && intent === "collaboration" && recipientAgents.some((agent) =>
      !agent || agent.projectId !== currentAuthor.projectId ||
      agent.conversationId !== capability.conversationId)) {
      return reply.code(409).send({ error: "collaboration recipient is no longer available in this Chat" });
    }
    const leasedAgentIds = [capability.agentId, ...inferredRecipientAgentIds];
    if (leasedAgentIds.some(agentDeletionInProgress)) {
      return reply.code(409).send({ error: "Agent deletion is in progress" });
    }
    const createdAt = replay?.createdAt ?? new Date().toISOString();
    const verifyTerminalResults = (): Array<{
      key: string; already?: string; replacesHandoff?: string; task?: AssistantTask; markdown: string;
    }> => {
      const speaker = workspace.getPreferences().outputApps?.speakerAgentId;
      const policies = new CapabilityPolicyStore(store.sqlite);
      const allowed = (ids: readonly string[]) => !ids.includes(CAPABILITY_IDS.workspaceRead);
      if (speaker !== capability.agentId || !capability.conversationId ||
          store.getAgent(speaker)?.conversationId !== capability.conversationId || !text ||
          !allowed(policies.resolveForAgent(speaker, capability.runId).restrictedCapabilityIds)) {
        throw Error("Only the current Assistant can report verified terminal results in its conversation");
      }
      const tasks = context.assistantTaskStore();
      const taskOwner = {agentId:speaker,projectId:currentAuthor.projectId,conversationId:capability.conversationId};
      if (taskResults) return taskResults.map(({taskId,receipt}) => {
        const task = tasks?.get(taskOwner,taskId);
        const verified = tasks && task && verifiedAssistantTaskResult(store,tasks,task);
        if (!task || !verified || receipt !== verified.reference.receipt) {
          throw Error("The Task result is unavailable or its receipt changed. Reload each authorized Task and use its current taskResultRef.");
        }
        const title = assistantProjectTitle(task.outcome).replace(/[\\`*_[\]{}<>!#|]/gu, "\\$&");
        const link = `/assistant#assistant-task=${encodeURIComponent(task.id)}`;
        const receiptLink = assistantTaskReceiptPath(task.id,receipt);
        return {key:verified.key,task,already:verified.already,
          markdown:`**${title}**\n\n${task.result}\n\n[Verified Task evidence](${link}) · [Saved receipt](${receiptLink}) · Published ${createdAt}`};
      });
      return (terminalResults ?? []).map(({requestId, version}, index) => {
        const result = requestResultVersion(store, requestId, version);
        const owner = result?.chatId ? activeChatResourceOwner(store, "chat", result.chatId) : undefined;
        const worker = result && store.getAgent(result.agentId);
        if (!result?.chatId || !result.text?.trim() || !owner || owner.executionId ||
            owner.projectId !== result.projectId || worker?.conversationId !== result.chatId ||
            !activeChatResourceOwner(store, "agent", result.agentId) ||
            projectDeletionInProgress(result.projectId) || conversationDeletionInProgress(result.chatId) ||
            agentDeletionInProgress(result.agentId) ||
            !allowed(policies.resolveForChat(result.chatId).restrictedCapabilityIds) ||
            !allowed(policies.resolveForAgent(result.agentId).restrictedCapabilityIds)) {
          throw Error("Exact terminal Request result unavailable");
        }
        const {key,task} = assistantRequestDeliveryKey(store,tasks,taskOwner,requestId,version,text);
        const covered = reportedAssistantResult(store, speaker, key);
        // A passive handoff covers the digest, while its first operator milestone owns publication.
        const replacesHandoff = covered && result.requesterId === speaker && key === requestResultKey(requestId, version) &&
          covered === requestUpdateCommunicationEventId(result.projectId, requestId, result.updateId) ? covered : undefined;
        const already = replacesHandoff ? undefined : covered;
        if (already && !task && already !== communicationEventId) throw Error(`Terminal result already reported: ${key}`);

        let evidenceLink = assistantWorkLink({...owner, id:result.chatId}, result.agentId, `request:${requestId}`);
        if (result.artifactId) {
          const artifact = coordinationV3.runtimeArtifact(result.artifactId);
          const product = owner.branchId ? "branches" : "dev";
          if (artifact?.projectId !== result.projectId || artifact.ownerKind !== "request_update" ||
              artifact.ownerId !== result.updateId || !artifactInProduct(store, result.projectId, result.artifactId, product)) {
            throw Error("Exact terminal Request result file unavailable");
          }
          const prefix = product === "branches" ? "/api/branches/engine" : "/api";
          evidenceLink = `${prefix}/projects/${encodeURIComponent(result.projectId)}/artifacts/${encodeURIComponent(result.artifactId)}/download`;
        }
        return {key, task, already, replacesHandoff, markdown: `[Verified result ${index + 1}](${evidenceLink})`};
      });
    };
    let verifiedResults: ReturnType<typeof verifyTerminalResults> = [];
    try {
      if (terminalResults || taskResults) verifiedResults = verifyTerminalResults();
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "Terminal results unavailable" });
    }
    if (settleKeyedTaskReplay || verifiedResults.some(result => result.already && result.already !== communicationEventId)) {
      const replayId = verifiedResults[0]?.already;
      const prior = replayId ? coordinationV3.runtimeCommunication(replayId)?.payload as
        {taskResultsReplySourceEventId?: string; communication?: CommunicationEvent} | undefined : undefined;
      if (!replayId || (taskResultsReplySourceEventId && prior?.taskResultsReplySourceEventId !== taskResultsReplySourceEventId) ||
          !verifiedResults.every(result=>result.task && result.already===replayId)) {
        return reply.code(409).send({error:"Some results already have a canonical publication. Publish only the fresh results."});
      }
      try {
        store.sqlite.transaction(() => {
          const current = verifyTerminalResults();
          for (const [index, entry] of current.entries()) {
            if (!entry.task || entry.already !== replayId ||
                entry.task.revision !== verifiedResults[index]?.task?.revision) {
              throw Error("Verified result coverage changed");
            }
            commitAssistantTaskResult(store,coordinationV3,entry.task,entry.key,replayId,new Date().toISOString(),
              runAuthorization(capability),suppliedSteeringFence ?? null);
          }
          if (taskResultsReplySourceEventId) coordinationV3.settleVerifiedAssistantReply({
            runAuthorization:runAuthorization(capability),steeringInjectionId:suppliedSteeringFence ?? null,
            projectId:currentAuthor.projectId,conversationId:capability.conversationId!,
            sourceEventId:taskResultsReplySourceEventId,communicationId:replayId,currentRunOnly:true,
          });
        }).immediate();
      } catch (error) {
        return reply.code(409).send({error:(error as Error).message});
      }
      const artifactId = prior?.communication?.document?.artifactId;
      const receipt = {intent,eventId:replayId,replayed:true,
        ...(artifactId ? {resultRef:`ponderosa://artifact/${artifactId}`} : {})};
      try {
        await reconcileRuntimeCommunicationProjections({projectId:currentAuthor.projectId,communicationEventId:replayId});
      } catch {
        return reply.code(202).send({...receipt,committed:true,recovering:true});
      }
      return {...receipt,messageId:replayId};
    }
    const taskResultPublication = verifiedResults.some(result => result.task);
    if (taskResultPublication && (taskDelivery || replyStream)) {
      return reply.code(409).send({error:"Publish verified Task results separately from a streamed reply or taskDelivery outcome"});
    }
    const messageContent = taskResults
      ? `${text}\n\n${verifiedResults.map(result=>result.markdown).join("\n\n")}`
      : verifiedResults.length
      ? `${verifiedResults.map(result => result.markdown).join(" · ")}\n\n${text}`
      : intent === "broadcast" ? scopedText : text;
    if (verifiedResults.length && Buffer.byteLength(messageContent, "utf8") > LONG_TEXT_MAX_UTF8_BYTES) {
      return reply.code(413).send({ error: "Milestone with verified result links exceeds the 8 MiB limit" });
    }
    const priorTextArtifact = replay && coordinationV3.runtimeArtifact(communicationArtifactId(communicationEventId, "long_text"));
    const messageNeedsArtifact = shouldBackTextWithArtifact(messageContent) ||
      Boolean(priorTextArtifact && priorTextArtifact.projectId === currentAuthor.projectId &&
        priorTextArtifact.ownerKind === "communication" && priorTextArtifact.ownerId === communicationEventId);
    if (verifiedResults.length && documentContent && documentContent !== messageContent && messageNeedsArtifact) {
      return reply.code(400).send({ error: "Send the separate document independently so the verified results remain visible" });
    }
    const releaseDeliveryLease = conversation
      ? leaseConversationDelivery(
          conversationDeliveryLeases,
          agentDeliveryLeases,
          conversation.id,
          leasedAgentIds,
        )
      : leaseAgentDelivery(agentDeliveryLeases, leasedAgentIds);
    const preparedArtifacts: PreparedCommunicationArtifact[] = [];
    let artifactsCommitted = false;
    try {
    const explicitDocumentMatchesMessage = Boolean(documentContent && documentContent === messageContent);
    let messageArtifact: PreparedCommunicationArtifact | undefined;
    let explicitDocumentArtifact: PreparedCommunicationArtifact | undefined;
    try {
      if (messageNeedsArtifact) {
        messageArtifact = await stageCommunicationArtifact({
          projectId: currentAuthor.projectId,
          communicationId: communicationEventId,
          role: "long_text",
          title: explicitDocumentMatchesMessage && documentTitle ? documentTitle : `${currentAuthor.title} response`,
          content: messageContent,
          originAgentId: capability.agentId,
          executionId: capability.runId,
          createdAt,
        });
        preparedArtifacts.push(messageArtifact);
      }
      if (documentTitle && documentContent && (!explicitDocumentMatchesMessage || !messageArtifact)) {
        explicitDocumentArtifact = await stageCommunicationArtifact({
          projectId: currentAuthor.projectId,
          communicationId: communicationEventId,
          role: "document",
          title: documentTitle,
          content: documentContent,
          originAgentId: capability.agentId,
          executionId: capability.runId,
          createdAt,
        });
        preparedArtifacts.push(explicitDocumentArtifact);
      }
    } catch (error) {
      const status = error instanceof AssetError ? error.statusCode : 409;
      return reply.code(status).send({ error: error instanceof Error ? error.message : "long-text artifact staging failed" });
    }
    const primaryArtifact = documentTitle
      ? (explicitDocumentMatchesMessage ? messageArtifact ?? explicitDocumentArtifact : explicitDocumentArtifact)
      : messageArtifact;
    const document = primaryArtifact ? {
      id: replayCommunication?.document?.id ?? primaryArtifact.id,
      artifactId: primaryArtifact.id,
      ...(replayCommunication?.document?.presentation
        ? { presentation: replayCommunication.document.presentation }
        : !replay ? { presentation: documentTitle && !(verifiedResults.length && primaryArtifact === messageArtifact)
          ? "attachment" as const : "inline" as const } : {}),
      title: primaryArtifact.title,
      mediaType: "text/markdown" as const,
      byteLength: primaryArtifact.byteLength,
      authorAgentId: capability.agentId,
      executionId: capability.runId,
      createdAt,
    } : undefined;
    // The stable artifact reference remains in structured document metadata and
    // tool results. Do not leak the internal ponderosa:// URI into chat prose.
    const publishedText = messageArtifact ? "" : messageContent;
    if (intent === "direct_to_user") {
      const proposedCommunication: CommunicationEvent = {
        eventId: communicationEventId,
        ...(replyStream?{replyStream}:{}),
        schemaVersion: 2,
        projectId: currentAuthor.projectId,
        ...(capability.conversationId ? { conversationId: capability.conversationId } : {}),
        sender: { kind: "agent", agentId: capability.agentId, executionId: capability.runId },
        intent: "user_dm",
        audience: { kind: "user_agent", userId: "local-operator", agentId: capability.agentId },
        text: publishedText,
        ...(artifactIds?.length ? { artifactIds } : {}),
        ...(document ? { document } : {}),
        ...(citations.length ? { citations } : {}),
        createdAt,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      };
      let intake;
      let publishedReplyKey = replyRequest.key;
      try {
        if (active?.voiceReply && (!active.voiceReply.nativeSource || nativeSource) && (await active.validateVoiceReplyContext?.() === false || active.validateVoiceReplyCommit?.() === false)) {
          return reply.code(409).send({ error: "Memory changed during the voice reply; start a fresh turn" });
        }
        if (!nativeTextCommitCurrent()) return reply.code(409).send({ error: "Native text reply authority changed before publication" });
        const publishDirect = (sourceIds = replyRequest.sourceActivationIds, assistantCorrectionPromptId?: string) => new ModeratorFollowups(store,coordinationV3).recordModeratorPublication(proposedCommunication,()=>coordinationV3.recordRuntimeCommunication({
          id: proposedCommunication.eventId,
          projectId: currentAuthor.projectId,
          sender: proposedCommunication.sender,
          intent: proposedCommunication.intent,
          audience: proposedCommunication.audience,
          payload: {
            communication: proposedCommunication,
            ...(terminalResults ? {terminalResults} : {}),
            ...(taskResultPublication ? {assistantTaskResults:verifiedResults.flatMap(result =>
              result.task ? [assistantTaskResultCoverage(result.task,result.key)] : [])} : {}),
            ...(taskResultsReplySourceEventId ? {taskResultsReplySourceEventId} : {}),
            ...(assistantCorrectionSourceEventId ? {assistantCorrectionSourceEventId, assistantCorrectionChoices, assistantCorrectionAnswerEventId, assistantCorrectionPromptId} : {}),
            ...(taskDelivery ? { taskDelivery } : {}),
            ...(assistantProgress ? { messagePurpose:"progress" } : {}),
            ...(taskProgress && progressTask ? {assistantTaskProgress:{
              ...taskProgress, sourceEventId:progressTask.communicationEventId, version:1,
            }} : {}),
            ...(!replay ? { requestFingerprint } : {}),
            ...(inferredReplyFingerprint && !taskResultPublication
              ? { requiredReplyFingerprint: inferredReplyFingerprint, requiredReplyRequestKey: publishedReplyKey, requiredReplySourceActivationIds: sourceIds }
              : {}),
          },
          ...(preparedArtifacts.length ? { artifacts: preparedArtifacts.map(runtimeArtifactMetadata) } : {}),
          scopeKey: capability.conversationId ? `conversation:${capability.conversationId}` : `agent:${capability.agentId}`,
          runAuthorization: runAuthorization(capability),
          ...(inferredReplyFingerprint && !taskResultPublication ? { satisfiesRequiredReply: true, requiredReplySourceActivationIds: sourceIds } : {}),
        steeringInjectionId: suppliedSteeringFence ?? null,
          ...(taskDelivery ? { taskDelivery } : {}),
          now: proposedCommunication.createdAt,
        }));
        intake = assistantCorrectionSourceEventId ? store.sqlite.transaction(() => {
          const authorization = runAuthorization(capability);
          coordinationV3.requireCurrentPromptInjection(authorization, suppliedSteeringFence ?? null);
          const prompt = coordinationV3.latestAcknowledgedPromptInjection(authorization.runId);
          const speaker = workspace.getPreferences().outputApps?.speakerAgentId;
          const restrictions = new CapabilityPolicyStore(store.sqlite).resolveForAgent(capability.agentId, capability.runId);
          const source = store.getCommunicationEvent(currentAuthor.projectId, assistantCorrectionSourceEventId);
          const scope = `conversation:${capability.conversationId}`;
          if (!prompt || !capability.conversationId || speaker !== capability.agentId ||
              restrictions.restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead) ||
              !inferredReplyFingerprint || !source || !source.text.trim() || source.document || source.attachments?.length ||
              source.sender.kind !== "user" ||
              source.conversationId !== capability.conversationId || source.intent !== "user_dm" ||
              source.audience.kind !== "user_agent" || source.audience.agentId !== capability.agentId ||
              source.sender.userId !== proposedCommunication.audience.userId) {
            throw Error("Task-target clarification requires the current Assistant and exact human input");
          }
          // The foreground declares unresolved intent in this typed publication. The
          // advisory classifier may be unavailable even for a valid human source.
          const admission = store.sqlite.prepare(`
            SELECT a.id FROM scheduler_prompt_injections injection
            JOIN json_each(injection.activation_ids_json) member
            JOIN agent_activations a ON a.id=member.value
            JOIN required_reply_obligations obligation ON obligation.source_activation_id=a.id
              AND obligation.run_id=injection.run_id AND obligation.state='pending'
            WHERE injection.id=? AND a.agent_id=? AND a.project_id=? AND a.scope_key=? AND a.kind='human_message'
              AND json_extract(a.payload_json,'$.assistantForegroundInput')=1
              AND json_extract(a.payload_json,'$.assistantAcknowledgementTaskId') IS NULL
              AND json_extract(a.payload_json,'$.communication.eventId')=?
          `).get(prompt.id,capability.agentId,currentAuthor.projectId,scope,assistantCorrectionAnswerEventId ?? assistantCorrectionSourceEventId) as {id:string} | undefined;
          if (!admission || !replyRequest.sourceActivationIds.includes(admission.id)) {
            throw Error("Task-target clarification requires the exact current unanswered human instruction");
          }
          const currentTask = store.sqlite.prepare(`
            SELECT id, revision, state FROM assistant_tasks
            WHERE id=? AND agent_id=? AND project_id=? AND conversation_id=?
          `);
          const readTask = (taskId: string) => currentTask.get(taskId,capability.agentId,currentAuthor.projectId,
            capability.conversationId) as {id:string;revision:number;state:string} | undefined;
          const active = (task: ReturnType<typeof readTask>) => task?.state === "open" || task?.state === "waiting";
          if (assistantCorrectionChoices!.some(choice => {
            const task = readTask(choice.taskId);
            return !task || !active(task) || task.revision !== choice.revision;
          })) throw Error("A proposed task choice is unavailable or changed. Load the current task revisions.");
          if (assistantCorrectionAnswerEventId) {
            const owner = {agentId:capability.agentId,projectId:currentAuthor.projectId,conversationId:capability.conversationId};
            const previous = correctionExchangeForAnswer(store.sqlite,owner,assistantCorrectionAnswerEventId);
            const answer = store.getCommunicationEvent(currentAuthor.projectId,assistantCorrectionAnswerEventId);
            const matches = correctionSelectionForAnswer(previous?.choices,answer?.text ?? "");
            const selected = matches?.length === 1 ? matches[0] : undefined;
            const task = selected ? readTask(selected.taskId) : undefined;
            if (previous?.sourceId !== assistantCorrectionSourceEventId || !matches ||
                !answer || answer.sender.kind !== "user" || answer.sender.userId !== source.sender.userId ||
                answer.conversationId !== capability.conversationId || answer.intent !== "user_dm" ||
                answer.audience.kind !== "user_agent" || answer.audience.agentId !== capability.agentId ||
                answer.document || answer.attachments?.length ||
                (selected && active(task) && task?.revision === selected.revision) ||
                store.sqlite.prepare(`SELECT 1 FROM assistant_tasks t, json_each(t.details_json,'$.corrections') c
                  WHERE t.agent_id=? AND t.project_id=? AND t.conversation_id=? AND json_extract(c.value,'$.sourceId')=?`)
                  .get(owner.agentId,owner.projectId,owner.conversationId,assistantCorrectionSourceEventId)) {
              throw Error("Choices can be refreshed only for the exact unresolved answer and original instruction");
            }
          }
          if (replyRequest.sourceActivationIds.length > 1) publishedReplyKey = JSON.stringify([replyRequest.key,admission.id]);
          const receipt = publishDirect([admission.id],prompt.id);
          const bound = coordinationV3.requiredReplyObligationsForRun(capability.v3SchedulerRunId)
            .some(item => item.sourceActivationId === admission.id && item.state === "satisfied" &&
              item.satisfiedCommunicationId === proposedCommunication.eventId);
          if (!bound) throw Error("Task-target clarification did not satisfy the exact human instruction");
          return receipt;
        }).immediate() : taskProgress ? store.sqlite.transaction(() => {
          coordinationV3.requireCurrentPromptInjection(runAuthorization(capability), suppliedSteeringFence ?? null);
          const task = readTaskProgress();
          if (!task || task.communicationEventId !== progressTask?.communicationEventId) {
            throw Error("The Task progress revision changed before publication");
          }
          // Replay the canonical milestone without replacing authored text or announcing it twice.
          if (coordinationV3.runtimeCommunication(proposedCommunication.eventId)) return {id:proposedCommunication.eventId,replayed:true};
          const tasks = context.assistantTaskStore()!;
          if (!["open","waiting"].includes(task.state) || tasks.verifiedResultKey(task)) {
            throw Error("The current Task no longer has a queued milestone");
          }
          const builder = task.assignments?.filter(item => item.role === "builder").at(-1);
          const correction = task.corrections?.at(-1);
          const requestId = builder?.instructionRevision === taskProgress.instructionRevision ? builder.requestId
            : correction ? correction.requestId : `assistant-assignment:${task.id}`;
          const admitted = requestId && coordinationV3.getRequest(requestId);
          if (!admitted || !task.watches.some(({event,commitment,target}) =>
            event === "terminal" && commitment === "follow_through" && target.kind === "request" && target.id === requestId)) {
            throw Error("A queued milestone requires committed Task admission");
          }
          return publishDirect();
        }).immediate() : (terminalResults || taskResults) ? store.sqlite.transaction(() => {
          const verified = verifyTerminalResults();
          if (verified.some((result, index) => result.markdown !== verifiedResults[index]?.markdown ||
              result.key !== verifiedResults[index]?.key || result.task?.revision !== verifiedResults[index]?.task?.revision)) {
            throw Error("Terminal results changed before publication");
          }
          if (verified.some(result => result.already && result.already !== communicationEventId)) {
            throw Error("Verified result was published concurrently. Retry to read its canonical receipt.");
          }
          const receipt = publishDirect();
          for (const {key, already, replacesHandoff, task} of new Map(verified.map(result => [result.key, result])).values()) {
            if (task) {
              commitAssistantTaskResult(store,coordinationV3,task,key,proposedCommunication.eventId,proposedCommunication.createdAt,
                runAuthorization(capability),suppliedSteeringFence ?? null);
              continue;
            }
            if (already) continue;
            if (replacesHandoff) {
              const replaced = store.sqlite.prepare(`UPDATE assistant_report_sources SET communication_id=?,reported_at=?
                WHERE speaker_agent_id=? AND source_key=? AND communication_id=?`)
                .run(proposedCommunication.eventId, proposedCommunication.createdAt, capability.agentId, key, replacesHandoff);
              if (replaced.changes !== 1) throw Error("Terminal result coverage changed before publication");
            } else {
              recordAssistantResult(store,capability.agentId,key,proposedCommunication.eventId,proposedCommunication.createdAt);
            }
          }
          if (taskResultsReplySourceEventId && !coordinationV3.settleVerifiedAssistantReply({
            runAuthorization:runAuthorization(capability), steeringInjectionId:suppliedSteeringFence ?? null,
            projectId:currentAuthor.projectId,conversationId:capability.conversationId!,
            sourceEventId:taskResultsReplySourceEventId,communicationId:proposedCommunication.eventId,currentRunOnly:true,
          },proposedCommunication.createdAt)) {
            throw Error("The report must answer the exact current, unblocked human reply obligation");
          }
          return receipt;
        }).immediate() : publishDirect();
        artifactsCommitted = true;
      } catch (error) {
        return reply.code(409).send({ error: error instanceof Error ? error.message : "message authorization failed" });
      }
      try {
        if (inferredReplyFingerprint && !taskResultPublication) {
          capability.requiredReplyFingerprints ??= {};
          capability.requiredReplyFingerprints[publishedReplyKey] = inferredReplyFingerprint;
          capability.inferredReplyCommunicationEventId = communicationEventId;
          coordinationV3.markContextRolloverVisibleResponseCommitted(capability.agentId, capability.runId);
        }
        await reconcileRuntimeCommunicationProjections({
          projectId: proposedCommunication.projectId,
          communicationEventId: proposedCommunication.eventId,
        });
      } catch {
        return reply.code(202).send({
          intent,
          eventId: proposedCommunication.eventId,
          committed: true,
          recovering: true,
          replayed: intake.replayed,
          ...(primaryArtifact ? { resultRef: `ponderosa://artifact/${primaryArtifact.id}` } : {}),
        });
      }
      return {
        intent,
        eventId: proposedCommunication.eventId,
        messageId: proposedCommunication.eventId,
        replayed: intake.replayed,
        ...(primaryArtifact ? { resultRef: `ponderosa://artifact/${primaryArtifact.id}` } : {}),
      };
    }
    if (!capability.conversationId) {
      return reply.code(409).send({ error: "agent is not linked to a conversation" });
    }
    if (currentAuthor.conversationId !== capability.conversationId) {
      return reply.code(409).send({ error: "agent is no longer an active member of this conversation" });
    }
    let renderedText = publishedText;
    let routing: { intents: ConversationDeliveryIntent[]; blocked: Array<{ handle: string; reason: string }> } = { intents: [], blocked: [] };
    if (intent === "collaboration") {
      const recipientAgentIds = inferredRecipientAgentIds;
      if (!Array.isArray(recipientAgentIds) || recipientAgentIds.length === 0) {
        return reply.code(400).send({ error: "collaboration requires at least one recipientAgentId" });
      }
      if (recipientAgentIds.length > 100) return reply.code(400).send({ error: "collaboration supports at most 100 recipients" });
      const resolved = resolveExplicitCollaborationIntents(
        capability.conversationId,
        capability.agentId,
        recipientAgentIds,
        publishedText,
        capability.mentionDepth,
        capability.mentionTrail,
      );
      if (resolved.error) return reply.code(400).send({ error: resolved.error });
      renderedText = resolved.text;
      routing = { intents: resolved.intents, blocked: [] };
    }
    const correlatedRequesterIds = intent === "collaboration" && !actionableCollaboration
      ? new Set(coordinationV3.requesterIdsForRun(
        capability.v3SchedulerRunId,
        capability.agentId,
      ))
      : new Set<string>();
    const passiveRecipientAgentIds = new Set(routing.intents.flatMap((delivery) =>
      correlatedRequesterIds.has(delivery.targetAgentId) ? [delivery.targetAgentId] : []));
    const actionableRoutingIntents = routing.intents.filter(
      (delivery) => !passiveRecipientAgentIds.has(delivery.targetAgentId),
    );
    const channel = intent === "broadcast" ? "main" : "collaboration";
    const proposedCommunication: CommunicationEvent = intent === "broadcast" ? {
      eventId: communicationEventId,
      ...(replyStream?{replyStream}:{}),
      schemaVersion: 2,
      projectId: currentAuthor.projectId,
      conversationId: capability.conversationId,
      sender: { kind: "agent", agentId: capability.agentId, executionId: capability.runId },
      intent,
      audience: { kind: "organization", organizationId: currentAuthor.projectId },
      text: publishedText,
      ...(artifactIds?.length ? { artifactIds } : {}),
      ...(document ? { document } : {}),
      ...(citations.length ? { citations } : {}),
      createdAt,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    } : {
      eventId: communicationEventId,
      ...(replyStream?{replyStream}:{}),
      schemaVersion: 2,
      projectId: currentAuthor.projectId,
      conversationId: capability.conversationId,
      sender: { kind: "agent", agentId: capability.agentId, executionId: capability.runId },
      intent,
      audience: { kind: "agents", agentIds: routing.intents.map((item) => item.targetAgentId) as [string, ...string[]] },
      audienceSelector: routing.intents.some((item) => item.audience === "everyone") ? "everyone" : "mention",
      text: publishedText,
      ...(artifactIds?.length ? { artifactIds } : {}),
      ...(document ? { document } : {}),
      ...(citations.length ? { citations } : {}),
      createdAt,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
    let intake;
    try {
      if ((nativeSource && await active?.validateVoiceReplyContext?.() !== true) || !nativeTextCommitCurrent()) {
        return reply.code(409).send({ error: "Native text reply authority changed before publication" });
      }
      const inputSequence = intent === "collaboration"
        ? acknowledgedInputSequence(store.sqlite, capability.runId, suppliedSteeringFence) : undefined;
      intake = coordinationV3.recordRuntimeCommunication({
        id: proposedCommunication.eventId,
        projectId: currentAuthor.projectId,
        sender: proposedCommunication.sender,
        intent: proposedCommunication.intent,
        audience: proposedCommunication.audience,
        payload: {
          communication: proposedCommunication,
          ...(taskDelivery ? { taskDelivery } : {}),
          ...(!replay ? { requestFingerprint } : {}),
          ...(inferredReplyFingerprint
            ? { requiredReplyFingerprint: inferredReplyFingerprint, requiredReplyRequestKey: replyRequest.key, requiredReplySourceActivationIds: replyRequest.sourceActivationIds }
            : {}),
          ...(intent === "collaboration" ? {
            dispatch: { text: renderedText },
            ...(inputSequence !== undefined ? { acknowledgedInputSequence: inputSequence } : {}),
          } : {}),
        },
        ...(preparedArtifacts.length ? { artifacts: preparedArtifacts.map(runtimeArtifactMetadata) } : {}),
        scopeKey: capability.conversationId ? `conversation:${capability.conversationId}` : `agent:${capability.agentId}`,
        runAuthorization: runAuthorization(capability),
        ...(inferredReplyFingerprint ? { satisfiesRequiredReply: true, requiredReplySourceActivationIds: replyRequest.sourceActivationIds } : {}),
        steeringInjectionId: suppliedSteeringFence ?? null,
        ...(taskDelivery ? { taskDelivery } : {}),
        ...(intent === "collaboration" ? {
          activations: actionableRoutingIntents.map((delivery, index) => ({
            agentId: delivery.targetAgentId,
            kind: v3Urgency === "urgent" ? "urgent_message" : "ordinary_message",
            priority: v3Urgency === "urgent" ? 90 : actionableCollaboration ? 80 : 50,
            dispatchPolicy: actionableCollaboration ? "steer_or_run" as const : "next_run" as const,
            promptClass: v3Urgency === "urgent" ? "blocker" as const : "ordinary" as const,
            dedupeKey: `communication:${proposedCommunication.eventId}:${delivery.targetAgentId}:${index}`,
          })),
        } : {}),
        now: proposedCommunication.createdAt,
      });
      artifactsCommitted = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "message authorization failed";
      return reply.code(message.includes("scope") ? 409 : 403).send({ error: message });
    }
    try {
      if (inferredReplyFingerprint) {
        capability.requiredReplyFingerprints ??= {};
        capability.requiredReplyFingerprints[replyRequest.key] = inferredReplyFingerprint;
        capability.inferredReplyCommunicationEventId = communicationEventId;
        coordinationV3.markContextRolloverVisibleResponseCommitted(capability.agentId, capability.runId);
      }
      await reconcileRuntimeCommunicationProjections({
        projectId: proposedCommunication.projectId,
        communicationEventId: proposedCommunication.eventId,
      });
    } catch {
      try { notifyScheduler(); } catch { /* the committed response remains recoverable */ }
      return reply.code(202).send({
        intent,
        eventId: proposedCommunication.eventId,
        committed: true,
        recovering: true,
        replayed: intake.replayed,
        ...(primaryArtifact ? { resultRef: `ponderosa://artifact/${primaryArtifact.id}` } : {}),
        ...(passiveRecipientAgentIds.size ? { passiveRecipientAgentIds: [...passiveRecipientAgentIds].sort() } : {}),
      });
    }
    let message;
    try {
      message = store.getConversationMessages(capability.conversationId, channel)
        .find((candidate) => candidate.communicationEventId === proposedCommunication.eventId);
    } catch {
      try { notifyScheduler(); } catch { /* the committed response remains recoverable */ }
      return reply.code(202).send({
        intent,
        eventId: proposedCommunication.eventId,
        committed: true,
        recovering: true,
        replayed: intake.replayed,
        ...(primaryArtifact ? { resultRef: `ponderosa://artifact/${primaryArtifact.id}` } : {}),
        ...(passiveRecipientAgentIds.size ? { passiveRecipientAgentIds: [...passiveRecipientAgentIds].sort() } : {}),
      });
    }
    if (intent === "collaboration") {
      try {
        for (const delivery of routing.intents) {
          publishCoordinationV3Changed(delivery.targetAgentId, {
            conversationIds: [capability.conversationId],
          });
        }
        notifyScheduler();
        appendBlockedMentionWarnings(capability.conversationId, routing.blocked);
      } catch { /* durable communication remains authoritative */ }
    }
    return {
      intent,
      eventId: proposedCommunication.eventId,
      messageId: message?.id ?? proposedCommunication.eventId,
      replayed: intake.replayed,
      ...(primaryArtifact ? { resultRef: `ponderosa://artifact/${primaryArtifact.id}` } : {}),
      ...(passiveRecipientAgentIds.size ? { passiveRecipientAgentIds: [...passiveRecipientAgentIds].sort() } : {}),
    };
    } finally {
      if (!artifactsCommitted) {
        for (const artifact of preparedArtifacts) {
          cleanupUncommittedCommunicationArtifact({
            projectId: currentAuthor.projectId,
            artifact,
            runtimeArtifact: (artifactId) => coordinationV3.runtimeArtifact(artifactId),
            removeRuntimeArtifactReservation,
          });
        }
      }
      releaseDeliveryLease();
    }
  });

  app.post<{ Params: { id: string }; Body: { idempotencyKey?: string; createJoin?: boolean; retryHeldContext?: boolean } }>(
    "/api/requests/:id/retry",
    async (request, reply) => {
      if (request.body !== undefined && (!request.body || typeof request.body !== "object" || Array.isArray(request.body))) {
        return reply.code(400).send({ error: "retry body must be an object" });
      }
      if (request.body && Object.keys(request.body).some((key) => !["idempotencyKey", "createJoin", "retryHeldContext"].includes(key))) {
        return reply.code(400).send({ error: "unknown retry field" });
      }
      if (request.body?.idempotencyKey !== undefined && typeof request.body.idempotencyKey !== "string") {
        return reply.code(400).send({ error: "idempotencyKey must be a string" });
      }
      if (request.body?.createJoin !== undefined && typeof request.body.createJoin !== "boolean") {
        return reply.code(400).send({ error: "createJoin must be a boolean" });
      }
      if (request.body?.retryHeldContext !== undefined && typeof request.body.retryHeldContext !== "boolean")
        return reply.code(400).send({error:"retryHeldContext must be a boolean"});
      if (request.body?.retryHeldContext && request.body.createJoin !== undefined)
        return reply.code(400).send({error:"A held original Request cannot create a new join"});
      const original = coordinationV3.getRequest(request.params.id);
      if (!original) return reply.code(404).send({ error: "request not found" });
      if (request.body?.retryHeldContext) {
        const key=request.body.idempotencyKey?.trim();
        if(!key || key.length>200)return reply.code(400).send({error:"idempotencyKey must be 1 to 200 characters"});
        const requester=original.requesterAgentId?store.getAgent(original.requesterAgentId):undefined;
        const recipient=store.getAgent(original.recipientAgentId);
        const conversation=original.conversationId?store.getConversation(original.conversationId):undefined;
        const participants=[...(requester?[requester.id]:[]),...(recipient?[recipient.id]:[])];
        if (!recipient || (original.requesterAgentId && !requester) || projectDeletionInProgress(original.projectId) ||
            participants.some(agentDeletionInProgress) || (original.conversationId &&
              (conversationDeletionInProgress(original.conversationId)||!conversation||conversation.projectId!==original.projectId)) ||
            [requester,recipient].some(agent=>agent && agent.projectId!==original.projectId))
          return reply.code(409).send({error:"request participants are no longer available"});
        const release=conversation ? leaseConversationDelivery(conversationDeliveryLeases,agentDeliveryLeases,conversation.id,participants)
          : leaseAgentDelivery(agentDeliveryLeases,participants);
        try {
          if(projectDeletionInProgress(original.projectId) || participants.some(id=>agentDeletionInProgress(id)||!store.getAgent(id)) ||
              (original.conversationId && (conversationDeletionInProgress(original.conversationId)||!store.getConversation(original.conversationId))))
            return reply.code(409).send({error:"request participants are no longer available"});
          const result=coordinationV3.retryHeldSettingsTransitionRequest({projectId:original.projectId,requestId:original.id,idempotencyKey:key});
          if(!result.accepted||!result.activationId)return reply.code(409).send({error:"The original Request is no longer safely retryable"});
          // An accepted retry is a recheck, not verified context recovery.
          try{
            for(const id of participants)publishCoordinationV3Changed(id,{conversationIds:original.conversationId?[original.conversationId]:[]});
            notifyScheduler();
          }catch{/* durable result remains authoritative */}
          return {requestIds:[original.id],retryOfRequestId:original.id,replayed:result.replayed};
        } catch(error) {
          return reply.code(409).send({error:error instanceof Error?error.message:"Request retry failed"});
        } finally {release();}
      }
      if (coordinationV3.settingsTransitionRequestHold({projectId:original.projectId,requestId:original.id}))
        return reply.code(409).send({error:"The original Request has a context handoff hold; review its Work details."});
      if (!["blocked", "expired", "outcome_unknown", "failed", "recipient_unavailable"].includes(original.state)) {
        return reply.code(409).send({ error: "only blocked, expired, uncertain, or failed requests can be retried" });
      }
      const idempotencyKey = request.body?.idempotencyKey?.trim() || `retry:${original.id}`;
      if (idempotencyKey.length > 200) return reply.code(400).send({ error: "idempotencyKey must be 200 characters or fewer" });
      const requestId = `${original.id}:retry:${createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 16)}`;
      const originalPayload = original.payload && typeof original.payload === "object"
        ? original.payload as Record<string, unknown>
        : undefined;
      const payload = originalPayload
        ? { ...originalPayload, recoveryInstruction: "Audit current state before executing; do not blindly replay prior side effects." }
        : { text: String(original.payload ?? ""), recoveryInstruction: "Audit current state before executing; do not blindly replay prior side effects." };
      const retryInput = {
        projectId: original.projectId,
        ...(original.conversationId ? { conversationId: original.conversationId } : {}),
        requesterAgentId: original.requesterAgentId,
        actorScope: "user:local-operator",
        idempotencyKey,
        rolloverRecoveryForRequestId: original.id,
        requests: [{
          requestId,
          recoveryOfRequestId: original.id,
          recipientAgentId: original.recipientAgentId,
          lifetime: { kind: "indefinite" as const },
          payload,
        }],
        ...(request.body?.createJoin === false
          ? {}
          : { join: { id: `${requestId}:join`, mode: "all" as const } }),
      };
      const retryStatus = coordinationV3.requestRetryStatus(original.id);
      if (retryStatus.successorRequestId) {
        if (retryStatus.successorRequestId === requestId) {
          try {
            return {
              ...coordinationV3.coordinate(retryInput),
              retryOfRequestId: original.id,
            };
          } catch (error) {
            return reply.code(409).send({ error: error instanceof Error ? error.message : "request retry replay failed" });
          }
        }
        return reply.code(409).send({ error: "this assignment already has a different recovery attempt" });
      }
      const requester = original.requesterAgentId ? store.getAgent(original.requesterAgentId) : undefined;
      const recipient = store.getAgent(original.recipientAgentId);
      if (!requester || !recipient) {
        return reply.code(409).send({ error: "request participants are no longer available" });
      }
      const conversation = original.conversationId ? store.getConversation(original.conversationId) : undefined;
      const leasedAgentIds = [requester.id, recipient.id];
      if (projectDeletionInProgress(original.projectId) ||
          (original.conversationId && (conversationDeletionInProgress(original.conversationId) ||
            !conversation || conversation.projectId !== original.projectId)) ||
          leasedAgentIds.some(agentDeletionInProgress)) {
        return reply.code(409).send({ error: "request participants are no longer available" });
      }
      const releaseDeliveryLease = conversation
        ? leaseConversationDelivery(conversationDeliveryLeases, agentDeliveryLeases, conversation.id, leasedAgentIds)
        : leaseAgentDelivery(agentDeliveryLeases, leasedAgentIds);
      try {
        const currentParticipants = leasedAgentIds.map((agentId) => store.getAgent(agentId));
        if (projectDeletionInProgress(original.projectId) || leasedAgentIds.some(agentDeletionInProgress) ||
            currentParticipants.some((agent) => !agent || agent.projectId !== original.projectId) ||
            (original.conversationId && (conversationDeletionInProgress(original.conversationId) ||
              !store.getConversation(original.conversationId)))) {
          return reply.code(409).send({ error: "request participants are no longer available" });
        }
        const result = coordinationV3.coordinate(retryInput);
        let recoveredRollover;
        try {
          recoveredRollover = coordinationV3.contextRolloverRecoveryForRequest(requestId);
        } catch {
          return reply.code(202).send({
            ...result,
            retryOfRequestId: original.id,
            committed: true,
            recovering: true,
          });
        }
        if (recoveredRollover) {
          try {
            resolveOperationalNotification(
              `context-rollover:${recoveredRollover.id}:confirmation-missing`,
            );
          } catch { /* the retry is already canonical */ }
        }
        const conversationIds = original.conversationId
          ? [original.conversationId]
          : [];
        try {
          publishCoordinationV3Changed(requester.id, { conversationIds });
          publishCoordinationV3Changed(recipient.id, { conversationIds });
          notifyScheduler();
        } catch { /* durable retry remains authoritative */ }
        return { ...result, retryOfRequestId: original.id };
      } catch (error) {
        return reply.code(409).send({ error: error instanceof Error ? error.message : "request retry failed" });
      } finally {
        releaseDeliveryLease();
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { idempotencyKey?: string; reason?: string } }>(
    "/api/requests/:id/cancel",
    async (request, reply) => {
      if (request.body !== undefined && (!request.body || typeof request.body !== "object" || Array.isArray(request.body))) {
        return reply.code(400).send({ error: "cancel body must be an object" });
      }
      if (request.body && Object.keys(request.body).some((key) => !["idempotencyKey", "reason"].includes(key))) {
        return reply.code(400).send({ error: "unknown cancel field" });
      }
      if (request.body?.idempotencyKey !== undefined && typeof request.body.idempotencyKey !== "string") {
        return reply.code(400).send({ error: "idempotencyKey must be a string" });
      }
      if (request.body?.reason !== undefined && typeof request.body.reason !== "string") {
        return reply.code(400).send({ error: "reason must be a string" });
      }
      const current = coordinationV3.getRequest(request.params.id);
      if (!current) return reply.code(404).send({ error: "request not found" });
      const key = request.body?.idempotencyKey?.trim() || `operator-cancel:${current.id}`;
      if (key.length > 200) return reply.code(400).send({ error: "idempotencyKey must be 200 characters or fewer" });
      const reason = request.body?.reason?.trim();
      try {
        const result = coordinationV3.updateRequest({
          requestId: current.id,
          updateId: `user:cancel:${createHash("sha256").update(`${current.projectId}\0${key}`).digest("hex")}`,
          kind: "cancelled",
          actor: { kind: "user", id: "local-operator" },
          payload: { reason: reason || "cancelled by operator" },
        });
        const conversationIds = current.conversationId
          ? [current.conversationId]
          : [];
        try {
          if (current.requesterAgentId) {
            publishCoordinationV3Changed(current.requesterAgentId, { conversationIds });
          }
          publishCoordinationV3Changed(current.recipientAgentId, { conversationIds });
          notifyScheduler();
        } catch { /* the cancellation is already canonical */ }
        return result;
      } catch (error) {
        return reply.code(409).send({ error: error instanceof Error ? error.message : "request cancellation failed" });
      }
    },
  );
}
