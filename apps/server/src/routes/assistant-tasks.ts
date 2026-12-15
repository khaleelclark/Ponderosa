import { hostname } from 'node:os';
import { CapabilityPolicyStore, type AgentStore, type AssistantTaskStore, type CoordinationV3Store } from '@ponderosa/agents';
import { CAPABILITY_IDS, PONDEROSA_ASSISTANT_TASK_TOOL, type AssistantTask, type AssistantTaskCreate,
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
  reconcile(filter: {projectId: string; communicationEventId: string}): Promise<unknown>;
}

const path = '/api/branches/assistant/tasks';
const failure = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});
const encode = encodeURIComponent;

export function registerAssistantTaskRoutes(app: FastifyInstance, context: Context): void {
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

  function workLink(agentId: string, focus: string): string | undefined {
    const agent = store.getAgent(agentId);
    const chat = agent && store.getConversation(agent.conversationId);
    if (!agent || !chat) return;
    const destination = `/projects/${encode(chat.projectId)}/agents/${encode(agentId)}?` +
      new URLSearchParams({view: 'technical', focus});
    if (!chat.branchId) return destination;
    return '/branches?' + new URLSearchParams({branch: chat.branchId, tab: 'chats', chat: chat.id, workspace: destination,
      ...(chat.executionId ? {execution: chat.executionId} : {})});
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
    return {id, revision, state, outcome, acceptanceCriteria, progress, waitingOn, nextAction, result,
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
      const fields = {list: [], get: ['taskId'], create: ['assignment'], update: ['taskId', 'revision', 'patch'], watch: ['taskId', 'watch'], notify: ['taskId', 'evidenceId', 'text'], host: ['taskId', 'host']};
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
      if (operation === 'get') return {task};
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
      if (operation === 'notify') {
        if (task.state === 'paused' || task.state === 'cancelled') throw failure('The task is held.', 409);
        const evidence = task.evidence.find(item => item.id === body.evidenceId);
        const watch = evidence && task.watches.find(item => item.id === evidence.watchId);
        if (!evidence || !watch) throw failure('Exact current watch evidence is required.', 404);
        if (typeof body.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > 4096) {
          throw failure('A bounded watch update is required.', 400);
        }
        const eventId = `assistant-watch-update:${evidence.id}`;
        const existing = coordination.runtimeCommunication(eventId);
        if (!existing) {
          const link = watchLink(watch.target, current.agentId);
          const text = link ? `${body.text.trim()}

[${link.label}](${link.href})` : body.text.trim();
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
        }
        await context.reconcile({projectId: current.projectId, communicationEventId: eventId});
        return {communicationEventId: eventId, replayed: Boolean(existing)};
      }
      if (task.state !== 'open' && task.state !== 'waiting') throw failure('The task is no longer active.', 409);
      if (operation === 'watch') {
        const watch = validatedObject(body.watch, 'Watch');
        const receipt = tasks.watch(current, taskId, watch as unknown as AssistantTaskWatchInput);
        context.notify();
        return {watch: receipt};
      }
      const patch = validatedObject(body.patch, 'Task update');
      exactObjectFields(patch, ['outcome', 'acceptanceCriteria', 'constraints', 'progress', 'waitingOn', 'nextAction',
        'result', 'feedbackEventId', 'links', 'state'], 'Task update');
      if (patch.state !== undefined && patch.state !== 'open' && patch.state !== 'waiting' && patch.state !== 'completed') {
        throw failure('Only the operator can pause, resume or cancel a task.', 403);
      }
      if (patch.feedbackEventId !== undefined) requireAttachedSource(patch.feedbackEventId);
      if (body.revision !== task.revision) throw failure('The task changed. Load the current revision.', 409);
      return {task: tasks.update(current, task.id, task.revision, patch as AssistantTaskPatch)};
    } catch (error) {
      return reply.code((error as {statusCode?: number}).statusCode ?? 409).send({error: (error as Error).message});
    }
  });
}
