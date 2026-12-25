import { correctionSelectionForAnswer, correctionExchangeForAnswer } from "../assistant-correction-choices.js";
import {assistantForegroundControl, conflictsWithNamedCorrectionTarget} from "../assistant-message-intake.js";
import { assistantProjectTitle, assistantTaskReceiptPath, assistantTaskResultCoverage, assistantWorkLink, executionResultKey, commitAssistantTaskResult, reportedAssistantResult, requestResultKey, verifiedAssistantTaskResult } from "../assistant-result-delivery.js";
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { assistantWorkerAvailable, CapabilityPolicyStore, type AgentStore, type AssistantTaskStore, type CoordinationV3Store } from '@ponderosa/agents';
import { normalizeAssistantTimeZone, BRANCH_FINISHED_STATES, CAPABILITY_IDS, PONDEROSA_ASSISTANT_TASK_TOOL, TERMINAL_REQUEST_STATES, type AssistantTask, type AssistantTaskCreate,
  type AssistantTaskListDto, type AssistantTaskOwner, type AssistantTaskPatch, type AssistantTaskState, type AssistantTaskSummary,
  type AssistantTaskWatchEvidence, type AssistantTaskWatchInput, type AssistantTaskWatchTarget, type CommunicationEvent } from '@ponderosa/core';
import type { FastifyInstance } from 'fastify';
import type { ActiveRun, AgentMessageCapability } from '../app-contracts.js';
import type { AssetStore } from '../assets.js';
import { communicationArtifactId } from '../communication-artifacts.js';
import { createAssistantHostAccess } from '../assistant-host-access.js';
import { exactObjectFields, validatedObject } from '../object-validation.js';
import { artifactInProduct } from '../product-scope.js';
import { assistantAssignmentWorkerHold, selectAssistantSpecialist, specialistScope } from "../assistant-specialists.js";
import type { OutputAgentApps } from '../output-agent-apps.js';

interface Context {
  store: AgentStore;
  assets: Pick<AssetStore, 'authoritativeRuntimeArtifact'>;
  tasks: AssistantTaskStore;
  coordination: CoordinationV3Store;
  outputApps: Pick<OutputAgentApps, 'status'>;
  capabilities: ReadonlyMap<string, AgentMessageCapability>;
  activeRuns: ReadonlyMap<string, ActiveRun>;
  ownsRun(capability: AgentMessageCapability, run: ActiveRun | undefined): boolean;
  notify(): void;
  hasBlockingDecision(owner: AssistantTaskOwner, runId?: string): boolean;
  availableCapacity(): boolean;
  hasPendingWorkerDecision(agentId: string): boolean;
  readyAssignmentEngines(): string[];
  assignmentWait(engineId: string, agentId: string): "capacity" | "provider" | "access" | undefined;
  reconcile(filter: {projectId: string; communicationEventId: string}): Promise<unknown>;
}

const path = '/api/branches/assistant/tasks';
const failure = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});
const encode = encodeURIComponent;


export function changeAssistantTaskState(tasks: AssistantTaskStore, current: AssistantTaskOwner, taskId: string,
  revision: unknown, action: unknown): AssistantTask {
  const task = tasks.get(current, taskId);
  if (!task) throw failure('Assistant task unavailable.', 404);
  if (!Number.isSafeInteger(revision) || (action !== 'pause' && action !== 'resume' && action !== 'cancel')) {
    throw failure('An exact task revision and a valid action are required.', 400);
  }
  if (task.revision !== revision) throw failure('The task changed. Check its current status and retry.', 409);
  if (task.state === 'completed' || task.state === 'cancelled' ||
      (action === 'resume' && task.state !== 'paused') || (action === 'pause' && task.state === 'paused')) {
    throw failure('That action is unavailable for the current task.', 409);
  }
  const state: AssistantTaskState = action === 'cancel' ? 'cancelled' : action === 'pause' ? 'paused' : 'open';
  const updated = tasks.update(current, task.id, task.revision, {state});
  return updated;
}

