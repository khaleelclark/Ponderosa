import { namedCorrectionTarget } from "../assistant-message-intake.js";
import { assistantProjectTitle, assistantWorkLink, previouslyProjectedRequestResult, recordAssistantResult, reportedAssistantResult, requestResultKey } from "../assistant-result-delivery.js";
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { CapabilityPolicyStore, type AgentStore, type AssistantTaskStore, type CoordinationV3Store } from '@ponderosa/agents';
import { normalizeAssistantTimeZone, CAPABILITY_IDS, PONDEROSA_ASSISTANT_TASK_TOOL, TERMINAL_REQUEST_STATES, type AssistantTask, type AssistantTaskCreate,
  type AssistantTaskListDto, type AssistantTaskOwner, type AssistantTaskPatch, type AssistantTaskState, type AssistantTaskSummary,
  type AssistantTaskWatchInput, type AssistantTaskWatchTarget, type CommunicationEvent } from '@ponderosa/core';
import type { FastifyInstance } from 'fastify';
import type { ActiveRun, AgentMessageCapability } from '../app-contracts.js';
import { createAssistantHostAccess } from '../assistant-host-access.js';
import { exactObjectFields, validatedObject } from '../object-validation.js';
import { artifactInProduct } from '../product-scope.js';
import type { OutputAgentApps } from '../output-agent-apps.js';

interface Context {
  store: AgentStore;
  tasks: AssistantTaskStore;
  coordination: CoordinationV3Store;
  outputApps: Pick<OutputAgentApps, 'status'>;
  capabilities: ReadonlyMap<string, AgentMessageCapability>;
  activeRuns: ReadonlyMap<string, ActiveRun>;
  ownsRun(capability: AgentMessageCapability, run: ActiveRun | undefined): boolean;
  notify(): void;
  availableCapacity(): boolean;
  readyAssignmentEngines(): string[];
  assignmentWait(engineId: string, agentId: string): "capacity" | "provider" | "access" | undefined;
  reconcile(filter: {projectId: string; communicationEventId: string}): Promise<unknown>;
}

const path = '/api/branches/assistant/tasks';
const failure = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});
const encode = encodeURIComponent;

