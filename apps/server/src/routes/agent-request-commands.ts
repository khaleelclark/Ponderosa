import { acknowledgedInputSequence, legacyRequestReplayFenceMatches } from "../request-steering-evidence.js";
import { assistantEditorialRequest, recordAssistantResult, reportedAssistantResult, requestResultKey, requestResultVersion } from "../assistant-result-delivery.js";
import {textReplyPublicationCorrelation} from "../reply-stream-publication.js";
import {
  PONDEROSA_UPDATE_REQUEST_TOOL,
  LONG_TEXT_MAX_UTF8_BYTES,
  REQUEST_UPDATE_TOOL_KINDS,
  canonicalizeProviderText,
  shouldBackTextWithArtifact,
  type CommunicationEvent,
  type CoordinationRequestUpdateKind,
} from "@ponderosa/core";
import type { AgentStore, CoordinationV3Store } from "@ponderosa/agents";
import type { FastifyInstance } from "fastify";
import type { ActiveRun, AgentMessageCapability } from "../app-contracts.js";
import {
  communicationArtifactId,
  communicationArtifactIdentity,
  requestArtifactText,
  type createCommunicationArtifactAuthority,
} from "../communication-artifacts.js";
import type { PreparedCommunicationArtifact } from "./conversation-deliveries.js";
import { derivedRunActionKey } from "../security.js";
import { leaseAgentDelivery, leaseConversationDelivery } from "../delivery-leases.js";
import {
  isRequestCommunicationHandoffKind,
  materializeRequestUpdateCommunication,
  requestUpdateCommunicationEventId,
} from "../request-update-communication.js";

type CommunicationArtifactAuthority = ReturnType<typeof createCommunicationArtifactAuthority>;

interface AgentRequestCommandRoutesContext {
  store: AgentStore;
  coordinationV3: CoordinationV3Store;
  agentMessageCapabilities: ReadonlyMap<string, AgentMessageCapability>;
  activeRuns: ReadonlyMap<string, ActiveRun>;
  projectDeletionInProgress(projectId: string): boolean;
  conversationDeletionInProgress(conversationId: string): boolean;
  agentDeletionInProgress(agentId: string): boolean;
  conversationDeliveryLeases: Map<string, number>;
  agentDeliveryLeases: Map<string, number>;
  capabilityMatchesCleanupRun(
    capability: AgentMessageCapability,
    run: ActiveRun | undefined,
  ): boolean;
  runAuthorization(capability: AgentMessageCapability): {
    runId: string;
    agentId: string;
    fencingToken: number;
  };
  projectCommunicationArtifact: CommunicationArtifactAuthority["projectCommunicationArtifact"];
  requestArtifactAccess: CommunicationArtifactAuthority["requestArtifactAccess"];
  runtimeArtifactMetadata: CommunicationArtifactAuthority["runtimeArtifactMetadata"];
  stageCommunicationArtifact: CommunicationArtifactAuthority["stageCommunicationArtifact"];
  removeRuntimeArtifactReservation(projectId: string, artifactId: string): void;
  recordCommunication(event: CommunicationEvent): CommunicationEvent;
  assistantSpeaker(): string | null | undefined;
  scheduleCommunicationReconciliation(projectId: string): void;
  projectCommunicationToAgentAudit(
    agentId: string,
    event: CommunicationEvent,
    renderedText: string,
  ): void;
  publishCoordinationV3Changed(
    agentId: string,
    options?: { conversationIds?: string[] },
  ): void;
  notifyScheduler(): void;
}

