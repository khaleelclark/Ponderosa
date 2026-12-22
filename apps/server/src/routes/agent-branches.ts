import { createHash } from 'node:crypto';
import { CapabilityPolicyStore, stableJson, validateBranchBindings, validateBranchDefinition,
  type AgentStore, type AssistantTaskStore, type BranchStore, type CoordinationV3Store } from '@ponderosa/agents';
import { BranchValidationError, CAPABILITY_IDS, PONDEROSA_BRANCHES_TOOL, type BranchDto,
  branchPagePath, branchExecutionPath, ownedChatPath, projectAgentPath, type BranchExecutionDto, type DeployBranchRequest } from '@ponderosa/core';
import type { FastifyInstance } from 'fastify';
import type { ActiveRun, AgentMessageCapability } from '../app-contracts.js';
import { assertBranchEditable, validateLocalBranchDeployment } from '../branch-deployment-validation.js';
import { branchPublishedResult, branchResultFiles } from '../branch-result-publication.js';
import type { BranchTriggerSourceService } from '../branch-trigger-service.js';
import { exactObjectFields, validatedObject } from '../object-validation.js';
import type { OutputAgentApps } from '../output-agent-apps.js';
import { activeChatResourceOwner } from '../branch-resource-owner.js';
import type { ChatCreator } from './projects.js';
import { reviewedAssistantBranch, testAssistantBranch } from '../assistant-branch-draft.js';

interface Context {
  store: AgentStore;
  createChat: ChatCreator;
  branches: BranchStore;
  tasks: AssistantTaskStore;
  coordinationV3: CoordinationV3Store;
  outputApps: Pick<OutputAgentApps, 'status'>;
  sources: Pick<BranchTriggerSourceService, 'applyDefinitionChange' | 'reconcileBranch'>;
  capabilities: ReadonlyMap<string, AgentMessageCapability>;
  activeRuns: ReadonlyMap<string, ActiveRun>;
  ownsRun(capability: AgentMessageCapability, run: ActiveRun | undefined): boolean;
  engineAvailable(id: string): boolean;
  residentCreated?(projectId: string): void;
  notify(): void;
}