export function registerAssistantTaskRoutes(app: FastifyInstance, context: Context): () => boolean {
  const {store, tasks, coordination} = context;
  const policies = new CapabilityPolicyStore(store.sqlite);
  const host = createAssistantHostAccess(store);
  const humanSourceAttached = store.sqlite.prepare(`
    SELECT 1 FROM scheduler_run_activations a
    JOIN activation_sources s ON s.activation_id=a.activation_id
    WHERE a.run_id=? AND s.source_kind='communication' AND s.source_id=?
    LIMIT 1`);

  function owner(): AssistantTaskOwner {
    const current = context.outputApps.status().app;
    if (!current) throw failure('The Assistant is unavailable.', 404);
    return {projectId: current.projectId, conversationId: current.chatId, agentId: current.agentId};
  }

  const parallelRequestId = (id: string) => 'assistant-assignment:' + id;
  const assignmentCapabilities = [CAPABILITY_IDS.workspaceRead, CAPABILITY_IDS.managedAgentCreate];

  function taskFeedback(task: AssistantTask) {
    return task.feedbackEventIds.flatMap(id => {
      const source = store.getCommunicationEvent(task.projectId,id) ??
        (coordination.runtimeCommunication(id)?.payload as {communication?:CommunicationEvent} | undefined)?.communication;
      return source?.sender.kind === 'user' && source.conversationId === task.conversationId ? [{id,text:source.text}] : [];
    });
  }

  function dispatch(): boolean {
    if (!context.availableCapacity() || !context.outputApps.status().app) return false;
    const current = owner();
    const root = store.getAgent(current.agentId);
    if (!root) return false;
    const restricted = policies.resolveForAgent(root.id).restrictedCapabilityIds;
    if (assignmentCapabilities.some(id => restricted.includes(id))) return false;
    const task = tasks.nextParallelAssignment(current, root.activeEngine, context.readyAssignmentEngines());
    if (!task) return false;
    const runtime = tasks.composerAssignment(task);
    const original = runtime && store.getCommunicationEvent(task.projectId, task.communicationEventId);
    if (runtime && !original) return false;
    const requestId = parallelRequestId(task.id);
    const corrections = taskFeedback(task);
    const assignmentText = (original?.text || task.outcome) + (corrections.length
      ? '\n\nOperator corrections saved before dispatch:\n' + corrections.map(item=>'- '+item.text).join('\n') : '');
    // A crash before the Request commits can leave an idle worker. Reuse the
    // exact creation receipt on the next dispatch, without starting it twice.
    const worker = store.createAgent(current.projectId, {
      title: 'Assignment ' + task.id.slice(0, 8), conversationId: current.conversationId,
      ...(runtime ?? {engine: root.activeEngine, model: root.model, effort: root.effort, speed: root.speed}),
      managerAgentId: root.id, idempotencyKey: requestId,
    });
    if (worker.managerAgentId !== root.id || worker.conversationId !== current.conversationId) {
      throw failure('The assigned worker is no longer owned by this Assistant.', 409);
    }
    store.sqlite.transaction(() => {
      const prior = policies.get('agent', worker.id);
      const limits = [...new Set([...(prior?.restrictedCapabilityIds ?? []), ...restricted])];
      if (limits.length !== (prior?.restrictedCapabilityIds.length ?? 0)) {
        policies.put({scopeKind:'agent', scopeId:worker.id, expectedRevision:prior?.revision ?? 0,
          restrictedCapabilityIds:limits, actor:'system', reason:'Preserve the Assistant assignment restrictions'});
      }
      coordination.coordinate({projectId:current.projectId, conversationId:current.conversationId,
        requesterAgentId:root.id, actorScope:'user:local-operator', idempotencyKey:requestId,
        requests:[{requestId, recipientAgentId:worker.id, lifetime:{kind:'indefinite'},
          ...(original ? {communicationEventId: original.eventId} : {}), payload:{
          text: 'Complete this separate user assignment, then return the result and evidence on this exact Request. Follow the active permissions.\n\n' + assignmentText,
          assistantTaskId:task.id, assistantTaskRevision:task.revision,
          ...(original ? {assistantTaskSource: original.eventId} : {}),
        }}],
      });
      tasks.watch(current, task.id, {target:{kind:'request', id:requestId}, event:'terminal', commitment:'follow_through'});
    }).immediate();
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
    const assignment = parallel ? coordination.requestDelivery(parallelRequestId(id)) : undefined;
    const delivery = assignment?.deliveryState;
    const worker = assignment && store.getAgent(assignment.recipientAgentId);
    const workerAgentId = worker && worker.conversationId === task.conversationId && worker.projectId === task.projectId
      ? worker.id : undefined;
    const dispatch = state === 'open' && parallel &&
      (!delivery || ['queued_for_next_run', 'queued_behind_active_run', 'attached_to_run', 'delivered_to_run'].includes(delivery))
      ? delivery === 'attached_to_run' || delivery === 'delivered_to_run' ? 'working' as const : 'queued' as const
      : undefined;
    const runtime = state === 'open' && !assignment ? tasks.composerAssignment(task) : undefined;
    const wait = runtime ? context.assignmentWait(runtime.engine, task.agentId) : undefined;
    const waitLabels = {capacity: 'A worker slot', provider: 'The selected provider', access: 'Assistant assignment access'};
    const ownerLabel = store.getAgent(task.agentId)?.title;
    const projectStatus = (state === 'waiting' ? waitingOn : state === 'open' ? progress : undefined)
      ?.trim().split(/\r?\n/u, 1)[0]?.slice(0, 96);
    return {id, revision, state, dispatch, workerAgentId, ownerLabel, projectStatus, outcome, acceptanceCriteria, progress,
      corrections:task.corrections, resultRevision:task.resultRevision,
      waitingOn: waitingOn ?? (wait ? waitLabels[wait] : undefined), nextAction, result,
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
    return {
      tasks: tasks.list(current).map(summary),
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
    const task = tasks.get(current, request.params.id);
    if (!task) throw failure('Assistant task unavailable.', 404);
    const body = request.body as {action?: unknown; revision?: unknown} | undefined;
    const action = body?.action;
    if (!Number.isSafeInteger(body?.revision) || (action !== 'pause' && action !== 'resume' && action !== 'cancel')) {
      throw failure('An exact task revision and a valid action are required.', 400);
    }
    if (task.revision !== body?.revision) throw failure('The task changed. Check its current status and retry.', 409);
    if (task.state === 'completed' || task.state === 'cancelled' ||
        (action === 'resume' && task.state !== 'paused') || (action === 'pause' && task.state === 'paused')) {
      throw failure('That action is unavailable for the current task.', 409);
    }
    const state: AssistantTaskState = action === 'cancel' ? 'cancelled' : action === 'pause' ? 'paused' : 'open';
    const updated = tasks.update(current, task.id, task.revision, {state});
    if (state === 'open') context.notify();
    reply.header('cache-control', 'no-store');
    return {task: summary(updated)};
  });

  app.post<{Params:{id:string}}>(path + '/:id/feedback', {bodyLimit:8192}, async (request, reply) => {
    const current = owner();
    if (request.headers['x-ponderosa-assistant'] !== current.agentId) {
      throw failure('The Assistant changed. Reload the conversation.',409);
    }
    const body = validatedObject(request.body,'Task feedback');
    exactObjectFields(body,['text','idempotencyKey','revision'],'Task feedback');
    const {text,idempotencyKey,revision} = body;
    if (revision !== undefined && (!Number.isSafeInteger(revision) || Number(revision) < 0)) {
      throw failure('An exact task revision is required.',400);
    }
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text)>4096 ||
        typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(idempotencyKey)) {
      throw failure('Feedback and a stable submission key are required.',400);
    }
    const taskId = request.params.id;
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
      const fields = {list: [], get: ['taskId'], create: ['assignment'], update: ['taskId', 'revision', 'patch'], watch: ['taskId', 'watch'], checkpoint: ['taskId', 'evidenceId'], notify: ['taskId', 'evidenceId', 'text'], checked: ['taskId', 'evidenceId'], host: ['taskId', 'host'], retireWorker: ['workerAgentId'],
        reviewCorrection: ['taskId', 'revision', 'reviewerAgentId'], reworkCorrection: ['taskId', 'revision', 'reviewRequestId']};
      if (typeof operation !== 'string' || !Object.hasOwn(fields, operation)) throw failure('Unknown task action.', 400);
      exactObjectFields(body, ['operation', 'steeringInjectionId', ...fields[operation as keyof typeof fields]], 'Assistant task action');
      if (steeringInjectionId !== undefined && typeof steeringInjectionId !== 'string') throw failure('Invalid steering reference.', 400);
      const runAuthorization = {runId: capability.v3SchedulerRunId, agentId: capability.agentId,
        fencingToken: capability.v3FencingToken};
      coordination.requireCurrentPromptInjection(runAuthorization, steeringInjectionId ?? null);
      const requireAttachedSource = (id: unknown) => {
        const source = typeof id === 'string' && id.length <= 200
          ? coordination.runtimeCommunicationForEvent(id, capability.agentId) : undefined;
        if (!source || !humanSourceAttached.get(capability.v3SchedulerRunId, source.id)) {
          throw failure('The exact human request must belong to this Run.', 403);
        }
      };
      if (operation === 'retireWorker') {
        const workerId = body.workerAgentId;
        if (typeof workerId !== 'string' ||
            policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(CAPABILITY_IDS.managedAgentCreate)) {
          throw failure('Worker retirement is unavailable for this Run.',403);
        }
        return store.sqlite.transaction(() => {
          coordination.requireCurrentPromptInjection(runAuthorization,steeringInjectionId ?? null);
          const worker = store.listAgentSubtree(current.agentId).slice(1).find(agent=>agent.id===workerId);
          if (!worker || worker.conversationId!==current.conversationId || worker.projectId!==current.projectId) {
            throw failure('An exact Assistant-owned worker is required.',404);
          }
          const prior = store.sqlite.prepare('SELECT retired_at retiredAt FROM assistant_worker_retirements WHERE agent_id=?')
            .get(workerId) as {retiredAt:string} | undefined;
          if (prior) return {workerAgentId:workerId,...prior,replayed:true};
          const busy = store.sqlite.prepare(`SELECT 1 FROM agent_activations WHERE agent_id=? AND state IN ('pending','retry_pending','attached')
            UNION ALL SELECT 1 FROM coordination_requests WHERE (recipient_agent_id=? OR requester_agent_id=?)
              AND state NOT IN (SELECT value FROM json_each(?)) LIMIT 1`)
            .get(workerId,workerId,workerId,JSON.stringify([...TERMINAL_REQUEST_STATES]));
          if (busy || coordination.agentSnapshot(workerId).activeRun ||
              store.listAgentSubtree(workerId).length !== 1) {
            throw failure('Finish or stop the worker’s outstanding work and reassign its children before retiring it.',409);
          }
          const retiredAt = new Date().toISOString();
          store.sqlite.prepare('INSERT INTO assistant_worker_retirements VALUES (?,?,?,?)').run(workerId,current.projectId,current.agentId,retiredAt);
          return {workerAgentId:workerId,retiredAt,replayed:false};
        }).immediate();
      }
      if (operation === 'list') return {tasks: tasks.list(current)};
      if (operation === 'create') {
        const assignment = validatedObject(body.assignment, 'Assignment');
        exactObjectFields(assignment, ['communicationEventId', 'outcome', 'acceptanceCriteria', 'constraints', 'nextAction'], 'Assignment');
        requireAttachedSource(assignment.communicationEventId);
        return {task: tasks.create(current, assignment as unknown as AssistantTaskCreate)};
      }
      if (typeof taskId !== 'string' || taskId.length > 200) throw failure('An exact task ID is required.', 400);
      const task = tasks.get(current, taskId);
      if (!task) throw failure('Assistant task unavailable.', 404);
      if (operation === 'reviewCorrection') {
        if (typeof body.reviewerAgentId !== 'string' || body.revision !== task.revision ||
            assignmentCapabilities.some(id => policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(id))) {
          throw failure('Exact correction revision and reviewer authority required.',409);
        }
        const receipt = tasks.reviewCorrection(current,taskId,task.revision,body.reviewerAgentId,runAuthorization);
        context.notify();
        return {receipt};
      }
      if (operation === 'reworkCorrection') {
        if (typeof body.reviewRequestId !== 'string' || body.revision !== task.revision ||
            assignmentCapabilities.some(id => policies.resolveForAgent(current.agentId,capability.runId).restrictedCapabilityIds.includes(id))) {
          throw failure('Exact correction revision and reviewer result are required.',409);
        }
        const receipt = tasks.reworkCorrection(current,taskId,task.revision,body.reviewRequestId,runAuthorization);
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
          return [{requestId:row.id, state:row.state,
            ...(binding?.assistantTaskId === task.id ? {taskRevision:binding.assistantTaskRevision} : {}), ...(result?.text && result.version === row.version ? {text:result.text, version:result.version} : {})}];
        });
        return {task, requestResults, feedback:taskFeedback(task)};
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
        if (task.state === 'paused' || task.state === 'cancelled') throw failure('The task is held.', 409);
        const evidence = task.evidence.find(item => item.id === body.evidenceId);
        const watch = evidence && task.watches.find(item => item.id === evidence.watchId);
        if (!evidence || !watch || watch.needsConnection) throw failure('Exact current watch evidence is required.', 404);
        if (typeof body.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > 4096) {
          throw failure('A bounded watch update is required.', 400);
        }
        const notificationText = body.text.trim();
        const eventId = `assistant-watch-update:${evidence.id}`;
        const notification = store.sqlite.transaction(() => {
          const existing = coordination.runtimeCommunication(eventId);
          if (existing) return {communicationEventId:eventId,replayed:true};
          const checkpoint = evidence.state === 'native_check_due' && watch.target.kind === 'request'
            ? coordination.getRequest(watch.target.id) : undefined;
          if (evidence.state === 'native_check_due') {
            if (!watch.lastCheckedAt) throw failure('Inspect the exact native checkpoint before reporting it.',409);
            if (!checkpoint || checkpoint.recoverySuccessorRequestId ||
                (TERMINAL_REQUEST_STATES.has(checkpoint.state) && checkpoint.state !== 'expired' && checkpoint.state !== 'outcome_unknown')) {
              throw failure('Use the current accepted Request result instead of its due checkpoint.',409);
            }
          }
          // A terminal Request has the same source version in the watch and the digest.
          const source = watch.target.kind === 'request' && watch.event === 'terminal'
            ? store.sqlite.prepare(`SELECT transition_key key FROM assistant_task_watch_evidence
                WHERE id=? AND watch_id=? AND reference_id=?`)
              .get(evidence.id,watch.id,watch.target.id) as {key:string}|undefined
            : undefined;
          const sourceKey = checkpoint && TERMINAL_REQUEST_STATES.has(checkpoint.state)
            ? requestResultKey(checkpoint.id,checkpoint.version)
            : source?.key.startsWith('request:') ? source.key : undefined;
          const delivered = sourceKey && reportedAssistantResult(store, current.agentId, sourceKey);
          if (delivered) return {communicationEventId:delivered,replayed:true};
          const historical = sourceKey && previouslyProjectedRequestResult(store, current.agentId, sourceKey);
          if (sourceKey && historical) {
            recordAssistantResult(store,current.agentId,sourceKey,historical,new Date().toISOString());
            return {communicationEventId:historical,replayed:true};
          }
          const link = watchLink(watch.target, current.agentId);
          const title = sourceKey ? assistantProjectTitle(task.outcome).replace(/[\\`*_[\]{}<>!#|]/gu, "\\$&") : undefined;
          const update = title ? `**${title}**\n\n${notificationText}` : notificationText;
          const text = link ? `${update}

[${link.label}](${link.href})` : update;
          const communication: CommunicationEvent = {
            eventId, schemaVersion: 2, projectId: current.projectId, conversationId: current.conversationId,
            sender: {kind: 'agent', agentId: current.agentId, executionId: capability.runId},
            intent: 'user_dm', audience: {kind: 'user_agent', userId: 'local-operator', agentId: current.agentId},
            text, createdAt: new Date().toISOString(),
          };
          coordination.recordRuntimeCommunication({
            id: eventId, projectId: current.projectId, sender: communication.sender,
            intent: communication.intent, audience: communication.audience,
            payload: {communication, assistantWatch: {taskId, watchId: watch.id, evidenceId: evidence.id}},
            scopeKey: `conversation:${current.conversationId}`, runAuthorization, steeringInjectionId: steeringInjectionId ?? null,
          });
          if (sourceKey) recordAssistantResult(store,current.agentId,sourceKey,eventId,communication.createdAt);
          return {communicationEventId:eventId,replayed:false};
        }).immediate();
        await context.reconcile({projectId: current.projectId, communicationEventId: notification.communicationEventId});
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
      if (patch.feedbackEventId !== undefined) {
        requireAttachedSource(patch.feedbackEventId);
        if (Object.keys(patch).some(key => key !== 'feedbackEventId')) {
          throw failure('Record exact feedback before updating task progress or results.', 409);
        }
        const feedback = coordination.runtimeCommunicationForEvent(patch.feedbackEventId as string,current.agentId)?.payload as
          {communication?:CommunicationEvent} | undefined;
        if (!feedback?.communication) throw failure('Exact task feedback is unavailable.', 404);
        if (!namedCorrectionTarget(feedback.communication.text,tasks.intakeCandidates(current),task)) {
          throw failure('Ask the operator which Assistant task they want to correct.',409);
        }
        const updated = tasks.correct(current,task.id,task.revision,feedback.communication);
        context.notify();
        return {task:updated};
      }
      return {task: tasks.update(current, task.id, task.revision, patch as AssistantTaskPatch)};
    } catch (error) {
      return reply.code((error as {statusCode?: number}).statusCode ?? 409).send({error: (error as Error).message});
    }
  });
  return dispatch;
}
