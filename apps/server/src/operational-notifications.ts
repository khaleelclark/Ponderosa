import { chatDeletionReviewTarget } from "./routes/chat-deletion-batches.js";
import { promises as fs } from "@ponderosa/native-host/fs";
import { outcomeCauseExplanation, type WorkspaceNotificationDto } from "@ponderosa/core";
import type {
  AgentStore,
  CommunicationAttentionActivationV3View,
  CoordinationAttentionCandidateV3View,
  CoordinationV3Store,
  WorkspaceStore,
} from "@ponderosa/agents";
import { branchAttentionRun } from "./branch-attention.js";
import { AgentWorkProjection } from "./routes/agent-work.js";
import { setImmediate } from "node:timers/promises";
import type { NotificationPushEligibility } from "./web-push-delivery.js";

interface OperationalNotificationsContext {
  contextRecoveryRunning?(agentId:string):boolean;
  store: AgentStore;
  coordinationV3: CoordinationV3Store;
  workspace: WorkspaceStore;
  publishWorkspaceSince(cursor: number): void;
  logError(meta: Record<string, unknown>, message: string): void;
}

export function createOperationalNotifications(context: OperationalNotificationsContext) {
  const { store, coordinationV3, workspace, publishWorkspaceSince } = context;
  const communicationAttentionActivations = (): CommunicationAttentionActivationV3View[] => {
    const pageSize = 500;
    const failures: CommunicationAttentionActivationV3View[] = [];
    let cursor: Pick<CommunicationAttentionActivationV3View, "updatedAt" | "id"> | undefined;
    for (;;) {
      const page = coordinationV3.communicationAttentionActivations(undefined, pageSize, cursor);
      failures.push(...page);
      if (page.length < pageSize) return failures;
      const last = page.at(-1)!;
      cursor = { updatedAt: last.updatedAt, id: last.id };
    }
  };

  const canRetryAssignment = (projectId: string, requestId: string): boolean => {
    const request = coordinationV3.getRequest(requestId);
    if (!request || request.projectId !== projectId ||
        !["blocked", "expired", "outcome_unknown", "failed", "recipient_unavailable"].includes(request.state) ||
        coordinationV3.requestRetryStatus(request.id).successorRequestId ||
        coordinationV3.settingsTransitionRequestHold({ projectId, requestId })) return false;
    const requester = request.requesterAgentId && store.getAgent(request.requesterAgentId);
    const recipient = store.getAgent(request.recipientAgentId);
    return Boolean(requester && requester.projectId === projectId && recipient?.projectId === projectId &&
      (!request.conversationId || (store.getConversation(request.conversationId)?.projectId === projectId &&
        requester.conversationId === request.conversationId && recipient.conversationId === request.conversationId)));
  };

  const heldContextRequestId = (notice: Partial<WorkspaceNotificationDto>): string | undefined => {
    const { projectId, agentId, workContext: work } = notice;
    if (!projectId || !agentId || !work || notice.category !== "coordination") return undefined;
    const sourceFor = work.kind === "activation" ? store.sqlite.prepare(`
      SELECT r.id FROM activation_sources source
      JOIN coordination_requests r ON r.id=source.source_id
      WHERE source.activation_id=? AND source.source_kind='request' AND r.project_id=? AND r.recipient_agent_id=?
      LIMIT 2`) : undefined;
    const recipient = store.getAgent(agentId);
    if (recipient?.projectId !== projectId) return undefined;
    const members = work.kind === "activation"
      ? new Set([work.recordId, ...(notice.dedupeKey?.startsWith("settings-transition:") ? work.activationIds ?? [] : [])])
      : [work.recordId];
    for (const member of members) {
      const sources = sourceFor?.all(member, projectId, agentId) as { id: string }[] | undefined;
      const requestId = work.kind === "request" ? member : sources?.length === 1 ? sources[0]?.id : undefined;
      const request = requestId && coordinationV3.getRequest(requestId);
      if (!request || request.projectId !== projectId || request.recipientAgentId !== agentId ||
          (notice.conversationId && request.conversationId && request.conversationId !== notice.conversationId) ||
          coordinationV3.requestRetryStatus(request.id).successorRequestId) continue;
      const requester = request.requesterAgentId && store.getAgent(request.requesterAgentId);
      if ((request.requesterAgentId && (!requester || requester.projectId !== projectId)) ||
          (request.conversationId && store.getConversation(request.conversationId)?.projectId !== projectId)) continue;
      const hold = coordinationV3.settingsTransitionRequestHold({ projectId, requestId: request.id });
      if (hold?.retryable && (!sourceFor || hold.activationId === member)) return request.id;
    }
    return undefined;
  };

  const deferredFailureProjects = new Set<string>();
  const deliveryProjectStatus = (projectId: string): "available" | "unavailable" | "deleted" => {
    if (store.getProject(projectId)) {
      deferredFailureProjects.delete(projectId);
      return "available";
    }
    if (store.getProjectDeletionReceipt(projectId)) {
      deferredFailureProjects.delete(projectId);
      return "deleted";
    }
    if (!deferredFailureProjects.has(projectId)) {
      context.logError({ projectId }, "Delivery notification deferred: Project projection unavailable");
      deferredFailureProjects.add(projectId);
    }
    return "unavailable";
  };
  const retainedDeliveryProjectStatus = (notice: Partial<WorkspaceNotificationDto>) =>
    notice.projectId && notice.dedupeKey?.startsWith("communication-delivery:")
      ? deliveryProjectStatus(notice.projectId)
      : "available";

  const managedAction = (notice: Partial<WorkspaceNotificationDto>): boolean => Boolean(
    notice.dedupeKey || notice.decision || notice.workContext ||
    (notice.category === "provider" && !notice.action && !notice.resolution),
  );

  const hasOperatorAction = (notice: Partial<WorkspaceNotificationDto>): boolean => {
    if (notice.dedupeKey?.startsWith("chat-deletion-batch:") && notice.action?.kind === "open_conversation" &&
        notice.conversationId === notice.action.targetId) {
      const target = chatDeletionReviewTarget(store, notice.dedupeKey, notice.action.targetId);
      return Boolean(target && target.projectId === notice.projectId);
    }
    if (notice.decision) {
      const decision = workspace.getDecision(notice.decision.id);
      return decision?.status === "pending" && decision.projectId === notice.projectId &&
        decision.agentId === notice.agentId && decision.appApproval?.state !== "superseded";
    }
    if (notice.dedupeKey?.startsWith("branch-gate:")) {
      const run = branchAttentionRun(store, notice);
      return run?.gateState === "open" && run.branchId === notice.branchId &&
        run.executionId === notice.branchExecutionId;
    }
    if (heldContextRequestId(notice)) return true;
    const work = notice.workContext;
    if (notice.projectId && work?.kind === "request" && notice.resolution?.requestId === work.recordId) {
      const request = coordinationV3.getRequest(work.recordId);
      return Boolean(request && request.recipientAgentId === notice.resolution.recipientAgentId &&
        (!notice.conversationId || !request.conversationId || request.conversationId === notice.conversationId) &&
        canRetryAssignment(notice.projectId, work.recordId));
    }
    if (notice.projectId && notice.communicationEventId && work?.kind === "activation" &&
        notice.category === "communication") {
      const agent = notice.agentId && store.getAgent(notice.agentId);
      if (!agent || agent.projectId !== notice.projectId) return false;
      const receipt = coordinationV3.deliveryReceiptsForCommunication(notice.projectId, notice.communicationEventId)
        .find(row => row.targetAgentId === agent.id);
      return Boolean(receipt?.canRetry && !receipt.contextRecoveryRequired && !receipt.taskDecisionRepairHold &&
        receipt.settingsTransitionHold !== "review_required");
    }
    return false;
  };

  const coordinationNoticeSource = (notice: WorkspaceNotificationDto) => {
    const work = notice.workContext;
    if (notice.projectId && (work?.kind === "request" || work?.kind === "join")) {
      return coordinationV3.coordinationAttentionSourceStatus(work.kind, notice.projectId, work.recordId);
    }
    return undefined;
  };

  const isNotificationPushCurrent = (notice: WorkspaceNotificationDto): boolean =>
    retainedDeliveryProjectStatus(notice) === "available" && !notice.actionPushWithdrawn &&
    ((notice.kind !== "operational" && notice.kind !== "decision") || !managedAction(notice) || hasOperatorAction(notice)) &&
    (!notice.dedupeKey?.startsWith("coordination-attention:") ||
      !["deleting", "retired"].includes(coordinationNoticeSource(notice) ?? ""));

  const reconcileAction = (notice: WorkspaceNotificationDto): void => {
    if (notice.kind !== "operational" || !managedAction(notice) || (notice.status ?? "open") !== "open") return;
    if (retainedDeliveryProjectStatus(notice) !== "available") return;
    const target = heldContextRequestId(notice);
    if (target && target !== notice.heldContextRequestId) {
      workspace.retargetHeldContextNotification(notice.id, target);
      return;
    }
    if (target || hasOperatorAction(notice)) return;
    const gate = notice.dedupeKey?.startsWith("branch-gate:") ? branchAttentionRun(store, notice) : undefined;
    if (gate?.gateState && gate.gateState !== "open" && gate.branchId === notice.branchId &&
        gate.executionId === notice.branchExecutionId) workspace.setNotificationStatus(notice.id, "resolved");
    else workspace.classifyNotificationAsUpdate(notice.id);
  };
  const reconcileChatDeletionReviewActions = (projectId: string, conversationId: string): void => {
    const cursor = workspace.cursor();
    workspace.forEachOpenOperationalNotification("chat-deletion-batch:", notice => {
      if (notice.projectId === projectId && notice.conversationId === conversationId) reconcileAction(notice);
    });
    publishWorkspaceSince(cursor);
  };
  const reconcileNotificationPushEligibility = (notice: WorkspaceNotificationDto): NotificationPushEligibility => {
    const project = retainedDeliveryProjectStatus(notice);
    if (project !== "available") return project === "unavailable" ? "defer" : "suppress";
    if (notice.dedupeKey?.startsWith("coordination-attention:")) {
      const source = coordinationNoticeSource(notice);
      if (source === "deleting" || source === "retired") return "suppress";
    }
    const cursor = workspace.cursor();
    reconcileAction(notice);
    publishWorkspaceSince(cursor);
    const current = workspace.getNotification(notice.id);
    return Boolean(current && (current.status ?? "open") === "open" && isNotificationPushCurrent(current));
  };
  const legacyCandidates = workspace.unkeyedOperationalNotifications();
  let legacyComplete = false;
  const reconcileLegacyOperationalActions = (): void => {
    if (legacyComplete) return;
    const cursor = workspace.cursor();
    for (let count = 0; count < 200; count++) {
      const next = legacyCandidates.next();
      if (next.done) {
        legacyComplete = true;
        break;
      }
      reconcileAction(next.value);
    }
    publishWorkspaceSince(cursor);
  };
  const reconcileOperationalActionClassification = (): void => {
    const cursor = workspace.cursor();
    workspace.forEachOpenOperationalNotification("", notice => {
      // The scoped coordination pass checks deletion receipts and lifecycle first.
      if (!notice.dedupeKey?.startsWith("coordination-attention:")) reconcileAction(notice);
    });
    publishWorkspaceSince(cursor);
    reconcileLegacyOperationalActions();
  };

  const createOperationalNotification = (input: {
    dedupeKey: string;
    informational?: boolean;
    internal?: boolean;
    renewAfterRecovery?: boolean;
    push?:boolean;
    branchId?:string;
    branchExecutionId?:string;
    category: "communication" | "provider" | "coordination" | "decision" | "system";
    severity: "info" | "attention" | "urgent";
    title: string;
    body: string;
    contextPreview?: string;
    workContext?: WorkspaceNotificationDto["workContext"];
    projectId?: string;
    conversationId?: string;
    conversationIds?: string[];
    agentId?: string;
    agentIds?: string[];
    communicationEventId?: string;
    action?: WorkspaceNotificationDto["action"];
    resolution?: WorkspaceNotificationDto["resolution"];
  }): WorkspaceNotificationDto => {
    const cursor = workspace.cursor();
    const { informational, internal: ownedRecovery, push, renewAfterRecovery, ...notificationInput } = input;
    const internal = ownedRecovery || input.dedupeKey.startsWith("provider-silence:");
    const actionable = !internal && !informational && hasOperatorAction(notificationInput);
    const existing = workspace.notificationForWork(notificationInput) ?? workspace.getNotificationByDedupeKey(input.dedupeKey);
    if (!actionable && existing) workspace.classifyNotificationAsUpdate(existing.id);
    const notification = workspace.createNotification({
      ...notificationInput,
      ...(actionable ? { heldContextRequestId: heldContextRequestId(notificationInput) } : {}),
      kind: actionable ? "operational" : "information",
      severity: actionable ? input.severity : "info",
      status: "open",
      ...(internal ? { readAt: existing?.createdAt ?? new Date().toISOString() } : {}),
    }, !internal && (push ?? actionable) && (actionable || input.severity === "info"), renewAfterRecovery);
    if (internal) workspace.classifyNotificationAsInternal(notification.id);
    publishWorkspaceSince(cursor);
    return workspace.getNotification(notification.id)!;
  };
  const resolveOperationalNotification = (dedupeKey: string, confirmedRecovery = false): void => {
    const current = workspace.getNotificationByDedupeKey(dedupeKey);
    if (!current || !["operational", "information"].includes(current.kind) || ((current.status ?? "open") !== "open" && !(confirmedRecovery && current.status === "dismissed"))) return;
    const cursor = workspace.cursor();
    workspace.setNotificationStatus(current.id, "resolved", confirmedRecovery);
    publishWorkspaceSince(cursor);
  };
  const projectWorkspaceNotificationKey = (projectId: string): string =>
    `project:${projectId}:workspace-unavailable`;
  const projectWorkspaceIssue = async (project: { hostPath: string }): Promise<string | undefined> => {
    try {
      const metadata = await fs.stat(project.hostPath);
      return metadata.isDirectory()
        ? undefined
        : `The Project working folder ${project.hostPath} is not a directory.`;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return `The Project working folder ${project.hostPath} is unavailable. ${detail}`;
    }
  };
  const reconcileProjectWorkspace = async (
    project: { id: string; hostPath: string },
    agent: { id: string; conversationId?: string },
  ): Promise<string | undefined> => {
    const issue = await projectWorkspaceIssue(project);
    const notificationKey = projectWorkspaceNotificationKey(project.id);
    if (!issue) {
      resolveOperationalNotification(notificationKey);
      return undefined;
    }
    createOperationalNotification({
      dedupeKey: notificationKey,
      category: "system",
      severity: "urgent",
      title: "Project Folder Is Unavailable",
      body: `${issue} Restore the folder before retrying this message. Ponderosa did not start the provider and will not retry automatically.`,
      projectId: project.id,
      ...(agent.conversationId ? { conversationId: agent.conversationId } : {}),
      agentId: agent.id,
      action: { kind: "open_project", targetId: project.id },
    });
    return issue;
  };
  const reconcileCommunicationFailureNotifications = (): void => {
    const rootActivation = (id:string):string => (store.sqlite.prepare('SELECT root_activation_id FROM activation_delivery_retry_lineage WHERE successor_activation_id=?').get(id) as {root_activation_id:string}|undefined)?.root_activation_id ?? id;
    const receiptFor = (projectId:string,eventId:string,agentId:string) => coordinationV3.deliveryReceiptsForCommunication(projectId,eventId).find(r=>r.targetAgentId===agentId);
    const recovering = (receipt:ReturnType<typeof receiptFor>) => Boolean(receipt && !['unconfirmed','run_unconfirmed'].includes(receipt.state) && !receipt.settingsTransitionHold && !receipt.taskDecisionRepairHold && !receipt.contextRolloverHold &&
      (['retrying','waiting_for_run','recovery_queued','recovering'].includes(receipt.state) || ['scheduled','retrying'].includes(receipt.providerFailure?.recovery??'')));
    const adoptionCursor=workspace.cursor();
    workspace.forEachNotification(notification=>{
      if(!notification.dedupeKey?.startsWith('communication-delivery:')||notification.workContext?.kind!=='activation')return;
      if (retainedDeliveryProjectStatus(notification) !== "available") return;
      const root=rootActivation(notification.workContext.recordId);
      if(root!==notification.workContext.recordId)workspace.reconcileNotificationWork(notification.id,{...notification.workContext,recordId:root});
    },true);
    publishWorkspaceSince(adoptionCursor);
    for (const failure of communicationAttentionActivations()) {
      if (failure.supersededByRetry || !['human_message','urgent_message','ordinary_message'].includes(failure.kind) || !failure.communicationEventId || failure.communicationIntent==='collaboration') continue;
      if (deliveryProjectStatus(failure.projectId) !== "available") continue;
      const root=rootActivation(failure.id),key=`communication-delivery:${root}`;
      const receipt=receiptFor(failure.projectId,failure.communicationEventId,failure.agentId);
      if(receipt&&['processed','recovered','cancelled'].includes(receipt.state))continue;
      const maintenanceOwned=Boolean(store.sqlite.prepare(`SELECT 1 FROM provider_context_recovery_requests recovery
        JOIN scheduler_run_activations source ON source.run_id=recovery.source_run_id AND source.activation_id=?
        WHERE recovery.agent_id=? AND recovery.project_id=? AND json_extract(recovery.progress_json,'$.automaticMaintenance')=1 LIMIT 1`)
        .get(failure.id,failure.agentId,failure.projectId));
      const internal=maintenanceOwned||recovering(receipt)||Boolean(context.contextRecoveryRunning?.(failure.agentId));
      const existing=workspace.notificationForWork({category:'communication',projectId:failure.projectId,workContext:{kind:'activation',recordId:root,state:failure.state,occurredAt:failure.updatedAt}})??workspace.getNotificationByDedupeKey(key);
      if(internal&&!existing)continue;
      const conversationId=failure.scopeKey?.startsWith('conversation:')?failure.scopeKey.slice('conversation:'.length):undefined;
      const conversation=conversationId?store.getConversation(conversationId):undefined,agent=store.getAgent(failure.agentId);
      const communication=store.getCommunicationEvent(failure.projectId,failure.communicationEventId);
      const outcomeUnknown=failure.state==='outcome_unknown',requiredReplyExhausted=failure.terminalOutcome==='retry_exhausted';
      const excerpt=requiredReplyExhausted?undefined:communication?.text.replace(/\s+/gu,' ').trim().slice(0,120);
      const issue=failure.lastDeliveryError??(failure.terminalOutcome??failure.state).replaceAll('_',' ');
      createOperationalNotification({dedupeKey:existing?.dedupeKey??key,renewAfterRecovery:true,internal,category:'communication',severity:'urgent',
        title:`${agent?.title??'Agent'}${conversation?.title?` · ${conversation.title}`:''} · ${requiredReplyExhausted?'Reply needs review':outcomeUnknown?'Message Result Needs Review':'Message Delivery Needs Help'}`,
        body:maintenanceOwned?'The earlier result remains uncertain and retained. Session maintenance never repeats this work.'
          :internal?'Ponderosa is recovering this delivery. Earlier uncertain work remains retained.'
          :requiredReplyExhausted?'No reply was published.'
          :outcomeUnknown?'Ponderosa cannot confirm this message’s result. Review Context recovery and the Agent’s activity before retrying; earlier changes may exist.'
          :`Ponderosa could not deliver this message after ${failure.deliveryFailures} ${failure.deliveryFailures===1?'attempt':'attempts'}. ${issue}`,
        ...(excerpt?{contextPreview:excerpt}:{}),
        workContext:{kind:'activation',recordId:root,state:internal?receipt?.state??failure.state:failure.terminalOutcome??failure.state,occurredAt:failure.updatedAt,...(excerpt?{assignment:excerpt}:{})},
        projectId:failure.projectId,agentId:failure.agentId,...(conversation?{conversationId:conversation.id}:{}),communicationEventId:failure.communicationEventId,
        action:maintenanceOwned?undefined:agent?{kind:'open_agent',targetId:agent.id}:{kind:'open_project',targetId:failure.projectId}});
    }
    workspace.forEachNotification(notification=>{
      const key=notification.dedupeKey;
      if(!key?.startsWith('communication-delivery:')||notification.status==='resolved'||notification.recoveredAt||!notification.projectId)return;
      if (retainedDeliveryProjectStatus(notification) !== "available") return;
      const activationId=notification.workContext?.recordId??/^communication-delivery:([^:]+)(?::|$)/u.exec(key)?.[1];
      if(!activationId)return;
      const activation=coordinationV3.activation(activationId,notification.projectId);
      if(!activation)return;
      const receipt=notification.communicationEventId?receiptFor(notification.projectId,notification.communicationEventId,activation.agentId):undefined;
      if(activation.state==='cancelled'||receipt&&['processed','recovered','cancelled'].includes(receipt.state))resolveOperationalNotification(key,true);
      else if (recovering(receipt) || !hasOperatorAction(notification)) {
        const cursor = workspace.cursor();
        if (recovering(receipt)) workspace.classifyNotificationAsInternal(notification.id);
        else workspace.classifyNotificationAsUpdate(notification.id);
        publishWorkspaceSince(cursor);
      }
    },true);
  };
  const agentWorkProjection = new AgentWorkProjection(store, coordinationV3, workspace);
  const dirtyCoordinationProjects = new Set<string | undefined>();
  type CoordinationSlice = "page" | "retained-page" | void;
  const coordinationPasses = new Map<string | undefined, Generator<CoordinationSlice> | undefined>();
  const coordinationRepairReady = new Map<string | undefined, () => void>();
  let activeCoordinationProject: string | undefined | null = null;
  let coordinationNotificationsStopped = false;
  let coordinationNotificationWork: Promise<void> | undefined;
  let coordinationRepairWork: Promise<void> | undefined;
  let attentionTimer: ReturnType<typeof setInterval> | undefined;
  const attentionPageSize = 200;
  function* inspectCoordinationCandidates(
    projectId: string,
    pages: Iterable<CoordinationAttentionCandidateV3View[]>,
  ): Generator<"page" | void> {
    let seenPage = false;
    for (const candidates of pages) {
      if (seenPage) yield "page";
      seenPage = true;
      for (const candidate of candidates) {
        yield;
        if (coordinationNotificationsStopped) return;
        if (!projectId || candidate.projectId !== projectId) continue;
        // The page may precede a canonical deletion. Recheck after yielding,
        // in the same synchronous turn that can publish a notice.
        const status = coordinationV3.coordinationAttentionSourceStatus(candidate.kind, projectId, candidate.recordId);
        if (status !== "eligible") continue;
        const project = store.getProject(candidate.projectId);
        if (!project) continue;
        const candidateRequest = candidate.kind === "request"
          ? coordinationV3.getRequest(candidate.recordId)
          : undefined;
        const retry = candidateRequest ? coordinationV3.requestRetryStatus(candidateRequest.id) : undefined;
        if ((retry?.recoveryState ?? retry?.successorState) === "completed") continue;
        if (retry?.successorRequestId) continue;
        const join = candidate.kind === "join" ? coordinationV3.getJoin(candidate.recordId) : undefined;
        const ownerId = candidateRequest?.requesterAgentId ?? join?.ownerAgentId;
        const owner = ownerId ? store.getAgent(ownerId) : undefined;
        const ownerConversation = candidateRequest?.conversationId ?? join?.conversationId;
        const internallyOwned = owner?.projectId === project.id && (!ownerConversation || owner.conversationId === ownerConversation);
        // The canonical requester/Join wake handles this failure. Only a failed
        // explicit recovery or missing owner needs an operator's intervention.
        const operatorRecovery = candidateRequest ? coordinationV3.requestIsOperatorRecovery(candidateRequest.id) : false;
        if (internallyOwned && !operatorRecovery) continue;
        // Only potentially actionable failures need the broader work graph.
        const focusId = `${candidate.kind}:${candidate.recordId}`;
        const inspector = agentWorkProjection.inspect({
          projectId: project.id,
          agentId: candidate.agentId,
          focusId,
          limit: 200,
          omitRunFailureDetails: true,
        });
        const items = new Map(inspector.items.map((item) => [item.id, item]));
        // The exact Request/Join owns the outcome; a graph's display state or
        // unrelated completed Run cannot establish recovery.
        const trace = inspector.traces.find(entry => entry.itemIds.includes(focusId));
        const failedWork = items.get(focusId);
        if (!trace || !failedWork || !["blocked", "failed", "outcome_unknown", "expired", "recipient_unavailable", "impossible"].includes(failedWork.state)) continue;
        if (trace.itemIds.some(id => items.get(id)?.kind === "decision" && items.get(id)?.state === "pending")) continue;
        const failedRequest = failedWork.kind === "request" ? failedWork : undefined;
        const responsibleAgentId = failedRequest?.recipientAgentId ?? failedRequest?.requesterAgentId
          ?? failedWork.agentIds[0] ?? trace.agentIds[0];
        const agent = responsibleAgentId ? store.getAgent(responsibleAgentId) : undefined;
        const affectedAgents = trace.agentIds.flatMap((agentId) => {
          const affected = store.getAgent(agentId);
          return affected ? [affected] : [];
        });
        const requestRecord = failedRequest ? coordinationV3.getRequest(failedRequest.recordId) : undefined;
        const conversationIds = [...new Set([
          requestRecord?.conversationId,
          ...affectedAgents.map((affected) => affected.conversationId),
        ].filter((id): id is string => Boolean(id)))].sort();
        const primaryConversationId = requestRecord?.conversationId
          ?? agent?.conversationId ?? conversationIds[0];
        const requestPayload = requestRecord?.payload && typeof requestRecord.payload === "object" && !Array.isArray(requestRecord.payload)
          ? requestRecord.payload as Record<string, unknown>
          : undefined;
        const rawAssignmentValue = [requestPayload?.text, requestPayload?.assignment, requestPayload?.task, requestPayload?.request, requestPayload?.prompt,
          typeof requestRecord?.payload === "string" ? requestRecord.payload : undefined].find((value): value is string => typeof value === "string");
        const rawAssignment = rawAssignmentValue?.replace(/\s+/gu, " ").trim() ?? "";
        const assignment = rawAssignment
          ? `${rawAssignment.slice(0, 220)}${rawAssignment.length > 220 ? "…" : ""}`
          : "Assignment description unavailable";
        const recipient = failedRequest?.recipientAgentId ? store.getAgent(failedRequest.recipientAgentId) : undefined;
        const outcome = failedWork.state;
        const lifecycle = failedRequest ? coordinationV3.requestLifecycleDetails({
          projectId: project.id,
          recordId: failedRequest.recordId,
        }) : undefined;
        const cause = [...(lifecycle?.updates ?? [])].reverse().find(update => update.kind === "outcome_unknown")?.outcomeCause;
        const terminalUpdate = [...(lifecycle?.updates ?? [])].reverse().find(update => update.resultingState === outcome);
        const detail = terminalUpdate?.text?.replace(/\s+/gu, " ").trim().slice(0, 800);
        const outcomeExplanation = outcome === "outcome_unknown"
          ? outcomeCauseExplanation(cause ?? { code: "cause_unavailable" })
          : failedWork.kind === "join"
            ? outcome === "expired"
              ? "The wait for required assignment results reached its deadline. Related work may already be complete."
              : "The required combination of assignment results could no longer be collected. Related work may already be complete."
          : outcome === "recipient_unavailable"
            ? "The assigned Agent is no longer available to finish this work."
            : outcome === "blocked"
              ? "The Agent reported that the assignment is blocked."
              : outcome === "expired"
                ? "The assignment reached its deadline without a result."
                : outcome === "failed"
                  ? "The Agent reported that the assignment failed."
                  : "The coordinated workflow could not finish automatically.";
        const key = `coordination-attention:${failedWork.kind}:${failedWork.recordId}`;
        const retryAvailable = Boolean(failedRequest && canRetryAssignment(project.id, failedRequest.recordId));
        createOperationalNotification({
          dedupeKey: key,
          category: "coordination",
          severity: "attention",
          title: retryAvailable ? "Assignment Can Be Retried" : "Assignment Could Not Finish",
          body: retryAvailable
            ? `${outcomeExplanation} Open the assignment to review its outcome and choose whether to retry.`
            : outcomeExplanation,
          ...(rawAssignment ? { contextPreview: assignment.slice(0, 120) } : {}),
          workContext: {
            kind: failedWork.kind as "request" | "join", recordId: failedWork.recordId,
            traceId: trace.id, state: outcome, occurredAt: terminalUpdate?.createdAt ?? failedWork.updatedAt,
            ...(detail && outcome !== "outcome_unknown" ? { detail } : {}),
            ...(rawAssignment ? { assignment } : {}),
          },
          projectId: project.id,
          ...(primaryConversationId ? { conversationId: primaryConversationId, conversationIds } : {}),
          ...(affectedAgents.length ? { agentIds: affectedAgents.map((affected) => affected.id) } : {}),
          ...(agent ? { agentId: agent.id, action: { kind: "open_agent" as const, targetId: agent.id } } : {
            action: { kind: "open_project" as const, targetId: project.id },
          }),
          ...(failedRequest && recipient ? {
            resolution: {
              kind: "coordination_request" as const,
              traceId: trace.id,
              requestId: failedRequest.recordId,
              recipientAgentId: recipient.id,
              recipientTitle: recipient.title,
              assignment,
              outcome,
              retryAvailable,
            },
          } : {}),
        });
      }
    }
  }
  function* reconcileRetainedCoordinationNotices(projectId: string | undefined, retiredOnly = false): Generator<CoordinationSlice> {
    let examined = 0;
    let retiredNoticeUpdated = false;
    const refreshRetiredNotices = () => {
      if (!retiredNoticeUpdated) return;
      const cursor = workspace.cursor();
      // The retired owner's notification envelope can no longer enter its
      // product stream. Revalidate scoped feeds without exposing the record.
      workspace.append({ type: "notification_changed", action: "resolved" });
      publishWorkspaceSince(cursor);
      retiredNoticeUpdated = false;
    };
    try {
      for (const retained of workspace.coordinationNotifications(projectId)) {
        if (examined++ === attentionPageSize) {
          refreshRetiredNotices();
          examined = 1;
          yield retiredOnly ? "retained-page" : "page";
        }
        yield;
        if (coordinationNotificationsStopped) return;
        const notification = workspace.getNotification(retained.id);
        if (!notification || notification.projectId !== projectId || notification.dedupeKey !== retained.dedupeKey ||
            (notification.status ?? "open") !== "open") continue;
        const work = notification.workContext;
        const source = coordinationNoticeSource(notification);
        if (source === "deleting") continue;
        if (source === "retired") {
          const cursor = workspace.cursor();
          const resolved = workspace.setNotificationStatus(notification.id, "resolved");
          publishWorkspaceSince(cursor);
          retiredNoticeUpdated ||= resolved?.status === "resolved";
          continue;
        }
        // A receipt-backed closure is independent of candidate paging. For
        // other changes, finish the queued follow-up before reclassifying.
        if (retiredOnly || projectId && dirtyCoordinationProjects.has(projectId)) continue;
        let resolved = false, internal = !work;
        if (work?.kind === "request") {
          const request = coordinationV3.getRequest(work.recordId);
          const retry = request ? coordinationV3.requestRetryStatus(request.id) : undefined;
          resolved = !request || ["completed", "cancelled"].includes(request.state) || (retry?.recoveryState ?? retry?.successorState) === "completed";
          const owner = request?.requesterAgentId ? store.getAgent(request.requesterAgentId) : undefined;
          internal = Boolean(retry?.successorRequestId
            || (request && !coordinationV3.requestIsOperatorRecovery(request.id) && owner?.projectId === request.projectId && (!request?.conversationId || owner?.conversationId === request.conversationId)));
        } else if (work?.kind === "join") {
          const join = coordinationV3.getJoin(work.recordId);
          resolved = !join || ["satisfied", "cancelled"].includes(join.state);
          const owner = join ? store.getAgent(join.ownerAgentId) : undefined;
          internal = Boolean(owner?.projectId === join?.projectId && (!join?.conversationId || owner?.conversationId === join.conversationId));
        }
        if (resolved && notification.dedupeKey) resolveOperationalNotification(notification.dedupeKey);
        else if (internal) {
          const cursor = workspace.cursor();
          if (notification.kind === "operational" && (notification.resolution?.retryAvailable || notification.heldContextRequestId)) {
            workspace.classifyNotificationAsUpdate(notification.id);
          } else workspace.classifyNotificationAsInternal(notification.id);
          publishWorkspaceSince(cursor);
        }
        else if (notification.kind === "operational" && !hasOperatorAction(notification)) {
          const cursor = workspace.cursor();
          workspace.classifyNotificationAsUpdate(notification.id);
          publishWorkspaceSince(cursor);
        }
      }
    } finally {
      refreshRetiredNotices();
    }
  }
  function* coordinationAttentionNotifications(projectId: string | undefined): Generator<CoordinationSlice> {
    yield* reconcileRetainedCoordinationNotices(projectId, true);
    let failed = false;
    if (projectId) {
      let after = 0;
      for (;;) {
        const changes = coordinationV3.coordinationAttentionChanges(projectId, after, attentionPageSize);
        if (!changes.length) break;
        if (after) yield "page";
        for (const change of changes) {
          yield;
          if (coordinationNotificationsStopped) return;
          after = change.sequence;
          try {
            if (change.kind === "owner") {
              yield* inspectCoordinationCandidates(projectId,
                coordinationV3.coordinationAttentionOwnerPages(projectId, change.targetId, attentionPageSize));
            } else if (change.kind === "chat") {
              yield* inspectCoordinationCandidates(projectId,
                coordinationV3.coordinationAttentionCandidatePages(projectId, attentionPageSize, change.targetId));
            } else {
              const candidate = coordinationV3.coordinationAttentionCandidate(projectId, change.kind, change.targetId);
              if (candidate) yield* inspectCoordinationCandidates(projectId, [[candidate]]);
            }
            if (coordinationNotificationsStopped) return;
            coordinationV3.acknowledgeCoordinationAttentionChange(projectId, change.sequence);
          } catch (err) {
            failed = true;
            context.logError({ err, projectId }, "Exact workflow notification reconciliation failed");
          }
        }
      }
    }
    if (!failed) yield* reconcileRetainedCoordinationNotices(projectId);
  }
  const scheduleCoordinationAttentionNotifications = (projectId: string | undefined): Promise<void> => {
    if (coordinationNotificationsStopped) return Promise.resolve();
    if (activeCoordinationProject === projectId || coordinationPasses.get(projectId)) {
      dirtyCoordinationProjects.add(projectId);
    } else {
      coordinationPasses.set(projectId, undefined);
    }
    if (!coordinationNotificationWork) {
      coordinationNotificationWork = (async () => {
        try {
          await setImmediate();
          while (!coordinationNotificationsStopped && coordinationPasses.size) {
            const [nextProject, previous] = coordinationPasses.entries().next().value!;
            coordinationPasses.delete(nextProject);
            activeCoordinationProject = nextProject;
            const pass = previous ?? coordinationAttentionNotifications(nextProject);
            let next;
            try {
              // Yield between inspections and rotate Projects between pages.
              next = pass.next();
              while (!next.done && next.value === undefined && !coordinationNotificationsStopped) {
                await setImmediate();
                if (!coordinationNotificationsStopped) next = pass.next();
              }
            } catch (err) {
              context.logError({ err, projectId: nextProject }, "Workflow notification reconciliation failed");
            } finally {
              activeCoordinationProject = null;
            }
            if (coordinationNotificationsStopped) {
              pass.return(undefined);
              break;
            }
            if (next?.value !== "retained-page") {
              coordinationRepairReady.get(nextProject)?.();
              coordinationRepairReady.delete(nextProject);
            }
            if (next && !next.done) coordinationPasses.set(nextProject, pass);
            else if (dirtyCoordinationProjects.delete(nextProject)) coordinationPasses.set(nextProject, undefined);
            await setImmediate();
          }
        } finally {
          coordinationNotificationWork = undefined;
        }
      })();
    }
    return coordinationNotificationWork;
  };
  // Startup and periodic repair use a separate yielding sweep. Routine work
  // can complete between repair items without waiting for historical scopes.
  const reconcileCoordinationAttentionNotifications = (): Promise<void> => {
    if (coordinationNotificationsStopped) return Promise.resolve();
    if (!coordinationRepairWork) {
      coordinationRepairWork = (async () => {
        try {
          const projects = store.listProjects().map(project => project.id);
          const initialProjects = new Set([...projects, ...workspace.coordinationNotificationProjectIds(),
            ...coordinationV3.coordinationAttentionPendingProjects()]);
          // Close retained notices first and allow one exact slice per Project.
          // New exact changes can keep arriving throughout the historical sweep.
          await Promise.all([...initialProjects].map(projectId => new Promise<void>(resolve => {
            coordinationRepairReady.set(projectId, resolve);
            void scheduleCoordinationAttentionNotifications(projectId);
          })));
          if (coordinationNotificationsStopped) return;
          const repairs = new Map(projects.map(projectId => [projectId, inspectCoordinationCandidates(projectId,
            coordinationV3.coordinationAttentionCandidatePages(projectId, attentionPageSize))]));
          while (!coordinationNotificationsStopped && repairs.size) {
            const [projectId, pass] = repairs.entries().next().value!;
            repairs.delete(projectId);
            try {
              let next = pass.next();
              while (!next.done && next.value !== "page" && !coordinationNotificationsStopped) {
                await setImmediate();
                if (!coordinationNotificationsStopped) next = pass.next();
              }
              if (!next.done && !coordinationNotificationsStopped) repairs.set(projectId, pass);
              else pass.return(undefined);
            } catch (err) {
              context.logError({ err, projectId }, "Workflow notification repair failed");
            }
            await setImmediate();
          }
          for (const pass of repairs.values()) pass.return(undefined);
        } finally {
          coordinationRepairWork = undefined;
        }
      })();
    }
    return coordinationRepairWork;
  };
  const startCoordinationAttentionNotifications = (): void => {
    if (attentionTimer || coordinationNotificationsStopped) return;
    const repair = () => void reconcileCoordinationAttentionNotifications()
      .catch(err => context.logError({ err }, "Workflow notification repair failed"));
    repair();
    let nextRepairAt = Date.now() + 5 * 60_000;
    attentionTimer = setInterval(() => {
      try {
        for (const projectId of coordinationV3.coordinationAttentionPendingProjects()) {
          void scheduleCoordinationAttentionNotifications(projectId);
        }
        if (Date.now() >= nextRepairAt) {
          nextRepairAt = Date.now() + 5 * 60_000;
          repair();
          if (deferredFailureProjects.size) reconcileCommunicationFailureNotifications();
        }
      } catch (err) {
        context.logError({ err }, "Workflow notification backstop failed");
      }
    }, 1_000);
    attentionTimer.unref();
  };
  const stopCoordinationAttentionNotifications = async (): Promise<void> => {
    coordinationNotificationsStopped = true;
    if (attentionTimer) clearInterval(attentionTimer);
    for (const pass of coordinationPasses.values()) pass?.return(undefined);
    coordinationPasses.clear();
    dirtyCoordinationProjects.clear();
    for (const ready of coordinationRepairReady.values()) ready();
    coordinationRepairReady.clear();
    await Promise.allSettled([coordinationNotificationWork, coordinationRepairWork]);
  };
  const reconcileContextRolloverFormatNotifications = (): void => {
    // An episode observes this host's retained handles. After a host restart
    // that observation has ended; canonical Run recovery/unknown-outcome
    // notices remain independent. Do not keep a departed host's status live.
    const restartCursor = workspace.cursor();
    workspace.forEachNotification(notification => {
      const key = notification.dedupeKey;
      if (notification.kind === "information" && key?.startsWith("runtime-cleanup-status:")
        && (notification.status ?? "open") === "open") workspace.setNotificationStatus(notification.id, "resolved");
    });
    // Earlier builds presented automatic cleanup as an operator obligation.
    // Reclassify those retained projections on restart without settling work,
    // declaring a process exited, or clearing actionable uncertain outcomes.
    const demotedCleanupIds = new Set<string>();
    for (const prefix of ["runtime-teardown:", "provider-run-cleanup:", "context-rollover:"]) {
      workspace.forEachOpenOperationalNotification(prefix, notification => {
        const key = notification.dedupeKey;
        if (!key || (prefix === "context-rollover:" && !key.endsWith(":session-retirement"))) return;
        demotedCleanupIds.add(notification.id);
        createOperationalNotification({
          dedupeKey: key, informational: true, category: "system", severity: "info",
          title: "Previous Automatic Cleanup Status",
          body: "The previous host recorded delayed provider cleanup. Agent activity shows current recovery details. This status does not establish a work outcome or require a user decision.",
          projectId: notification.projectId,
          conversationId: notification.conversationId,
          agentId: notification.agentId,
          ...(notification.agentId ? { action: { kind: "open_agent", targetId: notification.agentId } } : {}),
        });
      });
    }
    // Already queued urgent pushes must not outlive their reclassification.
    if (demotedCleanupIds.size) for (const delivery of workspace.listPushDeliveries()) {
      if (delivery.status === "pending" && demotedCleanupIds.has(delivery.notificationId)) {
        workspace.updatePushDelivery({ notificationId: delivery.notificationId,
          deviceId: delivery.deviceId, status: "abandoned", lastError: "Automatic cleanup has no user-owned resolution" });
      }
    }
    publishWorkspaceSince(restartCursor);
    // Older builds incorrectly classified a rejected handoff format as an
    // operator decision. The retained provider context is still authoritative,
    // and corrected builds retry unusable output internally, so these notices
    // have no user-owned resolution and must disappear after deployment.
    workspace.forEachOpenOperationalNotification("context-rollover:", (notification) => {
      const key = notification.dedupeKey;
      if (!key || ![":handoff-missing", ":outcome-unknown"].some(
        (suffix) => key.endsWith(suffix),
      )) return;
      resolveOperationalNotification(key);
    });
  };
  const reconcileProjectDeletionOperationalNotifications = (): void => {
    workspace.forEachOpenOperationalNotification("agent-deletion:", notification => {
      const match = notification.dedupeKey?.match(/^agent-deletion:([^:]+):cleanup-pending$/u);
      if (!match || !notification.projectId) return;
      const done = store.sqlite.prepare(`SELECT 1 FROM agent_deletion_receipts
        WHERE id = ? AND project_id = ? AND storage_cleanup_completed = 1 AND server_cleanup_completed = 1`)
        .get(match[1], notification.projectId);
      if (done) resolveOperationalNotification(notification.dedupeKey!);
    });
    for (const receipt of store.listPendingProjectDeletionReceipts()) {
      createOperationalNotification({
        dedupeKey: `project-deletion:${receipt.projectId}`,
        category: "system",
        severity: "attention",
        title: "Project Deletion Cleanup Needs Attention",
        body: `The Project was deleted, but filesystem cleanup is still retrying. ${receipt.lastError ?? "Retry deletion to continue cleanup."}`.slice(0, 1_000),
      });
    }
    workspace.forEachOpenOperationalNotification("project-deletion:", (notification) => {
      const key = notification.dedupeKey;
      if (!key) return;
      const projectId = key.slice("project-deletion:".length);
      const receipt = store.getProjectDeletionReceipt(projectId);
      if (receipt?.storageCleanupCompleted && receipt.draftCleanupCompleted &&
          receipt.assetAuthorityCleanupCompleted) {
        resolveOperationalNotification(key);
      }
    });
  };

  return {
    agentWorkProjection,
    createOperationalNotification,
    projectWorkspaceNotificationKey,
    reconcileCommunicationFailureNotifications,
    isNotificationPushCurrent,
    reconcileChatDeletionReviewActions,
    reconcileNotificationPushEligibility,
    reconcileOperationalActionClassification,
    reconcileLegacyOperationalActions,
    reconcileContextRolloverFormatNotifications,
    reconcileCoordinationAttentionNotifications,
    scheduleCoordinationAttentionNotifications,
    startCoordinationAttentionNotifications,
    stopCoordinationAttentionNotifications,
    reconcileProjectDeletionOperationalNotifications,
    reconcileProjectWorkspace,
    resolveOperationalNotification,
  };
}