const fields = {
  list: ['search', 'cursor'],
  inspect: ['branchId', 'versionId', 'bindingRevisionId'],
  list_chats: ['branchId', 'cursor'],
  create_chat: ['branchId', 'versionId', 'bindingRevisionId', 'label', 'engine', 'idempotencyKey'],
  list_residents: ['branchId', 'chatId', 'cursor'],
  create_resident: ['branchId', 'versionId', 'bindingRevisionId', 'chatId', 'name', 'engine', 'instructions', 'idempotencyKey'],
  stage: ['branchId', 'versionId', 'bindingRevisionId', 'idempotencyKey'],
  execution: ['branchId', 'executionId', 'cursor'],
  create: ['name', 'idempotencyKey'],
  validate: ['branchId', 'versionId', 'bindingRevisionId', 'draftRevision', 'definition', 'bindings', 'configureTrigger'],
  save: ['branchId', 'versionId', 'bindingRevisionId', 'definition', 'bindings', 'configureTrigger', 'idempotencyKey', 'draftRevision'],
  publish: ['branchId', 'versionId', 'bindingRevisionId', 'draftRevision', 'idempotencyKey'],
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
  chatId?: string;
  agentId?: string;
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
const branchLink = (id: string) => branchPagePath(new URLSearchParams({branch:id,tab:'workflow'}));
const executionLink = branchExecutionPath;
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
      const runCapability = token ? context.capabilities.get(token) : undefined;
      function assertLive() {
        const cap = token ? context.capabilities.get(token) : undefined;
        const active = cap && context.activeRuns.get(cap.agentId);
        if (!cap || cap !== runCapability || cap.inputVerificationPending || !context.ownsRun(cap, active) ||
          active?.messageCapability !== token || !activeChatResourceOwner(store, 'agent', cap.agentId)) {
          throw failure('Invalid or expired Branches Run capability', 401);
        }
        return cap;
      }
      const cap = assertLive();
      const speaker = context.outputApps.status().app;
      if (speaker?.agentId !== cap.agentId || !cap.availableToolNames.includes(PONDEROSA_BRANCHES_TOOL.name)) {
        throw failure('Branches tool unavailable for this Run', 403);
      }
      const body = validatedObject(request.body, 'Branches action');
      const operation = text(body, 'operation') as Operation;
      if (!Object.hasOwn(fields, operation)) throw failure('Unknown Branches operation', 400);
      exactObjectFields(body, ['operation', 'steeringInjectionId', ...fields[operation]], 'Branches action');
      const read = ['list', 'inspect', 'execution', 'list_chats', 'list_residents'].includes(operation);
      const required: string[] = [CAPABILITY_IDS.workspaceRead];
      if (!read) required.push(CAPABILITY_IDS.workspaceStartWork);
      if (operation === 'create_chat') required.push(CAPABILITY_IDS.workspaceCreateChat);
      if (operation === 'create_resident') required.push(CAPABILITY_IDS.managedAgentCreate);
      const sourcePolicy = policies.resolveForAgent(cap.agentId, cap.runId).restrictedCapabilityIds;
      function assertSourceAccess() {
        const restrictions = [
          ...policies.resolveForAgent(cap.agentId, cap.runId).restrictedCapabilityIds,
          ...policies.resolveForProduct('branches').restrictedCapabilityIds,
        ];
        if (required.some(id => restrictions.includes(id))) {
          throw failure('Human workspace settings restrict Branches access', 403);
        }
      }
      assertSourceAccess();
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
        for (const id of Object.values(input.bindings.agents)) {
          const owner = activeChatResourceOwner(store, 'agent', id);
          if (owner && owner.branchId === input.branchId && owner.executionId === null &&
            required.some(capability => policies.resolveForAgent(id).restrictedCapabilityIds.includes(capability))) {
            throw failure('Bound resident is restricted', 403);
          }
        }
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
      function requireChat(id: string, capabilities: readonly string[] = required) {
        const owner = activeChatResourceOwner(store, 'chat', id);
        if (!owner || owner.branchId !== branchId || owner.executionId !== null ||
            capabilities.some(capability => policies.resolveForChat(id).restrictedCapabilityIds.includes(capability))) {
          throw failure('Persistent Chat unavailable or restricted in this workflow', 404);
        }
        return store.getConversation(id)!;
      }
      function residentAllowed(id: string, chatId?: string) {
        const owner = activeChatResourceOwner(store, 'agent', id);
        return Boolean(owner && owner.branchId === branchId && owner.executionId === null &&
          (!chatId || store.getAgent(id)?.conversationId === chatId) &&
          !required.some(capability => policies.resolveForAgent(id).restrictedCapabilityIds.includes(capability)));
      }
      if (operation === 'list_chats' || operation === 'list_residents') {
        const cursor = body.cursor === undefined ? '' : text(body, 'cursor');
        const chat = operation === 'list_residents' ? requireChat(text(body, 'chatId')) : undefined;
        const rows = (chat
          ? store.sqlite.prepare('SELECT id FROM agents WHERE conversation_id=? AND id>? ORDER BY id LIMIT 51').all(chat.id, cursor)
          : store.sqlite.prepare('SELECT id FROM conversations WHERE branch_id=? AND branch_execution_id IS NULL AND id>? ORDER BY id LIMIT 51').all(branchId!, cursor)
        ) as {id:string}[];
        const items = rows.slice(0, 50).flatMap<{id:string; name:string; href:string; chatId?:string; engine?:string; projectId?:string}>(({id}) => {
          if (chat) {
            if (!residentAllowed(id, chat.id)) return [];
            const agent = store.getAgent(id)!;
            return [{id, name:agent.title, engine:agent.activeEngine, chatId:chat.id,
              href:ownedChatPath(chat, projectAgentPath(chat.projectId,id))}];
          }
          const owner = activeChatResourceOwner(store, 'chat', id);
          if (!owner || policies.resolveForChat(id).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead)) return [];
          const item = store.getConversation(id)!;
          return [{id, name:item.title, projectId:item.projectId, href:ownedChatPath(item)}];
        });
        return {items, nextCursor: rows.length > 50 ? rows[49]!.id : undefined};
      }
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
              href: executionLink(branch!.id, id, step.id),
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
      const pins=()=>({branchId:branch!.id,versionId:text(body,'versionId',200,true),bindingRevisionId:text(body,'bindingRevisionId',200,true)});
      if(operation==='review_enable'){
        const {review}=reviewedAssistantBranch(context,pins(),speaker.agentId,cap.runId);
        return {review,href:branchLink(branch!.id),enableRequiresOperator:true};
      }
      function deployment(key: string): DeployBranchRequest {
        if (body.bindingRevisionId !== undefined && branch!.bindingRevisionId !== text(body,'bindingRevisionId',200,true))
          throw failure('Workflow binding changed; inspect before changing the draft', 409);
        if (operation === 'validate' && body.draftRevision !== undefined && body.draftRevision !== savedDraft?.revision)
          throw failure('Draft revision changed; inspect before validating', 409);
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
      function exactEditableBranch() {
        assertLive();
        assertSourceAccess();
        if (context.outputApps.status().app?.agentId !== cap.agentId) throw failure('Assistant changed', 403);
        coordinationV3.requireCurrentPromptInjection(authorization, injection);
        const current = requireBranch(branchId!);
        const expected = pins();
        assertBranchEditable(store, current.id);
        if (current.versionId !== expected.versionId || current.bindingRevisionId !== expected.bindingRevisionId) {
          throw failure('Workflow version or binding changed; inspect before changing resources', 409);
        }
        return current;
      }
      function priorReceipt() {
        const prior = receipts.get(actionId) as { hash:string; result:string } | undefined;
        if (!prior) return undefined;
        if (prior.hash !== fingerprint) throw failure('Branches action idempotency conflict', 409);
        return JSON.parse(prior.result) as Receipt;
      }
      function record(receipt: Receipt) {
        insertReceipt.run(actionId, cap.agentId, cap.runId, action, key, fingerprint, JSON.stringify(receipt), new Date().toISOString());
      }
      function resourceResult(receipt: Receipt, replayed: boolean) {
        const chat = requireChat(receipt.chatId!, [CAPABILITY_IDS.workspaceRead]);
        if (receipt.agentId && !residentAllowed(receipt.agentId, chat.id)) throw failure('Resident unavailable or restricted', 404);
        return {...receipt, projectId:chat.projectId, actionId, replayed,
          href:ownedChatPath(chat, receipt.agentId ? projectAgentPath(chat.projectId, receipt.agentId) : undefined)};
      }
      if (operation === 'create_chat') {
        const prior = priorReceipt();
        const current = prior ? branch! : exactEditableBranch();
        if (prior) requireChat(prior.chatId!, [CAPABILITY_IDS.workspaceRead]);
        const engine = text(body, 'engine');
        if (!context.engineAvailable(engine)) throw failure('Selected provider is unavailable', 409);
        const chat = await context.createChat({label:text(body,'label',240),defaultEngine:engine},
          'branch-chat-' + hash(actionId), {branchId:current.id}, undefined, id => {
            exactEditableBranch();
            record({...branchReceipt(current), chatId:id});
          });
        assertLive();
        assertSourceAccess();
        if (context.outputApps.status().app?.agentId !== cap.agentId) throw failure('Assistant changed', 403);
        coordinationV3.requireCurrentPromptInjection(authorization, injection);
        requireBranch(current.id);
        const receipt = priorReceipt();
        if (receipt?.chatId !== chat.id) throw failure('Chat creation receipt could not be reconciled', 409);
        return resourceResult(receipt, Boolean(prior));
      }
      if (operation === 'create_resident') {
        const chat = requireChat(text(body, 'chatId'));
        const prior = priorReceipt();
        const engine = text(body, 'engine');
        const title = text(body, 'name', 240);
        const role = body.instructions === undefined ? undefined : text(body, 'instructions', 8000, true);
        const input = {title,engine,role,conversationId:chat.id,idempotencyKey:actionId};
        if (prior) {
          // Finish any catalog filesystem receipt before projecting the recorded resident.
          if (store.findAgentCreation(chat.projectId,actionId)?.id !== prior.agentId) {
            throw failure('Resident unavailable or restricted', 404);
          }
          const result = resourceResult(prior, true);
          store.createAgent(chat.projectId,input);
          return result;
        }
        const current = exactEditableBranch();
        if (!context.engineAvailable(engine)) throw failure('Selected provider is unavailable', 409);
        const agent = store.createAgent(chat.projectId,input,
          {agentId:cap.agentId,executionId:cap.runId,idempotencyKey:key,prompt:role??''},
          undefined, undefined, id => {
            const creation = store.beginAgentCreationOperation({projectId:chat.projectId,
              actorScope:'agent:'+cap.agentId+':branch',kind:'managed',idempotencyKey:actionId,payloadHash:fingerprint});
            store.addAgentCreationOperationMember(creation.operation.id,id,0);
            store.updateAgentCreationOperation(creation.operation.id,{status:'completed',result:{agentId:id}});
            record({...branchReceipt(current),chatId:chat.id,agentId:id});
          });
        const receipt = priorReceipt();
        if (receipt?.agentId !== agent.id) throw failure('Resident creation receipt could not be reconciled', 409);
        context.residentCreated?.(chat.projectId);
        context.notify();
        return resourceResult(receipt, false);
      }
      const publishes=operation==='publish'||operation==='save'&&!savedDraft;
      const priorTrigger = publishes ? branches.trigger(branch!.id) : undefined;
      // Use the Branch unit so its checkpoint publishes only after the receipt commits.
      const committed = branches.unitTransaction((): { receipt: Receipt; replayed: boolean } => {
        coordinationV3.requireCurrentPromptInjection(authorization, injection);
        const prior = priorReceipt();
        if (prior) {
          requireBranch(prior.branchId);
          return { receipt: prior, replayed: true };
        }

        if((operation==='save'&&savedDraft||operation==='publish'||operation==='test')&&
          (!savedDraft||savedDraft.assistantAgentId!==cap.agentId||branch!.enabled))
          throw failure('An inactive draft owned by this Assistant is required',409);
        let receipt: Receipt;
        if (operation === 'create') {
          receipt = branchReceipt(branches.create(text(body, 'name', 240), actionId, cap.agentId));
        } else if (operation === 'stage') {
          const current = exactEditableBranch();
          receipt = branchReceipt(branches.stageAssistantDraft(current.id,current.versionId,current.bindingRevisionId,cap.agentId));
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
        record(receipt);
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
