import {createHash} from 'node:crypto';
import {CapabilityPolicyStore, stableJson, type AgentStore, type BranchStore, type WorkspaceStore} from '@ponderosa/agents';
import {CAPABILITY_IDS, type BranchDto, type DecisionDto} from '@ponderosa/core';
import {activeChatResourceOwner} from './branch-resource-owner.js';
import {decisionPayloadError} from './decision-payload.js';

type Owner = {agentId:string;projectId:string;chatId:string};
type Scope = Extract<NonNullable<DecisionDto['approvalScope']>,{kind:'assistant_branch_lifecycle'}>;
const refusal = (message:string,statusCode=409) => Object.assign(new Error(message),{statusCode});
const label = (value:string) => value.replace(/[\s\p{Cf}]+/gu,' ').replace(/[\\`*_[\]{}<>!#|~]/gu,'\\$&');

export function branchDeletionReview(store:AgentStore, branches:BranchStore, workspace:WorkspaceStore, branch:BranchDto) {
  const policies = new CapabilityPolicyStore(store.sqlite);
  const ids = [CAPABILITY_IDS.workspaceRead,CAPABILITY_IDS.workspaceStartWork];
  const chats = store.sqlite.prepare('SELECT id,title FROM conversations WHERE branch_id=? ORDER BY id LIMIT 101')
    .all(branch.id) as {id:string;title:string}[];
  const agents = store.sqlite.prepare(`SELECT a.id,a.title,a.conversation_id chatId FROM agents a JOIN conversations c
    ON c.id=a.conversation_id AND c.project_id=a.project_id WHERE c.branch_id=? AND a.deleted_at IS NULL ORDER BY a.id LIMIT 101`)
    .all(branch.id) as {id:string;title:string;chatId:string}[];
  const callers = store.sqlite.prepare(`SELECT 1 FROM branch_dependencies
    WHERE target_branch_id=? AND branch_id!=? LIMIT 1`).get(branch.id,branch.id);
  if (callers) throw refusal('Other workflows depend on this workflow.');
  for (const chat of chats) {
    if (activeChatResourceOwner(store,'chat',chat.id)?.branchId !== branch.id ||
        ids.some(id=>policies.resolveForChat(chat.id).restrictedCapabilityIds.includes(id))) {
      throw refusal('The workflow contains a Chat unavailable for deletion review.');
    }
  }
  for (const agent of agents) {
    if (activeChatResourceOwner(store,'agent',agent.id)?.branchId !== branch.id ||
        ids.some(id=>policies.resolveForAgent(agent.id).restrictedCapabilityIds.includes(id))) {
      throw refusal('The workflow contains an Agent unavailable for deletion review.');
    }
  }
  // Native cancellation walks called executions across Branch owners.
  const foreignExecution = store.sqlite.prepare(`WITH RECURSIVE callers(id) AS (
    SELECT parent_execution_id FROM branch_executions
      WHERE branch_id!=@branch AND parent_execution_id IS NOT NULL AND state IN ('queued','running','waiting')
    UNION
    SELECT e.parent_execution_id FROM branch_executions e JOIN callers c ON e.id=c.id
      WHERE e.parent_execution_id IS NOT NULL AND e.branch_id!=@branch
  ) SELECT 1 FROM callers c JOIN branch_executions e ON e.id=c.id WHERE e.branch_id=@branch LIMIT 1`).get({branch:branch.id});
  if (foreignExecution) {
    throw refusal('A called execution in another workflow is still active. Let it settle before reviewing deletion.');
  }
  const executions = store.sqlite.prepare(`SELECT id,state,revision FROM branch_executions
    WHERE branch_id=? AND state IN ('queued','running','waiting') ORDER BY id LIMIT 101`).all(branch.id);
  const providerRuns = store.sqlite.prepare(`SELECT r.id,r.status FROM scheduler_runs r JOIN agents a ON a.id=r.agent_id
    JOIN conversations c ON c.id=a.conversation_id
    WHERE c.branch_id=? AND r.status IN ('leased','running') ORDER BY r.id LIMIT 101`).all(branch.id);
  const openRequests = store.sqlite.prepare(`SELECT r.id,r.state,r.version FROM coordination_requests r
    JOIN conversations c ON c.id=r.conversation_id
    WHERE c.branch_id=? AND r.terminal_at IS NULL ORDER BY r.id LIMIT 101`).all(branch.id);
  const pendingActivations = store.sqlite.prepare(`SELECT a.id,a.state FROM agent_activations a
    JOIN agents owner ON owner.id=a.agent_id JOIN conversations c ON c.id=owner.conversation_id
    WHERE c.branch_id=? AND a.state IN ('pending','retry_pending','attached') ORDER BY a.id LIMIT 101`).all(branch.id);
  const pendingDeliveries = store.sqlite.prepare(`SELECT d.id,r.agent_id FROM communication_v4_next_run_deliveries d
    JOIN communication_v4_next_run_recipients r ON r.delivery_id=d.id
    JOIN conversations c ON c.id=d.conversation_id WHERE c.branch_id=? AND r.state='pending'
    ORDER BY d.id,r.agent_id LIMIT 101`).all(branch.id);
  const occurrences = store.sqlite.prepare(`SELECT id FROM trigger_occurrences
    WHERE branch_id=? AND state='pending' ORDER BY id LIMIT 101`).all(branch.id);
  const decisions = chats.flatMap(chat=>workspace.listDecisions({conversationId:chat.id,status:'pending'}).map(item=>item.id)).sort();
  if ([chats,agents,executions,providerRuns,openRequests,pendingActivations,pendingDeliveries,occurrences,decisions].some(items=>items.length>100))
    throw refusal('This workflow has too much owned state for one exact deletion review.');
  const configurationRevision = store.sqlite.prepare('SELECT configuration_revision FROM branches WHERE id=?').pluck().get(branch.id);
  const reviewHash = createHash('sha256').update(stableJson({
    branch, configurationRevision, chats, agents, executions, providerRuns, openRequests, pendingActivations, pendingDeliveries,
    occurrences, decisions, trigger:branches.trigger(branch.id),
  })).digest('hex');
  return {reviewHash,context:[
    `${label(branch.name)} (${branch.id}) · Version ${branch.versionId || 'unpublished'}`,
    ...chats.map(chat=>`- ${label(chat.title)} (${chat.id}): ${agents.filter(agent=>agent.chatId===chat.id)
      .map(agent=>`${label(agent.title)} (${agent.id})`).join(', ') || 'no Agents'}`),
    `Workflow admission is ${branch.enabled?'enabled':'disabled'}. This affects ${executions.length} active executions, ${providerRuns.length} active provider Runs, ${openRequests.length} open Requests, ${pendingActivations.length + pendingDeliveries.length} pending deliveries, ${occurrences.length} pending trigger occurrences and ${decisions.length} pending Decisions.`,
    'Native cleanup stops owned active work before removing the workflow, its history and its owned Chat and Agent state. User working folders remain.',
  ].join('\n')};
}

export function assistantBranchApproval(workspace:WorkspaceStore, owner:Owner) {
  const epoch = () => workspace.getPreferences().outputApps?.agentEpochs?.[owner.agentId] ?? 0;
  function scopeOf(decision:DecisionDto | undefined, action:Scope['action'], branchId:string) {
    if (decision?.approvalScope?.kind !== 'assistant_branch_lifecycle' || decision.approvalScope.action !== action ||
        decision.approvalScope.branchId !== branchId || decision.approvalScope.assistantEpoch !== epoch() ||
        decision.agentId !== owner.agentId || decision.projectId !== owner.projectId || decision.conversationId !== owner.chatId) {
      throw refusal('Workflow Decision unavailable in this Assistant conversation.',404);
    }
    return decision.approvalScope;
  }
  function approved(decisionId:string, action:Scope['action'], branchId:string) {
    const decision = workspace.getDecision(decisionId);
    const scope = scopeOf(decision,action,branchId);
    if (decision?.status !== 'resolved' || decision.response?.optionId !== 'approve') {
      throw refusal('The operator has not approved this exact workflow decision.');
    }
    return scope;
  }
  function request(input:{
    action:Scope['action'];branchId:string;key:string;reviewHash:string;context:string;runId:string;coordinationRunId:string;
  }) {
    const idempotencyKey = 'assistant-branch-lifecycle:'+input.action+':'+input.key;
    const prior = workspace.decisionForIdempotency(owner.agentId,idempotencyKey);
    let decision: DecisionDto;
    if (prior) {
      if (scopeOf(prior,input.action,input.branchId).reviewHash !== input.reviewHash)
        throw refusal('The workflow changed. Request a fresh review with a new key.');
      decision = prior;
    } else {
      const prompt = { mode:'approval' as const,
        question:input.action==='review_saved_result'?'Record this saved workflow result?':
          input.action==='enable'?'Enable this workflow?':'Permanently delete this workflow?',
        context:input.context, options:[{id:'approve',label:'Approve'},{id:'decline',label:'Decline'}], allowOther:false,
      };
      if (decisionPayloadError(prompt)) throw refusal('This exact workflow review is too large for one Decision.',413);
      decision = workspace.createDecision({...prompt,idempotencyKey,agentId:owner.agentId,projectId:owner.projectId,
        conversationId:owner.chatId,runId:input.runId,coordinationRunId:input.coordinationRunId,blocking:false,
        approvalScope:{kind:'assistant_branch_lifecycle',action:input.action,branchId:input.branchId,
          assistantEpoch:epoch(),reviewHash:input.reviewHash}});
    }
    if (decision.status === 'pending') {
      workspace.createNotification({
        kind:'decision',category:'decision',severity:'attention',status:'open',dedupeKey:'decision:'+decision.id,
        action:{kind:'open_decision',targetId:decision.id},title:decision.question,body:decision.question,
        agentId:owner.agentId,conversationId:owner.chatId,projectId:owner.projectId,
        decision:{id:decision.id,mode:decision.mode,options:decision.options,allowOther:false,status:'pending'},
      },true);
    }
    return {decisionId:decision.id,state:decision.status==='pending'?'awaiting_approval':
      decision.response?.optionId==='approve'?'approved':'declined'};
  }
  return {approved,request};
}