export function registerAssistantTaskRoutes(app: FastifyInstance, context: Context): () => boolean {
  const {store, tasks, coordination} = context;
  const policies = new CapabilityPolicyStore(store.sqlite);
  const host = createAssistantHostAccess(store);
  const humanSourceAttached = store.sqlite.prepare(`
    SELECT 1 FROM scheduler_run_activations a
    JOIN activation_sources s ON s.activation_id=a.activation_id
    WHERE a.run_id=? AND s.source_kind='communication' AND s.source_id=?
    LIMIT 1`);

  const foregroundAssignmentSource = store.sqlite.prepare(`
    SELECT a.id, json_extract(c.payload_json,'$.assistantForegroundSelection') selection,
      json_extract(a.payload_json,'$.assistantAcknowledgementTaskId') taskId
    FROM scheduler_prompt_injections injection
    JOIN json_each(injection.activation_ids_json) member
    JOIN scheduler_run_activations attached ON attached.run_id=injection.run_id AND attached.activation_id=member.value
    JOIN agent_activations a ON a.id=attached.activation_id AND a.kind='human_message' AND a.state='attached'
    JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='communication'
    JOIN runtime_communications c ON c.id=source.source_id AND c.project_id=a.project_id
    WHERE injection.id=? AND a.agent_id=? AND a.project_id=? AND a.scope_key=?
      AND json_extract(c.payload_json,'$.assistantAssignment')=a.agent_id
      AND json_type(c.payload_json,'$.assistantForegroundSelection')='object'
      AND json_extract(c.payload_json,'$.communication.eventId')=?
      AND NOT EXISTS (SELECT 1 FROM activation_sources other
        WHERE other.activation_id=a.id AND other.source_kind<>'communication')
    LIMIT 1`);
  const pendingForegroundReply = store.sqlite.prepare(`
    SELECT 1 FROM required_reply_obligations
    WHERE run_id=? AND source_activation_id=? AND agent_id=? AND project_id=? AND scope_key=?
      AND state='pending' AND delivery_phase='initial' AND terminal_at IS NULL
      AND satisfied_communication_id IS NULL AND interim_communication_id IS NULL
      AND blocking_decision_id IS NULL AND recovery_activation_id IS NULL
      AND json_extract(reply_authority_json,'$.intent')='direct_to_user'`);
  const saveForegroundAssignment = store.sqlite.prepare(`UPDATE agent_activations
    SET payload_json=json_set(payload_json,'$.assistantDisposition','assignment','$.assistantAcknowledgementTaskId',?),
      updated_at=? WHERE id=? AND state='attached' AND json_extract(payload_json,'$.assistantDisposition') IS NULL`);

  const foregroundCorrectionSource = store.sqlite.prepare(`
    SELECT c.id FROM scheduler_prompt_injections injection
    JOIN json_each(injection.activation_ids_json) member
    JOIN scheduler_run_activations attached ON attached.run_id=injection.run_id AND attached.activation_id=member.value
    JOIN agent_activations a ON a.id=attached.activation_id AND a.kind='human_message'
    JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='communication'
    JOIN runtime_communications c ON c.id=source.source_id AND c.project_id=a.project_id
    WHERE injection.id=? AND a.agent_id=? AND a.project_id=? AND a.scope_key=?
      AND json_extract(c.payload_json,'$.assistantForegroundInput')=1
      AND json_extract(c.sender_json,'$.kind')='user'
      AND json_extract(a.payload_json,'$.assistantCorrectionNeedsTarget') IS NOT 1
      AND json_extract(a.payload_json,'$.assistantAcknowledgementTaskId') IS NULL
      AND json_extract(c.payload_json,'$.communication.eventId')=?
      AND NOT EXISTS (
        SELECT 1 FROM required_reply_obligations reply
        JOIN runtime_communications clarification ON clarification.id=reply.satisfied_communication_id
          AND clarification.project_id=a.project_id
          AND json_extract(clarification.payload_json,'$.assistantCorrectionSourceEventId')=json_extract(c.payload_json,'$.communication.eventId')
        WHERE reply.source_activation_id=a.id AND reply.agent_id=a.agent_id
          AND reply.project_id=a.project_id AND reply.scope_key=a.scope_key AND reply.state='satisfied'
      )`);

  const foregroundReviewSource = store.sqlite.prepare(`
    SELECT 1 FROM scheduler_prompt_injections injection
    JOIN json_each(injection.activation_ids_json) member
    JOIN scheduler_run_activations attached ON attached.run_id=injection.run_id AND attached.activation_id=member.value
    JOIN agent_activations a ON a.id=attached.activation_id AND a.kind='human_message'
    JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='communication'
    WHERE injection.id=? AND a.agent_id=? AND a.project_id=? AND a.scope_key=? AND source.source_id=?
    LIMIT 1`);

  const activeTaskTitles = store.sqlite.prepare(`
    SELECT id, json_extract(details_json,'$.outcome') outcome FROM assistant_tasks
    WHERE agent_id=? AND project_id=? AND conversation_id=? AND state IN ('open','waiting')`);
  const targetLabel = (text: string) => text.trim().replace(/\.$/u,'').trim().toLowerCase();
  function targetsForAnswer(owner: AssistantTaskOwner, text: string) {
    const label = targetLabel(text);
    if (!label) return [];
    return (activeTaskTitles.all(owner.agentId,owner.projectId,owner.conversationId) as Array<{id:string;outcome:string}>)
      .filter(task => {
        const title = targetLabel(task.outcome.split('\n',1)[0] ?? '');
        return label === task.id || Boolean(title && (label === title || label === 'the '+title));
      });
  }
  function scopedClarificationAnswer(owner: AssistantTaskOwner, instruction: CommunicationEvent,
      questionId: string, answerId: string) {
    const question = store.getCommunicationEvent(owner.projectId,questionId);
    const answer = store.getCommunicationEvent(owner.projectId,answerId);
    if (!question || question.sender.kind !== 'agent' || question.sender.agentId !== owner.agentId ||
        question.conversationId !== owner.conversationId || question.intent !== 'user_dm' ||
        question.audience.kind !== 'user_agent' || question.audience.agentId !== owner.agentId ||
        question.document || question.attachments?.length ||
        !answer || answer.sender.kind !== 'user' || instruction.sender.kind !== 'user' ||
        question.audience.userId !== instruction.sender.userId || answer.sender.userId !== instruction.sender.userId || answer.conversationId !== owner.conversationId ||
        answer.intent !== 'user_dm' || answer.audience.kind !== 'user_agent' || answer.audience.agentId !== owner.agentId ||
        answer.document || answer.attachments?.length) return;
    return answer;
  }

  const consumedCorrectionAnswer = store.sqlite.prepare(`
    SELECT 1 FROM assistant_tasks task, json_each(task.details_json,'$.corrections') receipt
    WHERE task.project_id=? AND task.conversation_id=? AND task.agent_id=?
      AND json_extract(receipt.value,'$.resolution.answerId')=? LIMIT 1`);

  function isCorrectionAnswer(owner: AssistantTaskOwner, communication: CommunicationEvent) {
    if (communication.document || communication.attachments?.length) return false;
    if (consumedCorrectionAnswer.get(owner.projectId,owner.conversationId,owner.agentId,communication.eventId)) return true;
    const exchange = correctionExchangeForAnswer(store.sqlite,owner,communication.eventId);
    if (!exchange) return false;
    if (exchange.choices) return Boolean(correctionSelectionForAnswer(exchange.choices,communication.text));
    if (tasks.taskForSource(owner,communication.eventId)) return false;
    const original = store.getCommunicationEvent(owner.projectId,exchange.sourceId);
    const answer = original && scopedClarificationAnswer(owner,original,exchange.questionId,exchange.answerId);
    return Boolean(answer && targetsForAnswer(owner,answer.text).length === 1);
  }

  function resolveCorrection(owner: AssistantTaskOwner, promptId: string, runId: string, instruction: CommunicationEvent,
      taskId: string, revision: number, prior?: {questionId:string;answerId:string}) {
    const scope = 'conversation:'+owner.conversationId;
    const sources = coordination.activationIdsForInjection(promptId,runId);
    const exchange = coordination.activationPayloads(owner.agentId,sources,runId).flatMap(({payload}) => {
      const answerId = (payload as {communication?: {eventId?: string}} | undefined)?.communication?.eventId;
      if (!answerId || !foregroundCorrectionSource.get(promptId,owner.agentId,owner.projectId,scope,answerId)) return [];
      const match = correctionExchangeForAnswer(store.sqlite,owner,answerId);
      return match?.sourceId === instruction.eventId ? [match] : [];
    });
    if (exchange.length !== 1) return;
    const {choices,questionId,answerId} = exchange[0]!;
    const resolution = {questionId,answerId};
    const answer = scopedClarificationAnswer(owner,instruction,questionId,answerId);
    if (!answer) return;
    if (prior) return prior.questionId === resolution.questionId && prior.answerId === resolution.answerId ? resolution : undefined;
    // Legacy typed receipts have no choice snapshot. Keep their original exact-title semantics.
    if (!choices) {
      const matches = targetsForAnswer(owner,answer.text);
      if (matches.length === 1 && matches[0]?.id === taskId) return resolution;
      return;
    }
    const matches = correctionSelectionForAnswer(choices,answer.text);
    if (matches?.length !== 1 || matches[0]?.taskId !== taskId) return;
    if (matches[0].revision !== revision) {
      throw failure('The offered task revision changed. Keep the original instruction and refresh the choices.',409);
    }
    if (correctionSelectionForAnswer(choices,instruction.text)) {
      throw failure('The original instruction only identifies a task. Clarify the correction.',409);
    }
    return resolution;
  }

  function owner(): AssistantTaskOwner {
    const current = context.outputApps.status().app;
    if (!current) throw failure('The Assistant is unavailable.', 404);
    return {projectId: current.projectId, conversationId: current.chatId, agentId: current.agentId};
  }

  const parallelRequestId = (id: string) => 'assistant-assignment:' + id;
  const assignmentCapabilities = [CAPABILITY_IDS.workspaceRead, CAPABILITY_IDS.managedAgentCreate, CAPABILITY_IDS.workspaceStartWork];

  function taskFeedback(task: AssistantTask) {
    return task.feedbackEventIds.flatMap(id => {
      const source = store.getCommunicationEvent(task.projectId,id) ??
        (coordination.runtimeCommunication(id)?.payload as {communication?:CommunicationEvent} | undefined)?.communication;
      return source?.sender.kind === 'user' && source.conversationId === task.conversationId ? [{id,text:source.text}] : [];
    });
  }

  const commitAssignment = store.sqlite.transaction((createdFor?: string) => {
    if (!context.availableCapacity() || !context.outputApps.status().app) return false;
    const current = owner();
    const root = store.getAgent(current.agentId);
    if (!root) return false;
    const restricted = policies.resolveForAgent(root.id).restrictedCapabilityIds;
    if (assignmentCapabilities.some(id => restricted.includes(id))) return false;
    const defaults = {engine:root.activeEngine,model:root.model,effort:root.effort,speed:root.speed};
    const select = () => {
      for (const task of tasks.parallelAssignments(current,root.activeEngine,context.readyAssignmentEngines())) {
        if (createdFor !== undefined && createdFor !== task.id) continue;
        // This selection runs again in the immediate Request/watch commit after worker creation.
        if (task.assignments?.some(binding=>binding.role === 'builder') || tasks.hasPendingWorkspaceBuilder(current,task.id)) continue;
        const runtime = tasks.composerAssignment(task);
        const original = runtime && store.getCommunicationEvent(task.projectId,task.communicationEventId);
        if (runtime && (!original || store.getLatestCommunicationRevision(task.projectId,original.eventId))) continue;
        const selection = runtime ?? defaults;
        const requestId = parallelRequestId(task.id);
        const previousCreation = store.findAgentCreation(current.projectId,requestId);
        if (previousCreation && assistantAssignmentWorkerHold(store,current,selection,previousCreation,context.hasPendingWorkerDecision)) continue;
        return {task,original,selection,requestId,previousCreation};
      }
    };
    // Close the candidate read before mutating the native Request ledger.
    const selected = select();
    if (!selected) return false;
    const {task,original,selection,requestId,previousCreation} = selected;
    const scope = specialistScope(store,current,selection,restricted,original);
    const worker = previousCreation ?? (scope && selectAssistantSpecialist(
      store,policies,current,selection,restricted,scope,context.hasPendingWorkerDecision,
    ));
    if (!worker) return {taskId:task.id,projectId:current.projectId,conversationId:current.conversationId,
      managerAgentId:current.agentId,idempotencyKey:requestId,...selection};
    if (policies.resolveForAgent(worker.id).restrictedCapabilityIds.some(id =>
      id === CAPABILITY_IDS.workspaceRead || id === CAPABILITY_IDS.workspaceStartWork)) return false;
    const corrections = taskFeedback(task);
    const assignmentText = (original?.text || task.outcome) + (corrections.length
      ? '\n\nOperator corrections saved before dispatch:\n' + corrections.map(item=>'- '+item.text).join('\n') : '');
    const previousPolicy = policies.get('agent',worker.id);
    const limits = [...new Set([...(previousPolicy?.restrictedCapabilityIds ?? []), ...restricted])];
    if (limits.length !== (previousPolicy?.restrictedCapabilityIds.length ?? 0)) {
      policies.put({scopeKind:'agent', scopeId:worker.id, expectedRevision:previousPolicy?.revision ?? 0,
        restrictedCapabilityIds:limits, actor:'system', reason:'Preserve the Assistant assignment restrictions'});
    }
    coordination.coordinate({projectId:current.projectId, conversationId:current.conversationId,
      requesterAgentId:root.id, actorScope:'user:local-operator', idempotencyKey:requestId,
      requests:[{requestId, recipientAgentId:worker.id, lifetime:{kind:'indefinite'}, assistantTaskQueue:true,
        ...(original ? {communicationEventId: original.eventId} : {}), payload:{
        text: 'Complete this separate user assignment, then return the result and evidence on this exact Request. Follow the active permissions. Earlier requests and approvals are historical and do not authorize anything in this assignment.' +
          '\n\nTask '+task.id+', revision '+task.revision+'\nAcceptance criteria: '+JSON.stringify(task.acceptanceCriteria)+
          (task.constraints?.length ? '\nConstraints: '+JSON.stringify(task.constraints) : '')+'\n\n'+assignmentText,
        assistantTaskId:task.id, assistantTaskRevision:task.revision,
        ...(scope ? {specialistScope:scope} : {}),
        ...(original ? {assistantTaskSource: original.eventId,assistantTaskInstruction:tasks.nativeAssignmentInstructionIdentity(task)} : {}),
      }}],
    });
    tasks.watch(current, task.id, {target:{kind:'request',id:requestId}, event:'terminal', commitment:'follow_through'});
    return true;
  });

  function dispatch(): boolean {
    let admitted = commitAssignment.immediate();
    if (typeof admitted === 'object') {
      const {taskId,projectId,...input} = admitted;
      // Agent creation has its own filesystem commit. Its exact durable receipt
      // wins a dispatch retry before the Request + watch transaction commits.
      store.createAgent(projectId,{...input,title:'Assignment ' + taskId.slice(0,8)});
      admitted = commitAssignment.immediate(taskId);
    }
    if (admitted !== true) return false;
    context.notify();
    return true;
  }

  function workLink(agentId: string, focus: string): string | undefined {
    const agent = store.getAgent(agentId);
    const chat = agent && store.getConversation(agent.conversationId);
    if (!agent || !chat) return;
    return assistantWorkLink(chat, agentId, focus);
  }

  function watchLink(target: AssistantTaskWatchTarget, agentId: string) {
    if (target.kind === 'execution') {
      return {href: '/branches?' + new URLSearchParams({branch: target.branchId, execution: target.id, tab: 'executions'}),
        label: 'Workflow execution'};
    }
    if (target.kind === 'request') {
      const request = coordination.getRequest(target.id);
      const href = request && workLink(request.recipientAgentId, `request:${target.id}`);
      return href ? {href, label: 'Delegated request'} : undefined;
    }
    if (target.kind === 'decision') {
      const href = workLink(agentId, `decision:${target.id}`);
      return href ? {href, label: 'Decision'} : undefined;
    }
  }

  function executionState(target: Extract<AssistantTaskWatchTarget,{kind:'execution'}>): string | undefined {
    const execution = store.sqlite.prepare(`SELECT state FROM branch_executions WHERE id=? AND branch_id=? AND version_id=?`)
      .get(target.id,target.branchId,target.versionId) as {state:string}|undefined;
    return execution?.state;
  }

  function nativeResultKey(task: AssistantTask, evidence: AssistantTaskWatchEvidence): string | undefined {
    const watch = task.watches.find(watch => watch.id === evidence.watchId);
    if (watch?.event !== 'terminal') return;
    const key = tasks.currentNativeEvidence(task,evidence);
    if (!key) return;
    if (watch.target.kind === 'request') return key;
    if (watch.target.kind === 'execution') return executionResultKey(watch.target.id,watch.target.versionId,evidence.state);
  }

  function finalDelivery(task: AssistantTask, key: string) {
    const id = reportedAssistantResult(store,task.agentId,key);
    const saved = id ? coordination.runtimeCommunication(id) : undefined;
    const payload = saved?.payload as {
      communication?: CommunicationEvent;
      assistantWatch?: {taskId: string; resultKey?: string; sourceKey?: string; sourceEventId?: string; instructionRevision?: number};
      terminalResults?: Array<{requestId:string; version:number}>;
      assistantTaskResults?: Array<ReturnType<typeof assistantTaskResultCoverage>>;
      assistantResultText?: string;
    } | undefined;
    const communication = payload?.communication;
    if (!id || saved?.projectId !== task.projectId || communication?.conversationId !== task.conversationId ||
        communication.sender.kind !== 'agent' || communication.sender.agentId !== task.agentId ||
        communication.intent !== 'user_dm' || communication.audience.kind !== 'user_agent' ||
        communication.audience.agentId !== task.agentId) return;
    const covered = payload?.assistantTaskResults?.find(item => item.taskId === task.id && item.resultKey === key && item.sourceEventId === task.communicationEventId);
    const base = {sourceKey:key,communicationEventId:id,savedAt:communication.createdAt};
    if (covered) return {...base,result:covered.result,sources:covered.sources,instructionRevision:covered.instructionRevision};
    const watch = payload?.assistantWatch;
    if (watch && (watch.taskId !== task.id || watch.resultKey !== key || !watch.sourceKey ||
      (watch.sourceEventId && watch.sourceEventId !== task.communicationEventId))) return;
    const sources = watch?.sourceKey ? [watch.sourceKey]
      : payload?.terminalResults?.map(ref => requestResultKey(ref.requestId,ref.version));
    if (!sources?.length) return;

    let result = payload?.assistantResultText;
    if (result === undefined) {
      // Earlier receipts stored the rendered message. Remove only the host's publication wrapper.
      if (watch?.sourceKey) {
        const receiptLink = assistantTaskReceiptPath(task.id,key.slice(`task-result:${task.id}:`.length));
        const suffix = `\n\n[Saved receipt](${receiptLink}) · Published ${communication.createdAt}`;
        const body = watch.instructionRevision && communication.text.endsWith(suffix)
          ? communication.text.slice(0,-suffix.length) : communication.text;
        result = watch.sourceKey.startsWith('request:')
          ? body.replace(/^\*\*[^\n]+\*\*\n\n/u,'').replace(/\n\n\[Delegated request\]\(\/[^\n]+\)$/u,'')
          : body.replace(/\n\n\[Workflow execution\]\(\/branches\?[^\n]+\)$/u,'');
      } else {
        const artifactId = communicationArtifactId(id,'long_text');
        const artifact = !communication.text && communication.document?.artifactId === artifactId
          ? coordination.runtimeArtifact(artifactId) : undefined;
        const content = artifact?.ownerKind === 'communication' && artifact.ownerId === id
          ? context.assets.authoritativeRuntimeArtifact(task.projectId,artifact) : undefined;
        const body = communication.text || content?.body.toString('utf8') || '';
        const separator = body.indexOf('\n\n');
        if (separator >= 0 && body.startsWith('[Verified result 1](')) result = body.slice(separator + 2);
      }
    }
    return {...base,result:result || undefined,sources,instructionRevision:watch?.instructionRevision};
  }

  function* finalDeliveries(task: AssistantTask) {
    const rows = store.sqlite.prepare(`SELECT source_key key FROM assistant_report_sources
      WHERE speaker_agent_id=? AND source_key>=? AND source_key<? ORDER BY reported_at DESC,source_key`);
    const prefix = `task-result:${task.id}:`;
    for (const {key} of rows.iterate(task.agentId,prefix,prefix+'~') as Iterable<{key:string}>) {
      const saved = finalDelivery(task,key);
      if (saved) yield saved;
    }
  }

  function supersededWorkspaceWatch(task: AssistantTask, target: AssistantTaskWatchTarget): boolean {
    if (target.kind !== 'request') return false;
    const binding = task.assignments?.find(item => item.requestId === target.id);
    const revision = task.corrections?.at(-1)?.revision ?? task.instructionRevision ?? 1;
    return binding !== undefined && binding.instructionRevision !== revision;
  }

  function currentCompletionWatches(task: AssistantTask) {
    const correction = task.corrections?.at(-1);
    const builder = task.assignments?.filter(item=>item.role === 'builder').at(-1);
    return task.watches.filter(({target,event,commitment}) =>
      (!builder || (target.kind === 'request' && target.id === builder.requestId)) && event === 'terminal' && commitment === 'follow_through' &&
      (target.kind === 'execution' || (target.kind === 'request' &&
        (!correction || target.id === correction.requestId) && !coordination.getRequest(target.id)?.recoverySuccessorRequestId)));
  }

  function summary(task: AssistantTask): AssistantTaskSummary {
    const {id, revision, state, outcome, acceptanceCriteria, progress, waitingOn, nextAction, result} = task;
    const links = new Map<string, string>();
    for (const link of task.links) {
      if (link.kind === 'branch_version') {
        links.set(`/api/branches/${encode(link.branchId)}/versions/${encode(link.versionId)}`, 'Saved workflow version');
      } else {
        const prefix = artifactInProduct(store, link.projectId, link.id, 'branches') ? '/api/branches/engine' : '/api';
        links.set(`${prefix}/projects/${encode(link.projectId)}/artifacts/${encode(link.id)}/download`, 'Result artifact');
      }
    }
    for (const {target} of task.watches) {
      const link = watchLink(target, task.agentId);
      if (link) links.set(link.href, link.label);
    }
    for (const action of host.evidence(id)) {
      links.set(path + '/' + encode(id) + '/host/' + encode(action.key),
        (action.operation === 'ssh' ? 'SSH' : 'File creation') + ' · ' + action.target + ' · ' + action.state.replaceAll('_', ' '));
    }
    const parallel = task.communicationEventId.startsWith('assistant-assignment:') || Boolean(tasks.composerAssignment(task));
    const bound = task.assignments?.filter(item=>item.role === 'builder').at(-1);
    const visibleBinding = bound && task.watches.some(({target})=>target.kind === 'request' && target.id === bound.requestId)
      ? bound : undefined;
    const assignment = visibleBinding ? coordination.requestDelivery(visibleBinding.requestId)
      : parallel ? coordination.requestDelivery(parallelRequestId(id)) : undefined;
    const delivery = assignment?.deliveryState;
    const worker = assignment && store.getAgent(assignment.recipientAgentId);
    const workerProject = visibleBinding?.destinationProjectId ?? task.projectId;
    const workerChat = visibleBinding?.destinationChatId ?? task.conversationId;
    const workerAgentId = worker && worker.conversationId === workerChat && worker.projectId === workerProject ? worker.id : undefined;
    const workerRequestIds = assignment ? [assignment.requestId, ...task.watches.flatMap(({target}) =>
      target.kind === 'request' && coordination.getRequest(target.id)?.recipientAgentId === workerAgentId ? [target.id] : [])] : [];
    const workerRunIds = workerAgentId ? (store.sqlite.prepare(`SELECT DISTINCT input.execution_id id
      FROM provider_inputs input JOIN scheduler_run_activations attached ON attached.run_id=input.scheduler_run_id
      JOIN activation_sources source ON source.activation_id=attached.activation_id
      WHERE input.agent_id=? AND input.project_id=? AND (
        (source.source_kind='request' AND source.source_id IN (SELECT value FROM json_each(?))) OR
        (source.source_kind='request_update' AND source.source_id IN (
          SELECT id FROM coordination_request_updates WHERE request_id IN (SELECT value FROM json_each(?)))))
      ORDER BY input.created_at DESC LIMIT 30`).all(workerAgentId,workerProject,
        JSON.stringify(workerRequestIds),JSON.stringify(workerRequestIds)) as Array<{id:string}>).map(row => row.id) : undefined;
    const nativeComposer = !visibleBinding && parallel && !task.communicationEventId.startsWith('assistant-assignment:');
    const workerStarted = delivery === 'attached_to_run' &&
      (!nativeComposer || Boolean(tasks.nativeAssignmentHandoff(task,task)?.activeWorkerStarted));
    const dispatch = state === 'open' && parallel &&
      (!delivery || ['queued_for_next_run', 'queued_behind_active_run', 'attached_to_run'].includes(delivery))
      ? workerStarted ? 'working' as const : 'queued' as const
      : undefined;
    const runtime = state === 'open' && !assignment ? tasks.composerAssignment(task) : undefined;
    const reserved = !assignment && parallel && (state === 'open' || state === 'waiting')
      ? store.findAgentCreation(task.projectId,parallelRequestId(id)) : undefined;
    const root = reserved && store.getAgent(task.agentId);
    const workerHold = reserved && root && assistantAssignmentWorkerHold(store,task,
      tasks.composerAssignment(task) ?? {engine:root.activeEngine,model:root.model,effort:root.effort,speed:root.speed},
      reserved,context.hasPendingWorkerDecision);
    const wait = runtime ? context.assignmentWait(runtime.engine, task.agentId) : undefined;
    const waitLabels = {capacity: 'A worker slot', provider: 'The selected provider', access: 'Assistant assignment access'};
    const liveEvidence = task.evidence.filter(evidence =>
      ['pending','waiting_for_decision','completed','blocked','failed'].includes(evidence.state) &&
      tasks.currentNativeEvidence(task,evidence));
    let needsDecision = false;
    for (const {target} of task.watches) {
      if (target.kind === 'execution') {
        const gate = store.sqlite.prepare(`SELECT step.id FROM branch_gates gate
          JOIN branch_step_executions step ON step.id=gate.step_execution_id
          WHERE step.execution_id=? AND gate.state='waiting' ORDER BY gate.id LIMIT 1`).get(target.id) as {id:string}|undefined;
        if (gate) {
          needsDecision = true;
          links.set('/branches?' + new URLSearchParams({
            branch:target.branchId, execution:target.id, tab:'executions', step:gate.id,
          }),'Open workflow decision');
        }
      }
      if (target.kind === 'decision' && liveEvidence.some(evidence =>
        evidence.referenceId === target.id && evidence.state === 'pending')) {
        needsDecision = true;
        const link = watchLink(target,task.agentId);
        if (link) links.set(link.href,'Open decision');
      }
    }
    const correction = task.corrections?.at(-1);
    const requests = task.watches.flatMap(({target}) => target.kind === 'request'
      ? [coordination.requestDelivery(target.id)].filter(Boolean) : []);
    const working = requests.some(request => request?.deliveryState === 'attached_to_run');
    const workflowRunning = task.watches.some(({target}) => target.kind === 'execution' && executionState(target) === 'running');
    const completionWatches = currentCompletionWatches(task);
    const finalKey = tasks.verifiedResultKey(task);
    const finalId = finalKey && reportedAssistantResult(store,task.agentId,finalKey);
    const final = finalId ? coordination.runtimeCommunication(finalId) : undefined;
    const publishedAt = final?.createdAt;
    for (const evidence of task.evidence) {
      if (evidence.state === 'pending' || evidence.state === 'waiting_for_decision') continue;
      const watch = task.watches.find(item => item.id === evidence.watchId);
      if (!watch || watch.target.kind === 'decision' ||
          (!supersededWorkspaceWatch(task,watch.target) && (!publishedAt || evidence.recordedAt < publishedAt))) continue;
      const link = watchLink(watch.target,task.agentId);
      if (link) links.set(link.href,`Historical watch evidence · ${evidence.recordedAt}`);
    }
    const finalWatch = (final?.payload as {assistantWatch?: {watchId?: string}} | undefined)?.assistantWatch;
    const resultReady = !finalId && liveEvidence.some(evidence => evidence.state === 'completed' &&
      completionWatches.some(watch => watch.id === evidence.watchId));
    const pendingReview = task.assignments?.some(item=>item.role === 'reviewer' && item.supersedesRequestId &&
      item.instructionRevision === task.instructionRevision && task.watches.some(({target})=>target.id === item.requestId) &&
      !TERMINAL_REQUEST_STATES.has(coordination.getRequest(item.requestId)?.state ?? 'open'));
    const phase: AssistantTaskSummary['phase'] = state === 'completed' ? 'delivered'
      : state === 'paused' || state === 'cancelled' ? undefined
      : needsDecision ? 'decision'
      : publishedAt ? 'delivered'
      : correction?.reviewState === 'pending' || pendingReview ? 'review'
      : resultReady ? 'result_ready'
      : working || workflowRunning || dispatch === 'working' ? 'running'
      : wait === 'capacity' || (dispatch === 'queued' && !context.availableCapacity()) ? 'capacity'
      : state === 'waiting' || wait || waitingOn || delivery === 'delivered_to_run' ? 'waiting' : 'saved';
    const ownerLabel = store.getAgent(task.agentId)?.title;
    const projectStatus = !publishedAt ? (workerHold || (state === 'waiting' ? waitingOn : state === 'open' ? progress : undefined))
      ?.trim().split(/\r?\n/u, 1)[0]?.slice(0, 96) : undefined;
    return {id, revision, state, phase, dispatch, workerAgentId, workerRunIds, ownerLabel, projectStatus, publishedAt, outcome, acceptanceCriteria, progress,
      corrections:task.corrections, resultRevision:task.resultRevision,
      waitingOn: workerHold || waitingOn || (wait ? waitLabels[wait] : undefined), nextAction, result,
      scheduledWatches: task.watches.flatMap(watch => {
        if (state !== 'open' && state !== 'waiting') return [];
        if (watch.target.kind === 'external') return [{id:watch.id,nextCheckAt:watch.target.nextCheckAt,timezone:watch.target.recurrence?.timezone}];
        return watch.target.kind === 'request' && watch.nextCheckAt
          ? [{id:watch.id,nextCheckAt:watch.nextCheckAt,timezone:undefined}] : [];
      }),
      watchDetails: task.watches.map(watch => {
        const label = watch.needsConnection ? 'Needs connection' : task.state === 'paused' ? 'Paused'
          : watch.target.kind === 'gmail_arrival' ? 'On arrival · Gmail'
          : watch.target.kind === 'external' ? 'Scheduled'
          : watchLink(watch.target, task.agentId)?.label ?? 'Task change';
        const lastNotificationAt = task.evidence.filter(evidence => evidence.watchId === watch.id)
          .flatMap(evidence => coordination.runtimeCommunication(`assistant-watch-update:${evidence.id}`)?.createdAt ?? [])
          .concat(final && finalWatch?.watchId === watch.id ? [final.createdAt] : [])
          .sort().at(-1);
        return {id:watch.id,label,lastCheckedAt:watch.lastCheckedAt,lastNotificationAt};
      }),
      evidenceLinks: [...links].map(([href, label]) => ({href, label}))};
  }

  app.get(path, async (request, reply) => {
    const current = owner();
    if (request.headers['x-ponderosa-assistant'] !== current.agentId) {
      throw failure('The Assistant changed. Reload the conversation.', 409);
    }
    reply.header('cache-control', 'no-store');
    const requestedId = (request.query as {taskId?: unknown}).taskId;
    if (requestedId !== undefined && (typeof requestedId !== 'string' || !requestedId || requestedId.length > 255)) {
      throw failure('An exact task ID is required.', 400);
    }
    const list = tasks.list(current);
    const linked = typeof requestedId === 'string' && !list.some(task => task.id === requestedId)
      ? tasks.get(current, requestedId) : undefined;
    return {
      tasks: (linked ? [linked, ...list] : list).map(summary),
      environment: {host: hostname(), workingDirectory: store.getAgent(current.agentId)?.workingCopy.rootPath},
    } satisfies AssistantTaskListDto;
  });

  app.post(path, {bodyLimit:8192}, async (request, reply) => {
    const current = owner();
    if (request.headers['x-ponderosa-assistant'] !== current.agentId) {
      throw failure('The Assistant changed. Reload the conversation.', 409);
    }
    const denied = policies.resolveForAgent(current.agentId).restrictedCapabilityIds;
    if (assignmentCapabilities.some(id => denied.includes(id))) throw failure('Assistant assignment access is restricted.', 403);
    const body = validatedObject(request.body, 'Assignment');
    exactObjectFields(body, ['text', 'idempotencyKey'], 'Assignment');
    const {text, idempotencyKey} = body;
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 4096 ||
        typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(idempotencyKey)) {
      throw failure('An assignment and a stable submission key are required.', 400);
    }
    const eventId = 'assistant-assignment:' + createHash('sha256').update(JSON.stringify([current.agentId, current.conversationId, idempotencyKey])).digest('hex');
    const communication: CommunicationEvent = {
      eventId, schemaVersion:2, projectId:current.projectId, conversationId:current.conversationId,
      sender:{kind:'user', userId:'local-operator'},
      audience:{kind:'user_agent', userId:'local-operator', agentId:current.agentId},
      intent:'user_dm', text:text.trim(), createdAt:new Date().toISOString(), idempotencyKey:eventId,
    };
    const task = store.sqlite.transaction(() => {
      const existing = coordination.runtimeCommunication(eventId);
      if (!existing) coordination.recordRuntimeCommunication({id:eventId, projectId:current.projectId,
        sender:communication.sender, audience:communication.audience, intent:communication.intent,
        scopeKey:'conversation:' + current.conversationId, payload:{communication, assistantAssignment:current.agentId}});
      const previous = (existing?.payload as {communication?: CommunicationEvent} | undefined)?.communication;
      if (existing && previous?.text !== communication.text) throw failure('Assignment key was already used for different text.', 409);
      return tasks.create(current, {communicationEventId:eventId, outcome:communication.text,
        acceptanceCriteria:['Complete the assignment and report the result.']});
    }).immediate();
    context.notify();
    // The canonical outbox can still repair the transcript after a lost response.
    void context.reconcile({projectId:current.projectId, communicationEventId:eventId}).catch(() => undefined);
    const otherWorkActive = context.activeRuns.has(current.agentId) ||
      store.sqlite.prepare(`SELECT 1 FROM assistant_tasks t
        JOIN assistant_task_watches w ON w.task_id=t.id AND w.target_kind='execution'
        JOIN branch_executions e ON e.id=w.target_id
        WHERE t.agent_id=? AND t.conversation_id=? AND t.id<>?
          AND t.state IN ('open','waiting') AND e.state IN ('accepted','running','waiting') LIMIT 1`)
        .get(current.agentId,current.conversationId,task.id) !== undefined;
    return reply.code(202).send({task:summary(task),otherWorkActive});
  });

  app.get<{Params: {id:string; receipt:string}}>(path + '/:id/receipts/:receipt', async (request,reply) => {
    const current = owner();
    const {id,receipt} = request.params;
    const task = tasks.get(current,id);
    if (!task || !/^[a-f0-9]{1,64}$/u.test(receipt) ||
        policies.resolveForAgent(current.agentId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead)) {
      throw failure('Saved Task receipt unavailable.',404);
    }
    const saved = finalDelivery(task,`task-result:${id}:${receipt}`);
    if (!saved?.result || !saved.sources.length || !saved.sources.every(source => task.watches.some(({target}) => {
      if (target.kind === 'request') {
        if (source.slice(0,source.lastIndexOf(':')) !== `request:${target.id}`) return false;
        const request = coordination.getRequest(target.id);
        return Boolean(request?.conversationId &&
          !policies.resolveForChat(request.conversationId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead) &&
          !policies.resolveForAgent(request.recipientAgentId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead));
      }
      return target.kind === 'execution' && source === executionResultKey(target.id,target.versionId,'completed');
    }))) {
      throw failure('Saved Task receipt unavailable.',404);
    }
    return reply.header('cache-control','no-store').type('text/plain; charset=utf-8')
      .send(`Saved Task receipt ${receipt}\nPublished ${saved.savedAt}\n\n${saved.result}`);
  });

  app.get<{Params: {id: string; key: string}}>(path + '/:id/host/:key', async (request, reply) => {
    const task = tasks.get(owner(), request.params.id);
    const evidence = task && host.operatorEvidence(task.id, request.params.key);
    if (!evidence) throw failure('Assistant host evidence unavailable.', 404);
    return reply.header('cache-control', 'no-store').send(evidence);
  });

  app.patch<{Params: {id: string}}>(path + '/:id', {bodyLimit: 4096}, async (request, reply) => {
    const current = owner();
    if (request.headers['x-ponderosa-assistant'] !== current.agentId) {
      throw failure('The Assistant changed. Reload the conversation.', 409);
    }
    const body = request.body as {action?: unknown; revision?: unknown} | undefined;
    const updated = changeAssistantTaskState(tasks,current,request.params.id,body?.revision,body?.action);
    if (updated.state === 'open') context.notify();
    reply.header('cache-control', 'no-store');
    return {task: summary(updated)};
  });

  app.post<{Params:{id:string}}>(path + '/:id/feedback', {bodyLimit:8192}, async (request, reply) => {
    const current = owner();
    if (request.headers['x-ponderosa-assistant'] !== current.agentId) {
      throw failure('The Assistant changed. Reload the conversation.',409);
    }
    const body = validatedObject(request.body,'Task feedback');
    exactObjectFields(body,['text','sourceEventId','idempotencyKey','revision'],'Task feedback');
    const {text,sourceEventId,idempotencyKey,revision} = body;
    if (revision !== undefined && (!Number.isSafeInteger(revision) || Number(revision) < 0)) {
      throw failure('An exact task revision is required.',400);
    }
    const taskId = request.params.id;
    if (sourceEventId !== undefined) {
      if (typeof sourceEventId !== 'string' || !sourceEventId || sourceEventId.length > 200 ||
          revision === undefined || text !== undefined || idempotencyKey !== undefined) {
        throw failure('An exact saved message and task revision are required.',400);
      }
      const source = store.getCommunicationEvent(current.projectId,sourceEventId);
      if (!source || source.sender.kind !== 'user' || source.intent !== 'user_dm' ||
          source.audience.kind !== 'user_agent' || source.audience.agentId !== current.agentId ||
          source.conversationId !== current.conversationId || source.document || source.attachments?.length || !source.text.trim()) {
        throw failure('Exact task feedback is unavailable.',404);
      }
      const updated = store.sqlite.transaction(() => {
        const task = tasks.get(current,taskId);
        if (!task) throw failure('Assistant task unavailable.',404);
        const prior = task.corrections?.find(correction => correction.sourceId === sourceEventId);
        if ((prior?.previousRevision ?? task.revision) !== revision) {
          throw failure('The task changed. Load the current revision.',409);
        }
        if (!prior && (task.state === 'paused' || task.state === 'cancelled')) {
          throw failure('Resume this task before applying a correction.',409);
        }
        return tasks.correct(current,taskId,Number(revision),source);
      }).immediate();
      context.notify();
      return reply.code(202).send({task:summary(updated)});
    }
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text)>4096 ||
        typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(idempotencyKey)) {
      throw failure('Feedback and a stable submission key are required.',400);
    }
    const eventId = 'assistant-assignment:feedback:' + createHash('sha256')
      .update(JSON.stringify([current.agentId,current.conversationId,taskId,idempotencyKey])).digest('hex');
    const communication: CommunicationEvent = {
      eventId,schemaVersion:2,projectId:current.projectId,conversationId:current.conversationId,
      sender:{kind:'user',userId:'local-operator'},audience:{kind:'user_agent',userId:'local-operator',agentId:current.agentId},
      intent:'user_dm',text:text.trim(),createdAt:new Date().toISOString(),idempotencyKey:eventId,
    };
    const updated = store.sqlite.transaction(() => {
      const task = tasks.get(current,taskId);
      if (!task) throw failure('Assistant task unavailable.',404);
      const existing = coordination.runtimeCommunication(eventId)?.payload as {communication?:CommunicationEvent} | undefined;
      if (existing) {
        if (existing.communication?.text !== communication.text) throw failure('Feedback key was already used for different text.',409);
        return task;
      }
      if (revision !== undefined && revision !== task.revision) throw failure('The task changed. Load the current revision.',409);
      if (task.state === 'cancelled' || task.state === 'paused') throw failure('Resume this task before applying a correction.',409);
      coordination.recordRuntimeCommunication({id:eventId,projectId:current.projectId,sender:communication.sender,
        audience:communication.audience,intent:communication.intent,scopeKey:'conversation:'+current.conversationId,
        payload:{communication,assistantAssignment:current.agentId}});
      return tasks.correct(current,taskId,task.revision,communication);
    }).immediate();
    context.notify();
    void context.reconcile({projectId:current.projectId,communicationEventId:eventId}).catch(()=>undefined);
    return reply.code(202).send({task:summary(updated)});
  });

  app.post('/api/agent-assistant-task', {bodyLimit: 64 * 1024}, async (request, reply) => {
    try {
      const token = request.headers.authorization?.replace(/^Bearer\s+/i, '');
      const capability = token ? context.capabilities.get(token) : undefined;
      const run = capability && context.activeRuns.get(capability.agentId);
      if (!capability || !run || capability.inputVerificationPending ||
          !context.ownsRun(capability, run) || run.messageCapability !== token) {
        throw failure('Invalid or expired Assistant Run capability.', 401);
      }
      const current = owner();
      if (current.agentId !== capability.agentId || current.conversationId !== capability.conversationId ||
          !capability.availableToolNames.includes(PONDEROSA_ASSISTANT_TASK_TOOL.name) ||
          policies.resolveForAgent(capability.agentId, capability.runId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead)) {
        throw failure('Assistant tasks are unavailable for this Run.', 403);
      }
      const body = validatedObject(request.body, 'Assistant task action');
      const {operation, taskId, steeringInjectionId} = body;
      const fields = {list: [], get: ['taskId'], create: ['assignment'], delegate: ['assignment'], update: ['taskId', 'revision', 'patch'], watch: ['taskId', 'watch'], checkpoint: ['taskId', 'evidenceId'], notify: ['taskId', 'evidenceId', 'text'], checked: ['taskId', 'evidenceId'], host: ['taskId', 'host'], retireWorker: ['workerAgentId','taskId'],
        bindAssignment: ['taskId','revision','workspaceActionId','assignmentRole','temporary'],
        reviewAssignment: ['taskId','revision','reviewerAgentId'], confirmReview: ['taskId','revision','sourceEventId'],
        correct: ['taskId', 'revision', 'sourceEventId'], reviewCorrection: ['taskId', 'revision', 'reviewerAgentId'], reworkCorrection: ['taskId', 'revision', 'reviewRequestId']};
      if (typeof operation !== 'string' || !Object.hasOwn(fields, operation)) throw failure('Unknown task action.', 400);
      exactObjectFields(body, ['operation', 'steeringInjectionId', ...fields[operation as keyof typeof fields]], 'Assistant task action');
      if (steeringInjectionId !== undefined && typeof steeringInjectionId !== 'string') throw failure('Invalid steering reference.', 400);
      const runAuthorization = {runId: capability.v3SchedulerRunId, agentId: capability.agentId,
        fencingToken: capability.v3FencingToken};
      coordination.requireCurrentPromptInjection(runAuthorization, steeringInjectionId ?? null);
      if (operation === 'retireWorker') {
        const workerId = body.workerAgentId;
        if (typeof workerId !== 'string' ||
            policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(CAPABILITY_IDS.managedAgentCreate)) {
          throw failure('Worker retirement is unavailable for this Run.',403);
        }
        return store.sqlite.transaction(() => {
          coordination.requireCurrentPromptInjection(runAuthorization,steeringInjectionId ?? null);
          const workspaceTask = typeof taskId === 'string' ? taskId : undefined;
          const worker = workspaceTask ? store.getAgent(workerId) : store.listAgentSubtree(current.agentId).slice(1).find(agent=>agent.id===workerId);
          if (!worker || (workspaceTask
              ? policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceManage) ||
                !tasks.workspaceWorkerRetirement(current,workspaceTask,worker.id)
              : worker.conversationId!==current.conversationId || worker.projectId!==current.projectId)) {
            throw failure('An exact Assistant-owned worker is required.',404);
          }
          const prior = store.sqlite.prepare('SELECT retired_at retiredAt FROM assistant_worker_retirements WHERE agent_id=? AND owner_agent_id=?')
            .get(workerId,current.agentId) as {retiredAt:string} | undefined;
          if (prior) return {workerAgentId:workerId,...prior,replayed:true};
          const reserved = store.sqlite.prepare(`SELECT 1 FROM agents worker
            JOIN assistant_tasks task ON worker.creation_idempotency_key='assistant-assignment:' || task.id
              AND task.agent_id=? AND task.project_id=worker.project_id AND task.conversation_id=worker.conversation_id
            WHERE worker.id=? AND task.state IN ('open','waiting')
              AND NOT EXISTS (SELECT 1 FROM coordination_requests WHERE id=worker.creation_idempotency_key)`)
            .get(current.agentId,workerId);
          if (reserved || !assistantWorkerAvailable(store.sqlite,worker) || context.hasPendingWorkerDecision(workerId)) {
            throw failure('Finish or stop the worker’s outstanding work and reassign its children before retiring it.',409);
          }
          const retiredAt = new Date().toISOString();
          store.sqlite.prepare('INSERT INTO assistant_worker_retirements VALUES (?,?,?,?)').run(workerId,worker.projectId,current.agentId,retiredAt);
          return {workerAgentId:workerId,retiredAt,replayed:false};
        }).immediate();
      }
      if (operation === 'list') return {tasks: tasks.list(current)};
      if (operation === 'create' || operation === 'delegate') {
        const assignment = validatedObject(body.assignment, 'Assignment');
        exactObjectFields(assignment, ['communicationEventId', 'outcome', 'acceptanceCriteria', 'constraints', 'nextAction'], 'Assignment');
        const result = store.sqlite.transaction(() => {
          coordination.requireCurrentPromptInjection(runAuthorization, steeringInjectionId ?? null);
          const id = assignment.communicationEventId;
          const source = typeof id === 'string' && id.length <= 200
            ? coordination.runtimeCommunicationForEvent(id, capability.agentId) : undefined;
          if (typeof id !== 'string' || !source || !humanSourceAttached.get(capability.v3SchedulerRunId, source.id)) {
            throw failure('The exact human request must belong to this Run.', 403);
          }
          const communication = store.getCommunicationEvent(current.projectId, id);
          if (communication && isCorrectionAnswer(current,communication)) {
            throw failure('A task choice answers the pending correction and cannot start a new assignment.',409);
          }
          const input = assignment as unknown as AssistantTaskCreate;
          if (operation === 'create') return {task:tasks.create(current,input)};

          const runtime = capability.assistantForegroundRuntime;
          const prompt = coordination.latestAcknowledgedPromptInjection(runAuthorization.runId);
          const bound = prompt && foregroundAssignmentSource.get(prompt.id,current.agentId,current.projectId,
            'conversation:'+current.conversationId,id) as {id:string;selection:string;taskId:string|null}|undefined;
          if (!bound || !runtime || communication?.sender.kind !== 'user' || communication.intent !== 'user_dm' ||
              communication.conversationId !== current.conversationId || communication.audience.kind !== 'user_agent' ||
              communication.audience.agentId !== current.agentId ||
              assignmentCapabilities.some(capabilityId =>
                policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(capabilityId)) ||
              context.hasBlockingDecision(current) || assistantForegroundControl(communication.text,tasks.intakeCandidates(current))) {
            throw failure('Only an eligible new assignment in the current foreground input can be delegated.',403);
          }
          const selection = JSON.parse(bound.selection) as typeof runtime;
          if (selection.engine !== runtime.engine || selection.model !== runtime.model ||
              selection.effort !== runtime.effort || selection.speed !== runtime.speed) {
            throw failure('The admitted runtime selection has changed. Keep this request in the foreground.',409);
          }
          const wait = context.assignmentWait(runtime.engine,current.agentId);
          if (wait === 'access') throw failure('Assistant assignment access is restricted.',403);
          const prior = tasks.taskForSource(current,id);
          if (prior && bound.taskId !== prior) throw failure('This source already owns a Task.',409);
          // A saved handoff is replayable after its acknowledgement. A new
          // handoff needs the exact source's untouched initial reply obligation.
          if (!prior && !pendingForegroundReply.get(runAuthorization.runId,bound.id,current.agentId,current.projectId,
            'conversation:'+current.conversationId)) {
            throw failure('This input has already been answered or handed off.',409);
          }
          const task = tasks.create(current,input);
          if (!prior && !saveForegroundAssignment.run(task.id,new Date().toISOString(),bound.id).changes) {
            throw failure('The foreground source has already been settled.',409);
          }
          const handoff = tasks.nativeAssignmentHandoff(current,task);
          return {task, ...(handoff ? {workerDelivery:handoff.deliveryState,requestState:handoff.requestState,
            requestId:handoff.requestId, handoffCurrent:handoff.currentInstruction && !handoff.recoveryRequired,
            ...(handoff.workerStartedAt ? {workerStartedAt:handoff.workerStartedAt} : {})}
            : {workerDelivery:'awaiting_dispatch', ...(wait ? {wait} : {})})};
        }).immediate();
        if (operation === 'delegate') context.notify();
        return result;
      }
      if (typeof taskId !== 'string' || taskId.length > 200) throw failure('An exact task ID is required.', 400);
      const task = tasks.get(current, taskId);
      if (!task) throw failure('Assistant task unavailable.', 404);
      if (operation === 'bindAssignment') {
        const {workspaceActionId,assignmentRole,revision,temporary} = body;
        if (typeof workspaceActionId !== 'string' || workspaceActionId.length > 200 || typeof revision !== 'number' ||
            (assignmentRole !== 'builder' && assignmentRole !== 'reviewer' && assignmentRole !== 'support') ||
            (temporary !== undefined && typeof temporary !== 'boolean')) {
          throw failure('An exact workspace work receipt, revision and role are required.',400);
        }
        if (policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceStartWork)) {
          throw failure('Workspace work binding is unavailable for this Run.',403);
        }
        const bound = tasks.bindAssignment(current,taskId,revision,workspaceActionId,assignmentRole,temporary);
        context.notify();
        return {task:bound};
      }
      if (operation === 'correct') {
        const {sourceEventId,revision} = body;
        if (typeof sourceEventId !== 'string' || !sourceEventId || sourceEventId.length > 200 ||
            typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
          throw failure('An exact saved human message and task revision are required.',400);
        }
        if (assignmentCapabilities.some(id =>
          policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(id))) {
          throw failure('Assistant correction authority is unavailable for this Run.',403);
        }
        const receipt = store.sqlite.transaction(() => {
          coordination.requireCurrentPromptInjection(runAuthorization, steeringInjectionId ?? null);
          const prompt = coordination.latestAcknowledgedPromptInjection(runAuthorization.runId);
          if (!prompt || context.hasBlockingDecision(current,runAuthorization.runId)) {
            throw failure('The exact human correction must belong to the current foreground input.',403);
          }
          const prior = task.corrections?.find(correction => correction.sourceId === sourceEventId);
          const direct = foregroundCorrectionSource.get(prompt.id,current.agentId,current.projectId,
            'conversation:'+current.conversationId,sourceEventId);
          const source = store.getCommunicationEvent(current.projectId,sourceEventId);
          const resolution = !direct && source ? resolveCorrection(current,prompt.id,runAuthorization.runId,source,taskId,revision,prior?.resolution) : undefined;
          if (!direct && !resolution) {
            throw failure('Use the current foreground input or its exact target-only clarification.',403);
          }
          const candidates = tasks.intakeCandidates(current);
          const offered = direct ? correctionExchangeForAnswer(store.sqlite,current,sourceEventId)?.choices : undefined;
          if (!source || !source.text.trim() || assistantForegroundControl(source.text,candidates) || /[?？]$/u.test(source.text.trim()) ||
              tasks.taskForSource(current,sourceEventId) || (!prior && (targetsForAnswer(current,source.text).length ||
                correctionSelectionForAnswer(offered,source.text)))) {
            throw failure('Use the exact operator task or Decision control for this source, or clarify the correction.',409);
          }
          if ((prior?.previousRevision ?? task.revision) !== revision) {
            throw failure('The task changed. Load its exact revision and reconsider the correction.',409);
          }
          if (!prior && !resolution && conflictsWithNamedCorrectionTarget(source.text,candidates,taskId)) {
            throw failure('The named task does not match this target. Clarify which task should change.',409);
          }
          if (!prior && task.state !== 'open' && task.state !== 'waiting') {
            throw failure('Only an active task can receive a foreground correction.',409);
          }
          const updated = tasks.correct(current,taskId,revision,source,undefined,resolution);
          return {task:updated,correction:updated.corrections!.find(item => item.sourceId === sourceEventId),replayed:Boolean(prior)};
        }).immediate();
        context.notify();
        return receipt;
      }
      if (operation === 'confirmReview') {
        const {sourceEventId,revision} = body;
        const prompt = coordination.latestAcknowledgedPromptInjection(runAuthorization.runId);
        const source = typeof sourceEventId === 'string' ? store.getCommunicationEvent(current.projectId,sourceEventId) : undefined;
        const text = source?.text.trim() ?? '';
        const builder = task.assignments?.filter(item=>item.role === 'builder').at(-1);
        const title = builder && store.getConversation(builder.destinationChatId)?.title;
        const phrase = (value: string) => ' '+value.toLowerCase().split(/[^\p{L}\p{N}-]+/u).filter(Boolean).join(' ')+' ';
        const otherLabels = new Set((activeTaskTitles.all(current.agentId,current.projectId,current.conversationId) as
          Array<{id:string;outcome:string}>).flatMap(other=>{
          if (other.id === taskId) return [];
          const sibling = tasks.get(current,other.id);
          const siblingBuilder = sibling?.assignments?.filter(item=>item.role === 'builder').at(-1);
          const siblingTitle = siblingBuilder && store.getConversation(siblingBuilder.destinationChatId)?.title;
          return [other.outcome.split('\n',1)[0],siblingTitle].flatMap(label=>label?.trim() ? [phrase(label)] : []);
        }));
        const labels = [task.outcome.split('\n',1)[0],title].flatMap(label=>label?.trim() ? [phrase(label)] : [])
          .filter(label=>!otherLabels.has(label));
        const runtimeSource = source && coordination.runtimeCommunicationForEvent(source.eventId,current.agentId);
        if (!source || typeof revision !== 'number' || !prompt || !runtimeSource ||
            source.sender.kind !== 'user' || source.intent !== 'user_dm' ||
            source.audience.kind !== 'user_agent' || source.audience.agentId !== current.agentId ||
            source.conversationId !== current.conversationId || source.document || source.attachments?.length ||
            !foregroundReviewSource.get(prompt.id,current.agentId,current.projectId,
              'conversation:'+current.conversationId,runtimeSource.id) ||
            !/^(?:I confirm|confirmed|I approve|yes,? confirm)\b[^?]*\breview\b/iu.test(text) ||
            ![phrase(task.id),...labels].some(label=>phrase(text).includes(label))) {
          throw failure('Use the exact current operator message explicitly confirming this task’s review.',409);
        }
        return {task:tasks.confirmReview(current,taskId,revision,source.eventId)};
      }
      if (operation === 'reviewAssignment') {
        if (typeof body.reviewerAgentId !== 'string' || body.revision !== task.revision ||
            policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceStartWork)) {
          throw failure('Exact task revision and reviewer authority required.',409);
        }
        const reviewed = tasks.reviewAssignment(current,taskId,task.revision,body.reviewerAgentId,runAuthorization,steeringInjectionId ?? null);
        context.notify();
        return {task:reviewed};
      }
      if (operation === 'reviewCorrection') {
        if (typeof body.reviewerAgentId !== 'string' || body.revision !== task.revision ||
            assignmentCapabilities.some(id => policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(id))) {
          throw failure('Exact correction revision and reviewer authority required.',409);
        }
        const receipt = tasks.reviewCorrection(current,taskId,task.revision,body.reviewerAgentId,runAuthorization,undefined,steeringInjectionId ?? null);
        context.notify();
        return {receipt};
      }
      if (operation === 'reworkCorrection') {
        if (typeof body.reviewRequestId !== 'string' || body.revision !== task.revision ||
            assignmentCapabilities.some(id => policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(id))) {
          throw failure('Exact correction revision and reviewer result are required.',409);
        }
        const receipt = tasks.reworkCorrection(current,taskId,task.revision,body.reviewRequestId,runAuthorization,undefined,steeringInjectionId ?? null);
        context.notify();
        return {receipt};
      }
      if (operation === 'get') {
        const requestResults = task.watches.flatMap(({target}) => {
          if (target.kind !== 'request') return [];
          const row = coordination.getRequest(target.id);
          if (!row) return [];
          const result = store.sqlite.prepare(`SELECT json_extract(payload_json,'$.text') text, resulting_version version
            FROM coordination_request_updates WHERE request_id=? AND actor_kind='agent' AND actor_id=?
              AND kind IN ('completed','blocked','failed') ORDER BY resulting_version DESC LIMIT 1`)
            .get(row.id, row.recipientAgentId) as {text?: string; version: number} | undefined;
          const binding = row.payload as {assistantTaskId?: string; assistantTaskRevision?: number} | null;
          const workspace = task.assignments?.find(item=>item.requestId === row.id);
          const href = workLink(row.recipientAgentId,`request:${row.id}`);
          return [{requestId:row.id, state:row.state, ...(href ? {href} : {}),
            ...(workspace ? {taskRevision:workspace.instructionRevision,role:workspace.role}
              : binding?.assistantTaskId === task.id ? {taskRevision:binding.assistantTaskRevision} : {}),
            ...(result?.text && result.version === row.version ? {text:result.text, version:result.version} : {})}];
        });
        const verified = verifiedAssistantTaskResult(store,tasks,task);
        const delivery = verified?.already ? finalDelivery(task,verified.key) : undefined;
        const deliveries = delivery ? [{sourceKey:delivery.sourceKey,communicationEventId:delivery.communicationEventId,result:delivery.result}] : [];
        return {task, requestResults, deliveries,
          ...(verified && !verified.already ? {taskResultRef:verified.reference} : {}),
          href:`/assistant#assistant-task=${encode(task.id)}`, feedback:taskFeedback(task)};
      }
      if (operation === 'host') {
        const action = validatedObject(body.host, 'Host action');
        const restrictions = () => policies.resolveForAgent(capability.agentId, capability.runId).restrictedCapabilityIds;
        const denied = restrictions();
        const canWrite = !denied.includes(CAPABILITY_IDS.filesystemWrite);
        const canSsh = canWrite && !denied.includes(CAPABILITY_IDS.scripts);
        const activeTask = () => {
          const latest = tasks.get(current, taskId);
          return latest?.state === 'open' || latest?.state === 'waiting';
        };
        const needsActive = action.action !== 'receipt' && action.action !== 'grants';
        return await host.run({taskId, agentId: current.agentId, runId: capability.runId,
          signal: run.controller.signal, canWrite, canSsh, stillAuthorized: () => {
            if (!context.ownsRun(capability, context.activeRuns.get(current.agentId)) ||
                run.controller.signal.aborted || owner().agentId !== current.agentId || (needsActive && !activeTask())) return false;
            const live = restrictions();
            if (live.includes(CAPABILITY_IDS.workspaceRead) ||
                (['ssh', 'create'].includes(String(action.action)) && live.includes(CAPABILITY_IDS.filesystemWrite)) ||
                (action.action === 'ssh' && live.includes(CAPABILITY_IDS.scripts))) return false;
            try {
              coordination.requireCurrentPromptInjection(runAuthorization, steeringInjectionId ?? null);
              return true;
            } catch { return false; }
          }}, action);
      }
      if (operation === 'checkpoint') {
        if (typeof body.evidenceId !== 'string') throw failure('Exact native checkpoint evidence is required.',400);
        const receipt = tasks.inspectNativeCheckpoint(current,taskId,body.evidenceId,runAuthorization,steeringInjectionId ?? null,
          capability.availableToolNames.includes('ponderosa_coordinate'));
        if (receipt.disposition === 'replacement_queued') context.notify();
        return receipt;
      }
      if (operation === 'checked') {
        if (typeof body.evidenceId !== 'string') throw failure('An exact scheduled check is required.',400);
        return tasks.recordSuccessfulCheck(current,taskId,body.evidenceId,capability.v3SchedulerRunId);
      }
      if (operation === 'notify') {
        if (typeof body.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > 4096) {
          throw failure('A bounded watch update is required.', 400);
        }
        const notificationText = body.text.trim();
        const notification = store.sqlite.transaction(() => {
          const task = tasks.get(current,taskId);
          if (!task || task.state === 'paused' || task.state === 'cancelled') throw failure('The task is held.',409);
          const evidence = task.evidence.find(item => item.id === body.evidenceId);
          const watch = evidence && task.watches.find(item => item.id === evidence.watchId);
          if (!evidence || !watch || watch.needsConnection) throw failure('Exact current watch evidence is required.',404);
          const checkpoint = evidence.state === 'native_check_due' && watch.target.kind === 'request'
            ? coordination.getRequest(watch.target.id) : undefined;
          if (evidence.state === 'native_check_due') {
            if (!watch.lastCheckedAt) throw failure('Inspect the exact native checkpoint before reporting it.',409);
            if (!checkpoint || checkpoint.recoverySuccessorRequestId ||
                (TERMINAL_REQUEST_STATES.has(checkpoint.state) && checkpoint.state !== 'expired' && checkpoint.state !== 'outcome_unknown')) {
              throw failure('Use the current accepted Request result instead of its due checkpoint.',409);
            }
          }
          const native = watch.target.kind !== 'external' && watch.target.kind !== 'gmail_arrival';
          if (native && !checkpoint && !tasks.currentNativeEvidence(task,evidence)) {
            throw failure('Use the current native watch evidence.',409);
          }
          const sourceKey = evidence.state === 'completed' ? nativeResultKey(task,evidence) : undefined;
          const verifiedKey = sourceKey ? tasks.verifiedResultKey(task,sourceKey) : undefined;
          const resultKey = notificationText === task.result ? verifiedKey : undefined;
          const delivered = verifiedKey ? finalDelivery(task,verifiedKey) : undefined;
          if (delivered && sourceKey && delivered.sources.includes(sourceKey) && notificationText === delivered.result) {
            commitAssistantTaskResult(store,coordination,task,verifiedKey!,delivered.communicationEventId,
              new Date().toISOString(),runAuthorization,steeringInjectionId ?? null);
            return {communicationEventId:delivered.communicationEventId,replayed:true};
          }
          let finalPublished = false;
          const currentKey = tasks.verifiedResultKey(task);
          for (const prior of finalDeliveries(task)) {
            if (sourceKey && prior.sourceKey !== verifiedKey &&
                prior.result === notificationText && prior.sources.includes(sourceKey)) {
              return {communicationEventId:prior.communicationEventId,replayed:true};
            }
            if (prior.sourceKey === currentKey || prior.instructionRevision === (task.corrections?.at(-1)?.revision ?? task.instructionRevision ?? 1)) {
              finalPublished = true;
            }
          }
          if (delivered && resultKey) {
            commitAssistantTaskResult(store,coordination,task,resultKey,delivered.communicationEventId,
              new Date().toISOString(),runAuthorization,steeringInjectionId ?? null);
            return {communicationEventId:delivered.communicationEventId,replayed:true};
          }
          if (resultKey && reportedAssistantResult(store,current.agentId,resultKey)) {
            throw failure('The recorded final delivery could not be read.',409);
          }
          if (sourceKey && task.result === notificationText && !resultKey) {
            throw failure('Record the verified current task revision before reporting its result.',409);
          }
          const eventId = resultKey ? `assistant-watch-${resultKey}` : `assistant-watch-update:${evidence.id}`;
          const existing = coordination.runtimeCommunication(eventId);
          if (existing) return {communicationEventId:eventId,replayed:true};
          if (supersededWorkspaceWatch(task,watch.target)) {
            throw failure('Updates from an earlier Task instruction remain available as historical watch evidence.',409);
          }
          if (!resultKey && (finalPublished || task.state === 'completed') && !(watch.target.kind === 'decision' && evidence.state === 'pending')) {
            throw failure('Updates after final publication remain available as historical watch evidence.',409);
          }
          const link = watchLink(watch.target, current.agentId);
          const requestMilestone = watch.target.kind === 'request' &&
            (nativeResultKey(task,evidence) || (checkpoint && TERMINAL_REQUEST_STATES.has(checkpoint.state)));
          const title = requestMilestone ? assistantProjectTitle(task.outcome).replace(/[\\`*_[\]{}<>!#|]/gu, "\\$&") : undefined;
          const update = title ? `**${title}**\n\n${notificationText}` : notificationText;
          const savedAt = new Date().toISOString();
          const receiptLink = resultKey && assistantTaskReceiptPath(taskId,resultKey.slice(`task-result:${taskId}:`.length));
          const text = (link ? `${update}

[${link.label}](${link.href})` : update) + (receiptLink ? `\n\n[Saved receipt](${receiptLink}) · Published ${savedAt}` : '');
          const communication: CommunicationEvent = {
            eventId, schemaVersion: 2, projectId: current.projectId, conversationId: current.conversationId,
            sender: {kind: 'agent', agentId: current.agentId, executionId: capability.runId},
            intent: 'user_dm', audience: {kind: 'user_agent', userId: 'local-operator', agentId: current.agentId},
            text, createdAt: savedAt,
          };
          coordination.recordRuntimeCommunication({
            id: eventId, projectId: current.projectId, sender: communication.sender,
            intent: communication.intent, audience: communication.audience,
            payload: {communication, assistantWatch: {taskId, watchId: watch.id, evidenceId: evidence.id,
              ...(resultKey ? {resultKey, sourceKey, sourceEventId:task.communicationEventId,
                verifiedRevision:task.resultVerification!.revision, instructionRevision:task.corrections?.at(-1)?.revision ?? task.instructionRevision ?? 1} : {})},
              ...(resultKey ? {assistantResultText:notificationText} : {})},
            scopeKey: `conversation:${current.conversationId}`, runAuthorization, steeringInjectionId: steeringInjectionId ?? null,
          });
          if (resultKey) commitAssistantTaskResult(store,coordination,task,resultKey,eventId,communication.createdAt,
            runAuthorization,steeringInjectionId ?? null);
          return {communicationEventId:eventId,replayed:false};
        }).immediate();
        try {
          await context.reconcile({projectId: current.projectId, communicationEventId: notification.communicationEventId});
        } catch {
          return reply.code(202).send({...notification,committed:true,recovering:true});
        }
        return notification;
      }
      if (task.state !== 'open' && task.state !== 'waiting') throw failure('The task is no longer active.', 409);
      if (operation === 'watch') {
        const watch = validatedObject(body.watch, 'Watch');
        const target = validatedObject(watch.target, 'Watch target');
        if (target.kind === 'external' && target.recurrence !== undefined) {
          const recurrence = validatedObject(target.recurrence, 'Watch recurrence');
          exactObjectFields(recurrence,['expression','timezone'],'Watch recurrence');
          const timezone = normalizeAssistantTimeZone(recurrence.timezone ?? context.outputApps.status().timeZone);
          if (!timezone) throw failure('A usable time zone is required for this watch.',400);
          target.recurrence = {...recurrence,timezone};
          target.nextCheckAt = new Date().toISOString();
          watch.target = target;
        }
        const receipt = tasks.watch(current, taskId, watch as unknown as AssistantTaskWatchInput);
        context.notify();
        return {watch: receipt};
      }
      const patch = validatedObject(body.patch, 'Task update');
      exactObjectFields(patch, ['outcome', 'acceptanceCriteria', 'constraints', 'progress', 'waitingOn', 'nextAction',
        'result', 'resultEvidence', 'feedbackEventId', 'links', 'state'], 'Task update');
      if (patch.state !== undefined && patch.state !== 'open' && patch.state !== 'waiting' && patch.state !== 'completed') {
        throw failure('Only the operator can pause, resume or cancel a task.', 403);
      }
      if (body.revision !== task.revision) throw failure('The task changed. Load the current revision.', 409);
      if (patch.feedbackEventId !== undefined || patch.outcome !== undefined ||
          patch.acceptanceCriteria !== undefined || patch.constraints !== undefined) {
        throw failure('Use the operator’s exact task correction control for this source.',409);
      }
      if (patch.state === 'completed') {
        const watched = currentCompletionWatches(task);
        const completed = watched.filter(({target}) => target.kind === 'execution' ? executionState(target) === 'completed'
          : target.kind === 'request' && coordination.getRequest(target.id)?.state === 'completed');
        const unsettled = watched.some(({target}) => target.kind === 'execution'
          ? !BRANCH_FINISHED_STATES.some(state => state === executionState(target))
          : target.kind === 'request' && !TERMINAL_REQUEST_STATES.has(coordination.getRequest(target.id)?.state ?? 'open'));
        if (watched.length || task.assignments?.some(item=>item.role === 'builder')) {
          const verified = tasks.verifiedResultKey(task);
          const delivery = verified ? finalDelivery(task,verified) : undefined;
          if (unsettled || !completed.length || !delivery) {
            throw failure('Publish the verified current native result before completing this task.',409);
          }
          if (!delivery.result || task.result !== delivery.result) {
            throw failure('Restore the exact delivered result from get before completing this task.',409);
          }
          return store.sqlite.transaction(() => {
            const updated = tasks.update(current,task.id,task.revision,patch as AssistantTaskPatch);
            if (updated.resultVerification?.revision !== task.resultVerification?.revision ||
                tasks.verifiedResultKey(updated) !== verified) {
              throw failure('Publish the verified current native result before completing this task.',409);
            }
            return {task:updated};
          }).immediate();
        }
      }
      return {task: tasks.update(current, task.id, task.revision, patch as AssistantTaskPatch)};
    } catch (error) {
      return reply.code((error as {statusCode?: number}).statusCode ?? 409).send({error: (error as Error).message});
    }
  });
  return dispatch;
}
