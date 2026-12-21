import type { AgentStore, CoordinationV3Store, WorkspaceStore } from '@ponderosa/agents';
import type { BranchAttentionDto, BranchDefinition, BranchGateResolution, WorkspaceNotificationDto } from '@ponderosa/core';
import { activeChatResourceOwner } from './branch-resource-owner.js';
import { decisionInProduct, notificationInProduct, resourceInProduct } from './product-scope.js';

type AttentionStores = {
  store: AgentStore;
  workspace: WorkspaceStore;
  coordination: CoordinationV3Store;
};

function branchGateReference(notice: Pick<WorkspaceNotificationDto, "dedupeKey">) {
  const match = /^branch-gate:([^:]+):(\d+)$/u.exec(notice.dedupeKey ?? '');
  return match ? { id: match[1]!, revision: Number(match[2]) } : undefined;
}

export function branchAttentionRun(store:Pick<AgentStore,'sqlite'>, notice: Pick<WorkspaceNotificationDto, "dedupeKey" | "branchExecutionId">) {
  const ref = branchGateReference(notice);
  const gate = ref ? store.sqlite.prepare(`
    SELECT g.state,g.revision,g.response_json,s.id step_execution_id,s.step_id,s.execution_id
    FROM branch_gates g JOIN branch_step_executions s ON s.id=g.step_execution_id WHERE g.id=?
  `).get(ref.id) as {state:string;revision:number;response_json:string|null;step_execution_id:string;step_id:string;execution_id:string} | undefined : undefined;
  const executionId = ref ? gate?.execution_id : notice.branchExecutionId;
  const run = executionId ? store.sqlite.prepare(`
    SELECT e.id,e.branch_id,b.name, v.definition_json
    FROM branch_executions e JOIN branches b ON b.id=e.branch_id AND b.deleting=0
    LEFT JOIN branch_versions v ON v.id=e.version_id AND v.branch_id=e.branch_id
    WHERE e.id=?
  `).get(executionId) as {id:string;branch_id:string;name:string;definition_json:string|null} | undefined : undefined;
  if (!run) return undefined;
  const step = gate && run.definition_json
    ? (JSON.parse(run.definition_json) as BranchDefinition).steps.find(row => row.id === gate.step_id) : undefined;
  const gateState: BranchAttentionDto['state'] | undefined = ref && gate && (
    gate.revision === ref.revision && gate.state === 'waiting' ? 'open'
      : gate.revision === ref.revision + 1 && gate.state === 'resolved' ? 'resolved'
      : gate.revision === ref.revision + 1 && gate.state === 'canceled' ? 'cancelled'
      : 'superseded'
  );
  const resolution = gateState==='resolved' && gate?.response_json ? JSON.parse(gate.response_json) as BranchGateResolution : undefined;
  return {
    branchId: run.branch_id, executionId: run.id, workflowName:run.name,
    ...(resolution ? {result:resolution.decision==='reject'?'Rejected':resolution.decision==='retry'?'Retry approved':'Approved',
      selection:resolution.choice} : {}),
    ...(ref && gate && gateState ? {gateId:ref.id, gateRevision:ref.revision, gateState, stepExecutionId:gate.step_execution_id} : {}),
    ...(step ? {stepName:step.label?.trim() || (step.kind === 'human_gate' ? 'Approval' : 'Step review')} : {}),
  };
}

export function branchAttentionChat(store: AgentStore, chatId: string | undefined) {
  const chat = chatId && activeChatResourceOwner(store, 'chat', chatId);
  return chat && chat.branchId && chatId && store.getChatContext(chatId) ? {
    branchId:chat.branchId, projectId:chat.projectId, chatId,
    ...(chat.executionId ? {executionId:chat.executionId} : {}),
  } : undefined;
}

