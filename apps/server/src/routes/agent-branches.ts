import { createHash } from 'node:crypto';
import { CapabilityPolicyStore, stableJson, validateBranchBindings, validateBranchDefinition,
  type AgentStore, type AssistantTaskStore, type BranchStore, type CoordinationV3Store } from '@ponderosa/agents';
import { BranchValidationError, CAPABILITY_IDS, PONDEROSA_BRANCHES_TOOL, type BranchDto,
  type BranchExecutionDto, type DeployBranchRequest } from '@ponderosa/core';
import type { FastifyInstance } from 'fastify';
import type { ActiveRun, AgentMessageCapability } from '../app-contracts.js';
import { assertBranchEditable, validateLocalBranchDeployment } from '../branch-deployment-validation.js';
import { branchPublishedResult, branchResultFiles } from '../branch-result-publication.js';
import type { BranchTriggerSourceService } from '../branch-trigger-service.js';
import { exactObjectFields, validatedObject } from '../object-validation.js';
import type { OutputAgentApps } from '../output-agent-apps.js';
import { activeChatResourceOwner } from '../branch-resource-owner.js';
import { reviewedAssistantBranch, testAssistantBranch } from '../assistant-branch-draft.js';

interface Context {
  store: AgentStore;
  branches: BranchStore;
  tasks: AssistantTaskStore;
  coordinationV3: CoordinationV3Store;
  outputApps: Pick<OutputAgentApps, 'status'>;
  sources: Pick<BranchTriggerSourceService, 'applyDefinitionChange' | 'reconcileBranch'>;
  capabilities: ReadonlyMap<string, AgentMessageCapability>;
  activeRuns: ReadonlyMap<string, ActiveRun>;
  ownsRun(capability: AgentMessageCapability, run: ActiveRun | undefined): boolean;
  engineAvailable(id: string): boolean;
  notify(): void;
}

const fields = {
  list: ['search', 'cursor'],
  inspect: ['branchId', 'versionId', 'bindingRevisionId'],
  execution: ['branchId', 'executionId', 'cursor'],
  create: ['name', 'idempotencyKey'],
  validate: ['branchId', 'versionId', 'definition', 'bindings', 'configureTrigger'],
  save: ['branchId', 'versionId', 'definition', 'bindings', 'configureTrigger', 'idempotencyKey', 'draftRevision'],
  publish: ['branchId', 'versionId', 'draftRevision', 'idempotencyKey'],
  test: ['branchId', 'versionId', 'bindingRevisionId', 'input', 'idempotencyKey', 'taskId'],
  review_enable: ['branchId', 'versionId', 'bindingRevisionId'],
  start: ['branchId', 'versionId', 'bindingRevisionId', 'input', 'idempotencyKey', 'taskId'],
} as const;
type Operation = keyof typeof fields;
type Receipt = {
  branchId: string;
  versionId: string;
  bindingRevisionId: string;
  executionId?: string;
  state?: BranchExecutionDto['state'];
  watchId?: string;
  draftRevision?: number;
  enabled?: boolean;
};
const failure = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });
const hash = (value: unknown) => createHash('sha256').update(stableJson(value)).digest('hex');
const text = (body: Record<string, unknown>, key: string, max = 200, allowEmpty = false): string => {
  const value = body[key];
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || Buffer.byteLength(value) > max) {
    throw failure('Invalid ' + key, 400);
  }
  return value;
};
const artifactPath = /\/api\/(?:branches\/engine\/)?projects\/([\w-]+)\/artifacts\/([\w.:%-]+)\/download/gu;
const branchLink = (id: string) => '/branches?branch=' + encodeURIComponent(id) + '&tab=workflow';
const executionLink = (id: string, executionId: string) =>
  '/branches?branch=' + encodeURIComponent(id) + '&execution=' + encodeURIComponent(executionId) + '&tab=executions';
const branchReceipt = (branch: BranchDto): Receipt =>
  ({ branchId: branch.id, versionId: branch.versionId, bindingRevisionId: branch.bindingRevisionId, enabled:branch.enabled, draftRevision:branch.assistantDraftRevision });