export function registerAgentRequestCommandRoutes(
  app: FastifyInstance,
  context: AgentRequestCommandRoutesContext,
): void {
  const {
    store,
    coordinationV3,
    agentMessageCapabilities,
    activeRuns,
    projectDeletionInProgress,
    conversationDeletionInProgress,
    agentDeletionInProgress,
    conversationDeliveryLeases,
    agentDeliveryLeases,
    capabilityMatchesCleanupRun,
    runAuthorization,
    projectCommunicationArtifact,
    requestArtifactAccess,
    runtimeArtifactMetadata,
    stageCommunicationArtifact,
    removeRuntimeArtifactReservation,
    recordCommunication,
    publishCoordinationV3Changed,
    notifyScheduler,
  } = context;

  app.post<{
    Body: { steeringInjectionId?: string; requestId?: string; updateId?: string; kind?: CoordinationRequestUpdateKind; text?: string; question?: string; inReplyToUpdateId?: string };
  }>("/api/agent-request-updates", async (request, reply) => {
    if (!coordinationV3) return reply.code(404).send({ error: "Communication V3 is not enabled" });
    const token = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const capability = token ? agentMessageCapabilities.get(token) : undefined;
    const active = capability ? activeRuns.get(capability.agentId) : undefined;
    if (!capability || !capabilityMatchesCleanupRun(capability, active) || active!.messageCapability !== token) {
      return reply.code(401).send({ error: "invalid or expired agent messaging capability" });
    }
    if (!capability.availableToolNames?.includes(PONDEROSA_UPDATE_REQUEST_TOOL.name)) {
      return reply.code(403).send({ error: "Request update tool is not authorized for this Run" });
    }
    const body = request.body as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "request update body must be an object" });
    }
    const candidate = body as Record<string, unknown>;
    const unknownFields = Object.keys(candidate).filter((key) =>
      !["steeringInjectionId", "requestId", "updateId", "kind", "text", "question", "inReplyToUpdateId"].includes(key));
    if (unknownFields.length) {
      return reply.code(400).send({ error: `unknown request update field(s): ${unknownFields.join(", ")}` });
    }
    for (const key of ["steeringInjectionId", "requestId", "updateId", "text", "question", "inReplyToUpdateId"] as const) {
      if (candidate[key] !== undefined && typeof candidate[key] !== "string") {
        return reply.code(400).send({ error: `${key} must be a string` });
      }
    }
    const allowedKinds: readonly CoordinationRequestUpdateKind[] = REQUEST_UPDATE_TOOL_KINDS;
    if (candidate.kind !== undefined &&
        (typeof candidate.kind !== "string" || !allowedKinds.includes(candidate.kind as CoordinationRequestUpdateKind))) {
      return reply.code(400).send({ error: "kind is not a recognized request update kind; use waiting_dependency, not waiting", code: "invalid_input", acceptedKinds: allowedKinds });
    }
    const steeringInjectionIds = coordinationV3.steeringInjectionIds(capability.runId);
    const suppliedRequestId = request.body?.requestId?.trim();
    const attachedRequestIds = coordinationV3.requestIdsAttachedToRun(
      capability.v3SchedulerRunId,
      capability.agentId,
    );
    const inferableRequestIds = attachedRequestIds.filter(id => {
      const admission = coordinationV3.requestSteeringAdmission(capability.v3SchedulerRunId, capability.agentId, id);
      return admission !== "steer" && admission !== "unconfirmed";
    });
    const requestId = suppliedRequestId ?? (inferableRequestIds.length === 1 ? inferableRequestIds[0] : undefined);
    const question = request.body?.question === undefined
      ? undefined
      : canonicalizeProviderText(request.body.question, steeringInjectionIds).trim();
    if (question && (request.body?.text !== undefined || request.body?.kind !== undefined)) {
      return reply.code(400).send({ error: "question shorthand cannot be combined with text or kind" });
    }
    const canonicalText = request.body?.text === undefined
      ? undefined
      : canonicalizeProviderText(request.body.text, steeringInjectionIds).trim();
    const kind = question ? "question" : request.body?.kind ?? (canonicalText ? "completed" : undefined);
    if (!kind) return reply.code(400).send({ error: "request update requires text, question, or an explicit kind" });
    if (kind === "answer" && !request.body?.inReplyToUpdateId?.trim()) {
      return reply.code(400).send({
        error: "answer requires inReplyToUpdateId=\"<question ID>\" from the current coordination_question Activation",
      });
    }
    if (!requestId) return reply.code(400).send({
      error: attachedRequestIds.length === 0
        ? "requestId is required because the current run has no attached correlated request"
        : attachedRequestIds.length === 1 && inferableRequestIds.length === 0
          ? "Use the exact requestId and prompt fence from the steered instruction"
          : "requestId is required because the current run has multiple attached correlated requests",
      currentRequestIds: inferableRequestIds,
    });
    const handoffText = question ?? canonicalText ?? "";
    if (Buffer.byteLength(handoffText, "utf8") > LONG_TEXT_MAX_UTF8_BYTES) {
      return reply.code(413).send({ error: "request update text exceeds the 8 MiB limit" });
    }
    if (kind && (["completed", "blocked", "failed"] as CoordinationRequestUpdateKind[]).includes(kind) && !handoffText) {
      return reply.code(400).send({ error: "terminal request updates require a canonical final handoff in text" });
    }
    if (suppliedRequestId && !coordinationV3.getRequest(suppliedRequestId)) return reply.code(409).send({
      error: "request not found",
      currentRequestIds: inferableRequestIds,
      hint: inferableRequestIds.length === 1
        ? "Retry without requestId to target the current run's attached request"
        : "Use the exact requestId from the relevant instruction",
    });
    const currentRequest = coordinationV3.getRequest(requestId);
    if (!currentRequest) return reply.code(409).send({ error: "request not found" });
    const updateId = request.body?.updateId?.trim() || derivedRunActionKey(capability.runId, "report", {
      requestId,
      kind,
      text: handoffText,
      inReplyToUpdateId: request.body.inReplyToUpdateId?.trim() || null,
    });
    const reportTitle = kind === "question" ? "Blocking question" : "Request result";
    const reportIdentity = () => communicationArtifactIdentity({
      communicationId: updateId,
      role: "long_text",
      title: reportTitle,
      content: handoffText,
      originAgentId: capability.agentId,
      executionId: capability.runId,
    });
    let artifactIdentity = shouldBackTextWithArtifact(handoffText) ? reportIdentity() : undefined;
    let replyStream;
    try { replyStream=textReplyPublicationCorrelation(request.headers['x-ponderosa-text-publication'],active,capability,
      {kind:'request_update',requestId,updateKind:kind as 'completed'|'blocked'|'failed'},request.body.steeringInjectionId?.trim()); }
    catch(error){return reply.code(409).send({error:(error as Error).message});}
    const suppliedFence = request.body.steeringInjectionId?.trim() || undefined;
    const inputSequence = acknowledgedInputSequence(store.sqlite, capability.runId, suppliedFence);
    const requestUpdateInput = (
      backingArtifact: ReturnType<typeof communicationArtifactIdentity> | undefined,
      sequence: number | null | undefined = inputSequence,
      includePreview = true,
    ) => ({
      requestId,
      updateId,
      kind,
      ...(replyStream?{replyStream}:{}),
      actor: { kind: "agent" as const, id: capability.agentId },
      runAuthorization: runAuthorization(capability),
      ...(suppliedFence ? { steeringInjectionId: suppliedFence } : {}),
      ...(request.body.inReplyToUpdateId?.trim() ? { inReplyToUpdateId: request.body.inReplyToUpdateId.trim() } : {}),
      payload: {
        text: backingArtifact
          ? requestArtifactText(handoffText, backingArtifact.id, kind === "question", includePreview)
          : handoffText,
        ...(backingArtifact ? {
          artifactId: backingArtifact.id,
          resultRef: `ponderosa://artifact/${backingArtifact.id}`,
        } : {}),
        executionId: capability.runId,
        ...(sequence !== null && sequence !== undefined ? { acknowledgedInputSequence: sequence } : {}),
        canonicalHandoff: (["completed", "blocked", "failed"] as CoordinationRequestUpdateKind[]).includes(kind),
      },
      ...(backingArtifact ? { artifacts: [runtimeArtifactMetadata(backingArtifact)] } : {}),
    });
    let durableResult: ReturnType<CoordinationV3Store["updateRequest"]> | undefined;
    const legacyFenceMatches = () => legacyRequestReplayFenceMatches(store.sqlite, {
      updateId, requestId, runId: capability.runId, agentId: capability.agentId,
      projectId: currentRequest.projectId, conversationId: currentRequest.conversationId,
      suppliedFence,
    });
    const collision = "request update idempotency collision";
    try {
      durableResult = coordinationV3.replayRequestUpdate(requestUpdateInput(artifactIdentity));
      if (durableResult && inputSequence === undefined && !legacyFenceMatches()) {
        return reply.code(409).send({ error: collision });
      }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== collision) {
        return reply.code(409).send({ error: error instanceof Error ? error.message : "request update replay failed" });
      }
      // Older receipts may lack the input sequence, use a pointer-only report, or both.
      // Each candidate must reproduce the durable hash before any publication work.
      const attempts: ReturnType<typeof requestUpdateInput>[] = [];
      const legacy = legacyFenceMatches();
      if (legacy && inputSequence !== undefined) attempts.push(requestUpdateInput(artifactIdentity, null));
      const historical = coordinationV3.runtimeArtifact(communicationArtifactId(updateId, "long_text"));
      const historicalIdentity = historical?.projectId === currentRequest.projectId &&
        historical.ownerKind === "request_update" && historical.ownerId === updateId
        ? reportIdentity() : undefined;
      if (historicalIdentity) {
        if (inputSequence !== undefined || legacy) attempts.push(requestUpdateInput(historicalIdentity, inputSequence, false));
        if (legacy && inputSequence !== undefined) attempts.push(requestUpdateInput(historicalIdentity, null, false));
      }
      for (const attempt of attempts) {
        try {
          durableResult = coordinationV3.replayRequestUpdate(attempt);
          if (durableResult) {
            if (attempt.payload.artifactId === historicalIdentity?.id) artifactIdentity = historicalIdentity;
            break;
          }
        } catch (retryError) {
          if (!(retryError instanceof Error) || retryError.message !== collision) break;
        }
      }
      if (!durableResult) return reply.code(409).send({ error: collision });
    }
    let artifact: PreparedCommunicationArtifact | undefined;
    const cleanupArtifact = () => {
      if (!artifact?.reservationCreated) return;
      try {
        if (!coordinationV3.runtimeArtifact(artifact.id)) {
          removeRuntimeArtifactReservation(currentRequest.projectId, artifact.id);
        }
      } catch { /* preserve uncertain authority for startup reconciliation */ }
    };
    try {
      if (!durableResult && artifactIdentity) {
        artifact = await stageCommunicationArtifact({
          projectId: currentRequest.projectId,
          communicationId: updateId,
          role: "long_text",
          title: reportTitle,
          content: handoffText,
          originAgentId: capability.agentId,
          executionId: capability.runId,
          createdAt: new Date().toISOString(),
        });
      }
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "request artifact staging failed" });
    }
    const updateInput = requestUpdateInput(artifact ?? artifactIdentity);
    const resultArtifactId = (artifact ?? artifactIdentity)?.id;
    if (!durableResult && artifact) {
      try {
        durableResult = coordinationV3.replayRequestUpdate(updateInput);
        if (durableResult && inputSequence === undefined && !legacyFenceMatches()) throw new Error(collision);
      } catch (error) {
        cleanupArtifact();
        return reply.code(409).send({ error: error instanceof Error ? error.message : "request update replay failed" });
      }
    }
    let releaseDeliveryLease = () => {};
    if (!durableResult) {
      const currentAuthor = store.getAgent(capability.agentId);
      if (!currentAuthor || currentRequest.projectId !== currentAuthor.projectId) {
        cleanupArtifact();
        return reply.code(409).send({ error: "request participants are no longer available" });
      }
      const conversation = currentRequest.conversationId
        ? store.getConversation(currentRequest.conversationId)
        : undefined;
      if (projectDeletionInProgress(currentAuthor.projectId) ||
          (currentRequest.conversationId &&
            (!conversation || conversation.projectId !== currentAuthor.projectId ||
              conversationDeletionInProgress(currentRequest.conversationId)))) {
        cleanupArtifact();
        return reply.code(409).send({ error: "request Chat is no longer available" });
      }
      const leasedAgentIds = [...new Set([
        capability.agentId,
        currentRequest.recipientAgentId,
        ...(currentRequest.requesterAgentId ? [currentRequest.requesterAgentId] : []),
      ])];
      const participants = leasedAgentIds.map((agentId) => store.getAgent(agentId));
      if (participants.some((agent) => !agent ||
          agent.projectId !== currentAuthor.projectId ||
          (currentRequest.conversationId && agent.conversationId !== currentRequest.conversationId))) {
        cleanupArtifact();
        return reply.code(409).send({ error: "request participants are no longer available" });
      }
      if (leasedAgentIds.some(agentDeletionInProgress)) {
        cleanupArtifact();
        return reply.code(409).send({ error: "Agent deletion is in progress" });
      }
      releaseDeliveryLease = conversation
        ? leaseConversationDelivery(
            conversationDeliveryLeases,
            agentDeliveryLeases,
            conversation.id,
            leasedAgentIds,
          )
        : leaseAgentDelivery(agentDeliveryLeases, leasedAgentIds);
    }
    try {
      if(!durableResult && active?.voiceReply &&
        (await active.validateVoiceReplyContext?.() === false || active.validateVoiceReplyCommit?.() === false ||
         coordinationV3.latestAcknowledgedSteeringInjection(capability.runId)!==active.voiceReply.snapshot.steeringInjectionId)){
        cleanupArtifact();
        return reply.code(409).send({error:"Reply context or steering changed before Request publication"});
      }
      const speaker = context.assistantSpeaker();
      const nativeOwner = speaker && currentRequest.requesterAgentId === speaker && currentRequest.recipientAgentId === capability.agentId;
      const result = durableResult ?? (nativeOwner && !assistantEditorialRequest(store, speaker, requestId) ? store.sqlite.transaction(() => {
        const updated = coordinationV3.updateRequest(updateInput);
        const source = requestResultVersion(store, requestId, updated.version);
        if (!source?.text?.trim() || !source.chatId || store.getAgent(speaker)?.conversationId !== source.chatId) return updated;
        const key = requestResultKey(requestId, updated.version);
        if (reportedAssistantResult(store, speaker, key)) return updated;
        const event: CommunicationEvent = {
          eventId: requestUpdateCommunicationEventId(source.projectId, requestId, source.updateId),
          schemaVersion: 2, projectId: source.projectId, conversationId: source.chatId,
          sender: {kind: "agent", agentId: source.agentId},
          intent: "collaboration", audience: {kind: "agents", agentIds: [speaker]},
          text: source.text.trim(), createdAt: source.createdAt, correlationId: requestId,
          ...(source.sourceId ? {causationId: source.sourceId} : {}),
          idempotencyKey: `request-update:${requestId}:${source.updateId}`,
        };
        // The terminal row, its recoverable publication, and coverage commit together.
        coordinationV3.recordRuntimeCommunication({
          id: event.eventId, projectId: event.projectId, sender: event.sender,
          intent: event.intent, audience: event.audience, payload: {communication: event, assistantNativeHandoff: true},
          scopeKey: `conversation:${source.chatId}`, now: event.createdAt,
        });
        recordAssistantResult(store, speaker, key, event.eventId, event.createdAt);
        return updated;
      }).immediate() : coordinationV3.updateRequest(updateInput));
      durableResult = result;
      const changedRequest = coordinationV3.getRequest(requestId);
      if (artifact && changedRequest) projectCommunicationArtifact(
        currentRequest.projectId,
        capability.agentId,
        artifact,
        requestArtifactAccess(updateId, changedRequest),
      );
      const projectId = currentRequest.projectId;
      const requestLifecycle = changedRequest?.conversationId
        ? coordinationV3.requestLifecycleDetails({
            projectId,
            conversationId: changedRequest.conversationId,
            recordId: requestId,
          })
        : undefined;
      const canonicalUpdate = requestLifecycle?.updates.find(
        (candidate) => candidate.id === updateId,
      );
      const passiveText = canonicalUpdate?.text?.trim();
      const peerAgentId = changedRequest?.recipientAgentId === capability.agentId
        ? changedRequest.requesterAgentId
        : changedRequest?.requesterAgentId === capability.agentId
          ? changedRequest.recipientAgentId
          : undefined;
      const passiveEventId = requestUpdateCommunicationEventId(projectId, requestId, updateId);
      const existingPassive = store.getCommunicationEvent(projectId, passiveEventId);
      if (
        changedRequest?.conversationId
        && canonicalUpdate?.actorKind === "agent"
        && canonicalUpdate.actorId === capability.agentId
        && passiveText
        && peerAgentId
        && peerAgentId !== capability.agentId
        && isRequestCommunicationHandoffKind(canonicalUpdate.kind)
      ) {
        // The Request update remains the canonical handoff and owns the
        // requester wake-up. This deterministic Communication is its passive,
        // non-delivering audit copy for Team Chat and both Agent timelines.
        recordCommunication({
          eventId: passiveEventId,
          schemaVersion: 2,
          projectId,
          conversationId: changedRequest.conversationId,
          sender: {
            kind: "agent",
            agentId: capability.agentId,
          },
          intent: "collaboration",
          audience: { kind: "agents", agentIds: [peerAgentId] },
          text: passiveText,
          createdAt: canonicalUpdate.createdAt,
          correlationId: requestId,
          ...(requestLifecycle?.request.communicationEventId
            ? { causationId: requestLifecycle.request.communicationEventId }
            : {}),
          idempotencyKey: `request-update:${requestId}:${updateId}`,
        });
      }
      // An older idempotent replay may be outside the inspector's100-update
      // window, but its existing canonical passive copy still has exact proof.
      const repaired = materializeRequestUpdateCommunication(context, { projectId, eventId: passiveEventId },
        existingPassive ? (event, agentIds) => store.ensureCommunicationProjectionLedger(projectId, {
          eventIds: new Set([event.eventId]), agentIds: new Set(agentIds),
        }) : undefined);
      if (repaired || existingPassive) context.scheduleCommunicationReconciliation(projectId);
      const conversationIds = changedRequest?.conversationId
        ? [changedRequest.conversationId]
        : [];
      if (changedRequest?.requesterAgentId) {
        publishCoordinationV3Changed(changedRequest.requesterAgentId, { conversationIds });
      }
      if (changedRequest) {
        publishCoordinationV3Changed(changedRequest.recipientAgentId, { conversationIds });
      }
      notifyScheduler();
      return { ...result, updateId, ...(resultArtifactId ? { resultRef: `ponderosa://artifact/${resultArtifactId}` } : {}) };
    } catch (error) {
      if (durableResult) {
        // The Request is committed. Passive views can be completed by an
        // exact idempotent replay or startup recovery; no new Run is queued.
        return reply.code(202).send({
          ...durableResult,
          updateId,
          committed: true,
          recovering: true,
          ...(resultArtifactId ? { resultRef: `ponderosa://artifact/${resultArtifactId}` } : {}),
        });
      }
      return reply.code(409).send({ error: error instanceof Error ? error.message : "request update failed" });
    } finally {
      if (artifact && !durableResult) {
        cleanupArtifact();
      }
      releaseDeliveryLease();
    }
  });
}