/** A notice is a locator. Canonical record ownership, not its saved route, grants the destination. */
export function resolveBranchAttention(stores: AttentionStores, notice: WorkspaceNotificationDto): BranchAttentionDto {
  const {store, workspace, coordination} = stores;
  const unavailable: BranchAttentionDto = {state:'unavailable'};
  const chatTarget = (chatId: string | undefined) => branchAttentionChat(store,chatId);
  const allowedNotice = notificationInProduct(store, notice, 'branches');
  const notifiedAgentId=notice.agentId ?? (notice.action?.kind==='open_agent'?notice.action.targetId:undefined);
  const fallbackChat=chatTarget(notice.conversationId ?? (notice.action?.kind==='open_conversation'?notice.action.targetId:undefined))
    ?? (notifiedAgentId && resourceInProduct(store,'agent',notifiedAgentId,'branches')
      ? chatTarget(store.getAgent(notifiedAgentId)?.conversationId) : undefined);
  // A formerly authorized notice with stale owners may still offer a currently
  // accessible container. Its saved description is subject to a separate check.
  const notifiedBranchId=notice.branchId ?? (notice.action?.kind==='open_branch'?notice.action.targetId:undefined);
  const fallback = fallbackChat ? {kind:'chat' as const,...fallbackChat}
    : notifiedBranchId && resourceInProduct(store,'branch',notifiedBranchId,'branches') ? {kind:'workflow' as const,branchId:notifiedBranchId} : undefined;
  const missing = {...unavailable,...(fallback ? {fallback} : {})};
  const reason = allowedNotice ? notice.body : undefined;
  const state = notice.status === 'resolved' || notice.recoveredAt ? 'resolved' : 'open';

  if (notice.decision || notice.action?.kind === 'open_decision') {
    const id = notice.decision?.id ?? notice.action?.targetId;
    const decision = id && workspace.getDecision(id);
    if (!decision || !decisionInProduct(store,decision,'branches')) return missing;
    const chat = chatTarget(decision.conversationId ?? store.getAgent(decision.agentId)?.conversationId);
    if (!chat || chat.projectId !== decision.projectId) return missing;
    return {
      state:decision.appApproval?.state === 'superseded' ? 'superseded' : decision.status === 'pending' ? 'open' : decision.status,
      reason:reason ?? decision.question, ...(decision.response?.respondedAt ? {receiptAt:decision.response.respondedAt} : {}),
      target:{kind:'chat',...chat,focusMessageId:`decision:${decision.id}`},
    };
  }

  if (branchGateReference(notice) || (notice.branchExecutionId && !notice.workContext && !notice.resolution)) {
    const run = branchAttentionRun(store,notice);
    if (!run) return missing;
    return {state:run.gateState ?? state,reason,receiptResult:run.result,receiptSelection:run.selection,stepName:run.stepName,receiptAt:notice.resolvedAt ?? notice.recoveredAt,
      target:{kind:'run',branchId:run.branchId,executionId:run.executionId,
        ...(run.gateId ? {gateId:run.gateId,gateRevision:run.gateRevision,stepExecutionId:run.stepExecutionId} : {})}};
  }

  const work = (notice.heldContextRequestId ? { kind: "request" as const, recordId: notice.heldContextRequestId } : notice.workContext) ?? (notice.resolution ? {kind:'request' as const,recordId:notice.resolution.requestId} : undefined);
  if (work) {
    const id = work.recordId;
    const activation = work.kind === 'activation' ? store.sqlite.prepare(
      "SELECT agent_id agentId,project_id projectId,scope_key scopeKey FROM agent_activations WHERE id=?"
    ).get(id) as {agentId:string;projectId:string;scopeKey:string} | undefined : undefined;
    const request = work.kind === 'request' ? coordination.getRequest(id) : undefined;
    const join = work.kind === 'join' ? coordination.getJoin(id) : undefined;
    const agentId = activation?.agentId ?? request?.recipientAgentId ?? join?.ownerAgentId;
    const projectId = activation?.projectId ?? request?.projectId ?? join?.projectId;
    const agent = agentId && resourceInProduct(store,'agent',agentId,'branches') ? store.getAgent(agentId) : undefined;
    const chat = chatTarget(agent?.conversationId);
    const recordChat = request?.conversationId ?? join?.conversationId
      ?? (activation?.scopeKey.startsWith('conversation:') ? activation.scopeKey.slice(13) : undefined);
    if (!chat || !agent || projectId !== chat.projectId) return missing;
    if (recordChat && chatTarget(recordChat)?.projectId !== projectId) return missing;
    const receipt = activation && notice.category === 'communication' && notice.communicationEventId
      ? coordination.deliveryReceiptsForCommunication(projectId,notice.communicationEventId)
        .find(receipt=>receipt.activationId===id && receipt.targetAgentId===agent.id) : undefined;
    const delivered = receipt && ['processed','recovered','cancelled'].includes(receipt.state);
    return {
      state:request?.recoverySuccessorRequestId ? 'superseded' : delivered ? 'resolved' : state,
      reason, receiptAt:notice.resolvedAt ?? notice.recoveredAt ?? (delivered ? receipt.updatedAt : undefined),
      ...(delivered ? {receiptResult:receipt.state==='cancelled'?'Delivery cancelled':'Delivery processed'} : {}),
      target:{kind:'work',...chat,agentId:agent.id,focusId:`${work.kind}:${id}`},
    };
  }

  if (fallback && allowedNotice) return {state, reason, target:fallback};
  return missing;
}