export function registerAgentBranchesActions(app: FastifyInstance, context: Context): void {
  const { store, branches, coordinationV3 } = context;
  const policies = new CapabilityPolicyStore(store.sqlite);
  const activeBranch = store.sqlite.prepare('SELECT 1 FROM branches WHERE id=? AND deleting=0');
  const availableBranches = store.sqlite.prepare('SELECT id FROM branches WHERE deleting=0');
  const receipts = store.sqlite.prepare('SELECT payload_hash hash, result_json result FROM workspace_agent_actions WHERE id=?');
  const insertReceipt = store.sqlite.prepare('INSERT INTO workspace_agent_actions VALUES(?,?,?,?,?,?,?,?)');

  app.post('/api/agent-branches', { bodyLimit: 1024 * 1024 }, async (request, reply) => {
    try {
      const token = request.headers.authorization?.replace(/^Bearer\s+/i, '');
      const cap = token ? context.capabilities.get(token) : undefined;
      const run = cap && context.activeRuns.get(cap.agentId);
      if (!cap || cap.inputVerificationPending || !context.ownsRun(cap, run) ||
          run?.messageCapability !== token || !activeChatResourceOwner(store, 'agent', cap.agentId)) {
        throw failure('Invalid or expired Branches Run capability', 401);
      }
      const speaker = context.outputApps.status().app;
      if (speaker?.agentId !== cap.agentId || !cap.availableToolNames.includes(PONDEROSA_BRANCHES_TOOL.name)) {
        throw failure('Branches tool unavailable for this Run', 403);
      }
      const body = validatedObject(request.body, 'Branches action');
      const operation = text(body, 'operation') as Operation;
      if (!Object.hasOwn(fields, operation)) throw failure('Unknown Branches operation', 400);
      exactObjectFields(body, ['operation', 'steeringInjectionId', ...fields[operation]], 'Branches action');
      const read = operation === 'list' || operation === 'inspect' || operation === 'execution';
      const required = read ? [CAPABILITY_IDS.workspaceRead] : [CAPABILITY_IDS.workspaceRead, CAPABILITY_IDS.workspaceStartWork];
      const sourcePolicy = policies.resolveForAgent(cap.agentId, cap.runId).restrictedCapabilityIds;
      const productPolicy = policies.resolveForProduct('branches').restrictedCapabilityIds;
      if (required.some(id => sourcePolicy.includes(id) || productPolicy.includes(id))) {
        throw failure('Human workspace settings restrict Branches access', 403);
      }
      const authorization = { runId: cap.v3SchedulerRunId, agentId: cap.agentId, fencingToken: cap.v3FencingToken };
      const injection = body.steeringInjectionId === undefined ? null : text(body, 'steeringInjectionId');
      coordinationV3.requireCurrentPromptInjection(authorization, injection);

      function allowedByBranchPolicy(id: string): boolean {
        const restrictions = policies.resolveForBranch(id).restrictedCapabilityIds;
        return !required.some(capabilityId => restrictions.includes(capabilityId));
      }
      function allowed(id: string): boolean {
        return Boolean(activeBranch.get(id)) && allowedByBranchPolicy(id);
      }
      function requireBranch(id: string): BranchDto {
        if (!allowed(id)) throw failure('Workflow unavailable or restricted', 404);
        return branches.getBranch(id)!;
      }
      function validateDefinitionAccess(input: DeployBranchRequest): void {
        const denied = [...sourcePolicy, ...policies.resolveForBranch(input.branchId!).restrictedCapabilityIds];
        if (input.definition.steps.some(step => step.kind === 'script') &&
            (denied.includes(CAPABILITY_IDS.scripts) || denied.includes(CAPABILITY_IDS.filesystemWrite))) {
          throw failure('Human settings restrict workflow scripts', 403);
        }
        if (input.definition.steps.some(step => step.kind === 'branch_call')) {
          if (denied.includes(CAPABILITY_IDS.branchCalls)) throw failure('Human settings restrict Branch calls', 403);
          for (const target of Object.values(input.bindings.branches ?? {})) {
            if (target === speaker?.branchId || !allowed(target)) throw failure('Called workflow unavailable or restricted', 403);
          }
        }
      }
      if (operation === 'list') {
        const search = body.search === undefined ? '' : text(body, 'search', 240, true);
        const cursor = body.cursor === undefined ? undefined : text(body, 'cursor');
        const ids = (availableBranches.all() as { id: string }[]).map(row => row.id).filter(allowedByBranchPolicy);
        const page = branches.listBranches(undefined, cursor, search, { ids, limit: 51, sort: 'alphabetical' });
        return {
          items: page.slice(0, 50).map(branch => ({ ...branch, href: branchLink(branch.id) })),
          nextCursor: page.length > 50 ? page[49]!.id : undefined,
        };
      }

      const branchId = operation === 'create' ? undefined : text(body, 'branchId');
      const branch = branchId === undefined ? undefined : requireBranch(branchId);
      if (operation === 'inspect') {
        const versionId = body.versionId === undefined ? branch!.versionId : text(body, 'versionId');
        const version = versionId ? branches.version(branch!.id, versionId) : undefined;
        if (versionId && !version) throw failure('Workflow version not found', 404);
        const bindingRevisionId = body.bindingRevisionId === undefined
          ? (versionId === branch!.versionId ? branch!.bindingRevisionId : undefined)
          : text(body, 'bindingRevisionId');
        const binding = bindingRevisionId ? branches.bindingRevision(branch!.id, bindingRevisionId) : undefined;
        if (bindingRevisionId && !binding) throw failure('Binding revision not found', 404);
        const saved=branches.assistantDraft(branch!.id);
        const draft=saved?.assistantAgentId===cap.agentId
          ? {revision:saved.revision,definition:saved.definition,bindings:saved.bindings} : undefined;
        return { branch, version, bindingRevisionId, bindings: binding, draft,
          versions: body.versionId === undefined ? branches.versions(branch!.id) : undefined,
          href: branchLink(branch!.id) };
      }
      if (operation === 'execution') {
        const id = text(body, 'executionId');
        if (branches.execution(id)?.branchId !== branchId) throw failure('Execution not found in this workflow', 404);
        const cursor = body.cursor === undefined ? undefined : text(body, 'cursor', 2000);
        const detail = branches.detail(id, cursor)!;
        const readable = (project: string, encodedId: string): boolean => {
          try {
            const artifactId = decodeURIComponent(encodedId);
            return store.operatorCanReadProjectArtifact(project, artifactId) &&
              store.agentCanReadProjectArtifact(project, artifactId, cap.agentId);
          } catch { return false; }
        };
        const output = (value?: string) => value?.replace(artifactPath, (link, project, artifactId) =>
          readable(project, artifactId) ? link : '[restricted artifact]').slice(0, 1024);
        const execution = detail.execution;
        return {
          execution: { id, branchId: execution.branchId, versionId: execution.versionId,
            bindingRevisionId: execution.bindingRevisionId, state: execution.state, effectiveStatus: execution.effectiveStatus,
            waitReason: output(execution.waitReason), output: output(detail.executionOutputDisplay ?? execution.output),
            revision: execution.revision, href: executionLink(branch!.id, id) },
          steps: detail.steps.map(step => {
            const sealed = step.state === 'completed' && step.sealedResultId;
            const publication = sealed ? branchPublishedResult(step.result?.output)?.publication : undefined;
            const artifacts = sealed ? branchResultFiles(step.result).filter(file => {
              const match = file.href.matchAll(artifactPath).next().value;
              return match && readable(match[1]!, match[2]!);
            }) : [];
            return {
              id: step.id, stepId: step.stepId, state: step.state, sealedResultId: step.sealedResultId,
              output: output(step.resultOutputDisplay ?? step.result?.output), artifacts,
              ...(publication ? { publishedResult: { ...publication,
                href: '/api/branches/' + encodeURIComponent(branch!.id) + '/results/' + publication.sha256 } } : {}),
            };
          }),
          attempts: detail.attempts.map(attempt => ({
            id: attempt.id, stepExecutionId: attempt.stepExecutionId, state: attempt.state,
            error: output(attempt.error ?? attempt.scriptEvidence?.stderr), requestOutcomeUnknown: attempt.requestOutcomeUnknown,
            childExecutionId: attempt.childExecutionId,
          })),
          nextCursor: detail.nextCursor,
        };
      }

      if (branch && branch.id === speaker.branchId) {
        throw failure('The Assistant carrier workflow is operator-managed', 403);
      }
      const savedDraft=branchId===undefined?undefined:branches.assistantDraft(branchId);
      const pins=()=>({branchId:branch!.id,versionId:text(body,'versionId'),bindingRevisionId:text(body,'bindingRevisionId')});
      if(operation==='review_enable'){
        const {review}=reviewedAssistantBranch(context,pins(),speaker.agentId,cap.runId);
        return {review,href:branchLink(branch!.id),enableRequiresOperator:true};
      }
      function deployment(key: string): DeployBranchRequest {
        const publish=operation==='publish';
        if(publish&&(!savedDraft||!savedDraft.definition||!savedDraft.bindings))throw failure('Save the draft before publishing',409);
        const definition = validateBranchDefinition(publish&&savedDraft?savedDraft.definition:body.definition);
        const bindings = validateBranchBindings(publish&&savedDraft?savedDraft.bindings:body.bindings, definition);
        const input = { chatId: '', branchId: branchId!, expectedVersionId: text(body, 'versionId', 200, true),
          idempotencyKey: key, definition, bindings,
          ...(savedDraft && operation!=='validate' ? {expectedDraftRevision:body.draftRevision as number} : {}) };
        if(savedDraft&&operation!=='validate'&&(!Number.isSafeInteger(input.expectedDraftRevision)||input.expectedDraftRevision!==savedDraft.revision))
          throw failure('Draft revision changed; inspect before saving or publishing',409);
        validateDefinitionAccess(input);
        return input;
      }
      function validate(input: DeployBranchRequest) {
        assertBranchEditable(store, input.branchId!);
        if (branch!.versionId !== input.expectedVersionId) throw failure('Workflow version changed; inspect before saving', 409);
        const projected = validateLocalBranchDeployment(context, input);
        if (body.configureTrigger !== undefined && typeof body.configureTrigger !== 'boolean') {
          throw failure('Invalid configureTrigger', 400);
        }
        if (!savedDraft && body.configureTrigger !== true) {
          const current = branches.trigger(branch!.id);
          const source = input.definition.trigger;
          const before = current && { kind: current.sourceKind, sourceConfig: current.sourceConfig, enabled: current.enabled };
          const after = projected && source.kind !== 'manual' && {
            kind: source.kind, sourceConfig: projected.sourceConfig,
            enabled: projected.enabledOverride ?? input.bindings.triggers![source.configRef]!.enabled,
          };
          if (stableJson(before ?? null) !== stableJson(after || null)) {
            throw failure('Automatic trigger changes require configureTrigger', 409);
          }
        }
        return projected;
      }
      if (operation === 'validate') {
        validate(deployment('assistant-validation'));
        return { valid: true, branchId, versionId: branch!.versionId };
      }

      const key = text(body, 'idempotencyKey', 128).trim();
      const action = 'branches.' + operation;
      const actionId = 'assistant-branches:' + hash([cap.agentId, action, key]);
      const { steeringInjectionId: _injection, idempotencyKey: _key, ...command } = body;
      const fingerprint = hash(command);
      const publishes=operation==='publish'||operation==='save'&&!savedDraft;
      const priorTrigger = publishes ? branches.trigger(branch!.id) : undefined;
      // Use the Branch unit so its checkpoint publishes only after the receipt commits.
      const committed = branches.unitTransaction((): { receipt: Receipt; replayed: boolean } => {
        coordinationV3.requireCurrentPromptInjection(authorization, injection);
        const prior = receipts.get(actionId) as { hash: string; result: string } | undefined;
        if (prior) {
          if (prior.hash !== fingerprint) throw failure('Branches action idempotency conflict', 409);
          const receipt = JSON.parse(prior.result) as Receipt;
          requireBranch(receipt.branchId);
          return { receipt, replayed: true };
        }

        if((operation==='save'&&savedDraft||operation==='publish'||operation==='test')&&
          (!savedDraft||savedDraft.assistantAgentId!==cap.agentId||branch!.enabled))
          throw failure('An inactive draft owned by this Assistant is required',409);
        let receipt: Receipt;
        if (operation === 'create') {
          receipt = branchReceipt(branches.create(text(body, 'name', 240), actionId, cap.agentId));
        } else if (operation === 'save' && savedDraft) {
          const input=deployment(actionId);
          assertBranchEditable(store,branch!.id);
          const saved=branches.saveAssistantDraft(input);
          receipt={...branchReceipt(branch!),draftRevision:saved.revision};
        } else if (publishes) {
          const input = deployment(actionId);
          receipt = branchReceipt(branches.deploy(input, undefined, validate(input)));
        } else if(operation==='test'){
          const owner={agentId:speaker.agentId,projectId:speaker.projectId,conversationId:speaker.chatId};
          const requested=pins();
          if(branch!.versionId!==requested.versionId||branch!.bindingRevisionId!==requested.bindingRevisionId)
            throw failure('Workflow version or binding changed; inspect before testing',409);
          const {execution,watch}=testAssistantBranch(context,context.tasks,owner,requested,text(body,'taskId'),actionId,
            text(body,'input',65_536,true),cap.runId);
          receipt={...branchReceipt(branch!),executionId:execution.id,state:execution.state,watchId:watch.id};
        } else {
          const versionId = text(body, 'versionId');
          const bindingRevisionId = text(body, 'bindingRevisionId');
          if (branch!.versionId !== versionId || branch!.bindingRevisionId !== bindingRevisionId) {
            throw failure('Workflow version or binding changed; inspect before starting', 409);
          }
          validateDefinitionAccess({ chatId: '', branchId, expectedVersionId: versionId, idempotencyKey: actionId,
            definition: branches.version(branch!.id, versionId)!.definition,
            bindings: branches.bindingRevision(branch!.id, bindingRevisionId)! });
          const owner = { agentId: speaker.agentId, projectId: speaker.projectId, conversationId: speaker.chatId };
          const task = context.tasks.get(owner, text(body, 'taskId'));
          if (!task || (task.state !== 'open' && task.state !== 'waiting')) {
            throw failure('An active task owned by this Assistant is required', 409);
          }
          const execution = branches.accept(branch!.id, actionId, text(body, 'input', 65_536, true),
            undefined, versionId, { agentId: cap.agentId, runId: cap.runId });
          const watch = context.tasks.watch(owner, task.id, {
            target: { kind: 'execution', id: execution.id, branchId: branch!.id, versionId },
            event: 'terminal',
            commitment: 'follow_through',
          });
          receipt = { ...branchReceipt(branch!), executionId: execution.id, state: execution.state,
            watchId: watch.id };
        }
        insertReceipt.run(actionId, cap.agentId, cap.runId, action, key, fingerprint, JSON.stringify(receipt), new Date().toISOString());
        return { receipt, replayed: false };
      }).immediate();

      context.notify();
      const { receipt, replayed } = committed;
      let triggerSync: 'pending' | undefined;
      if (publishes) {
        try {
          if (replayed) await context.sources.reconcileBranch(receipt.branchId);
          else await context.sources.applyDefinitionChange(priorTrigger, branches.trigger(receipt.branchId));
        } catch { triggerSync = 'pending'; }
      }
      return { ...receipt, actionId, replayed, triggerSync,
        href: receipt.executionId ? executionLink(receipt.branchId, receipt.executionId) : branchLink(receipt.branchId) };
    } catch (error) {
      const status = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 400;
      return reply.code(status >= 400 && status <= 599 ? status : 400).send({
        error: error instanceof Error ? error.message : 'Branches action refused',
        ...(error instanceof BranchValidationError ? { issues: [error.issue] } : {}),
      });
    }
  });
}
