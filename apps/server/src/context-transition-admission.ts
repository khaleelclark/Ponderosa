import { assistantMemoryRefreshInput, assistantMemoryRetirements, oldestAssistantMemoryRefreshInput, unfinishedAssistantMemoryRetirement } from "./assistant-memory-retirement.js";
import { independentWorkflowRefreshProof } from "./independent-workflow-refresh.js";
import { ContextTransitionWake } from "./context-transition-wake.js";
import { branchAdmissionHoldActivationSql, branchAdmissionHoldsRun, stableJson, type DirectMessageHistoryProof } from "@ponderosa/agents";
import { verifyDirectMessageRecovery } from "./direct-message-recovery.js";
import type { AssetStore } from "./assets.js";
import { freshFailureDiagnostic } from './working-copy-diagnostic.js';
import { createHash } from 'node:crypto';
import { CapabilityPolicyStore, failedSettingsHandoffUnsubmittedSql, runExitUnprovenSql, transitionUnsubmittedActivationSql, unsettledSettingsTransitionPredecessor, type AgentStore, type CoordinationV3Store, type WorkspaceStore } from '@ponderosa/agents';
import { CAPABILITY_IDS, isGrantOnlyRestrictionsChange, filterRuntimeToolsForCapabilities, runtimeRestrictions, PONDEROSA_HISTORY_TOOL, type Adapter, type ModelOption, type AgentDto, type ProjectDto, type ProviderContextRecoveryRequest } from '@ponderosa/core';
import { MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES } from '@ponderosa/core/seed-history';
import { ClaudeAdapter, CodexAdapter } from '@ponderosa/engines';
import type { PonderosaServer, CreateServerOptions, EngineRegistration } from './app-contracts.js';
import type { EngineAuthStatusCache } from './engine-auth-cache.js';
import type { createOperationalNotifications } from './operational-notifications.js';
import { localMemoryFor } from './local-memory.js';
import { changedRuntimeInstructionSources, runtimeInstructionRevision, runtimeManagedRules, runtimeSystemPrompt, runtimePromptCompatibilityHash } from './prompts.js';
import { runtimeEnvironmentFacts, environmentFactsPrompt } from './runtime-environment-facts.js';
import { evaluateContextRolloverPressure } from './context-rollover-pressure.js';
import { assertRetainedNativeAuthentication, communicationV3SessionPrompt, concreteRuntimeSelection, effectiveConnectedToolApprovals, effectiveProviderToolHash, normalizedRuntimeSelection, retainedRuntimeTools, providerDynamicTools, runtimeToolsRequireManagedBrowser, computerUseToolEnabled, assistantToolsEnabled, settingsHandoffContractHash, providerToolContractHash } from './runtime-selection.js';

type TransitionDispatch={engine?:unknown;model?:unknown;effort?:unknown;speed?:unknown;voiceReply?:unknown};
export function settingsTransitionTarget(agent:AgentDto,project:ProjectDto,adapter:Adapter,
 preferences:ReturnType<WorkspaceStore["getPreferences"]>,optionsInput:ModelOption[]|undefined,dispatch:TransitionDispatch|undefined){
 const options=optionsInput;
 const recovered=concreteRuntimeSelection(adapter,[{model:agent.model??agent.presetSnapshot?.model,effort:agent.effort??agent.presetSnapshot?.effort},project.defaultEngine===agent.activeEngine?{model:project.defaultModel,effort:project.defaultEffort}:undefined,preferences.engineDefaults?.[agent.activeEngine]],options);
 const requestedModel=typeof dispatch?.model==='string'?dispatch.model.trim():undefined;
 const hasEffort=typeof dispatch?.effort==='string';
 const targetModel=requestedModel||(agent.model??agent.presetSnapshot?.model??recovered.model);
 const targetEffort=hasEffort?(dispatch!.effort as string).trim()||undefined:requestedModel
    ? concreteRuntimeSelection(adapter,[{model:targetModel},preferences.engineDefaults?.[agent.activeEngine]],options).effort
    : targetModel&&options&&!options.some(model=>model.id===targetModel)?agent.effort??agent.presetSnapshot?.effort
    : normalizedRuntimeSelection(adapter,targetModel,agent.effort??agent.presetSnapshot?.effort??recovered.effort,options).effort;
 const targetSpeed=typeof dispatch?.speed==='string'&&dispatch.speed.trim()?dispatch.speed.trim():'standard';
 return {targetModel,targetEffort,targetSpeed};
}

async function transitionInstructionSnapshot(agent:AgentDto,project:ProjectDto,preferences:ReturnType<WorkspaceStore['getPreferences']>,opts:Pick<CreateServerOptions,"allowedImportRoots"|"managedBrowserPolicy">, managedBrowserOff = opts.managedBrowserPolicy?.mode === "off"){
 const environment=environmentFactsPrompt(await runtimeEnvironmentFacts({cwd:agent.workingCopy.rootPath,agentId:agent.id,allowedImportRoots:opts.allowedImportRoots}));
 const global=preferences.globalInstructions.trim(),chat=project.instructions?.trim()??'';
 const communication=communicationV3SessionPrompt(managedBrowserOff);
 return {
  systemPrompt:runtimeSystemPrompt(agent,runtimeManagedRules(agent,global,chat,preferences.profile,communication,environment)),
  revision:()=>runtimeInstructionRevision(agent,global,chat,preferences.profile,communication,environment),
 };
}

export async function transitionSystemPrompt(...args:Parameters<typeof transitionInstructionSnapshot>):Promise<string>{
 return (await transitionInstructionSnapshot(...args)).systemPrompt;
}

const unrecordedHolds=new WeakMap<CoordinationV3Store,Map<string,string>>();
type TransitionNotices=ReturnType<typeof createOperationalNotifications>;
type TransitionContext={opts?: Pick<CreateServerOptions, "managedBrowserPolicy">; app:PonderosaServer;store:AgentStore;coordinationV3:CoordinationV3Store;workspace:WorkspaceStore;
 contextRecoveryRunning?:(agentId:string)=>boolean;
 engineAuthStatuses?:Pick<EngineAuthStatusCache,"snapshot">;
 createOperationalNotification:TransitionNotices['createOperationalNotification'];resolveOperationalNotification:TransitionNotices['resolveOperationalNotification']};

type RetiredBrowserBoundary = Pick<ProviderContextRecoveryRequest,"sourceRunId"|"providerSessionId"|"sourceFence">;

/** Resolve uncertain provider input through scoped Communication intake.
 * A missing projection ID can be recovered. Contradictory or incomplete source proof holds the input. */
export function uncertainSteeringHistoryIds(
 store:AgentStore,agentId:string,projectId:string,scopeKey:string,runIds:readonly string[],
 retired?:RetiredBrowserBoundary,
):Set<string>|undefined {
 const ids=new Set<string>();
 if(!runIds.length&&!retired)return ids;
 const selection=retired
   ? "r.provider_session_id=? AND r.fencing_token<=? AND (steer.state IN ('submitted','outcome_unknown') OR r.status='outcome_unknown')"
   : "steer.run_id IN (SELECT value FROM json_each(?)) AND steer.kind='steer' AND steer.state IN ('submitted','outcome_unknown')";
 const params=retired?[retired.providerSessionId,retired.sourceFence]:[JSON.stringify(runIds)];
 const rows=store.sqlite.prepare(`SELECT steer.id AS injection_id, a.id AS activation_id,
   CASE WHEN json_valid(a.payload_json) THEN json_type(a.payload_json,'$.communication.eventId') ELSE 'invalid' END AS payload_id_type,
   CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json,'$.communication.eventId') END AS payload_id,
   CASE WHEN json_valid(c.payload_json) THEN json_extract(c.payload_json,'$.communication.eventId') END AS event_id
   FROM scheduler_prompt_injections steer
   JOIN scheduler_runs r ON r.id=steer.run_id AND r.agent_id=? AND r.project_id=? AND r.scope_key=?
   LEFT JOIN json_each(CASE WHEN json_valid(steer.activation_ids_json) THEN
     CASE WHEN json_type(steer.activation_ids_json)='array' THEN steer.activation_ids_json END END) member ON TRUE
   LEFT JOIN scheduler_run_activations attached ON attached.run_id=r.id AND attached.activation_id=member.value
   LEFT JOIN agent_activations a ON a.id=attached.activation_id
     AND a.agent_id=r.agent_id AND a.project_id=r.project_id AND a.scope_key=r.scope_key
   LEFT JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='communication'
   LEFT JOIN runtime_communication_activation_intake intake
     ON intake.activation_id=a.id AND intake.agent_id=a.agent_id AND intake.communication_id=source.source_id
   LEFT JOIN runtime_communications c ON c.id=intake.communication_id AND c.project_id=a.project_id
     AND a.scope_key=CASE WHEN json_valid(c.payload_json) THEN 'conversation:'||json_extract(c.payload_json,'$.communication.conversationId') END
   WHERE ${selection}
   ORDER BY steer.id, a.id`).all(agentId,projectId,scopeKey,...params) as Array<{
     injection_id:string;activation_id:string|null;payload_id_type:string|null;payload_id:unknown;event_id:unknown;
   }>;
 let previous:typeof rows[number]|undefined;
 for(const row of rows){
  if(!row.activation_id || typeof row.event_id!=='string' || !row.event_id ||
     row.payload_id_type!==null && row.payload_id!==row.event_id ||
     previous?.injection_id===row.injection_id && previous.activation_id===row.activation_id) return undefined;
  const event=store.getCommunicationEvent(projectId,row.event_id);
  if(!event || scopeKey!==`conversation:${event.conversationId}`)return undefined;
  ids.add(row.event_id);
  previous=row;
 }
 return ids;
}

/** A consumed replacement does not settle the retired generation's input receipts. */
export function retiredBrowserHistoryIds(
 store:AgentStore,coordinationV3:CoordinationV3Store,agentId:string,projectId:string,scopeKey:string,current?:RetiredBrowserBoundary,
):Set<string>|undefined {
 const retired=store.sqlite.prepare(`SELECT recovery.source_run_id AS sourceRunId,recovery.provider_session_id AS providerSessionId,
   recovery.source_fence AS sourceFence,target.id AS targetId,target.state AS targetState
   FROM provider_context_recovery_requests recovery
   LEFT JOIN agent_activations target ON target.id=json_extract(recovery.progress_json,'$.retiredBrowserReconstruction.activationId')
     AND target.agent_id=recovery.agent_id AND target.project_id=recovery.project_id AND target.scope_key=recovery.scope_key
   WHERE recovery.agent_id=? AND recovery.project_id=? AND recovery.scope_key=? AND recovery.state='dismissed'
     AND json_extract(recovery.progress_json,'$.phase')='canonical_reconstructed'
     AND json_type(recovery.progress_json,'$.retiredBrowserReconstruction')='object'`)
   .all(agentId,projectId,scopeKey) as (RetiredBrowserBoundary & {targetId:string|null;targetState:string|null})[];
 const ids=new Set<string>();
 if(!retired.length&&!current)return ids;
 for(const {targetId,targetState} of retired){
  if(!targetId)return;
  if(targetState==='cancelled'){
   const agent=store.getAgent(agentId);
   const communicationId=agent&&cancelledRetiredBrowserInput(store,coordinationV3,agent,targetId);
   if(!communicationId)return;
   ids.add(communicationId);
  }
 }
 const opening=store.sqlite.prepare(`SELECT 1 FROM scheduler_runs r
   WHERE r.id=? AND r.agent_id=? AND r.project_id=? AND r.scope_key=? AND r.provider_session_id=? AND r.fencing_token=?
     AND EXISTS (SELECT 1 FROM scheduler_prompt_injections i WHERE i.run_id=r.id AND i.kind='turn' AND i.sequence=0)
     AND (r.status<>'completed' OR EXISTS (
       SELECT 1 FROM scheduler_prompt_injections i WHERE i.run_id=r.id AND i.kind='steer' AND i.state='outcome_unknown'))`);
 for(const boundary of current?[...retired,current]:retired){
  if(!opening.get(boundary.sourceRunId,agentId,projectId,scopeKey,boundary.providerSessionId,boundary.sourceFence))return;
  const excluded=uncertainSteeringHistoryIds(store,agentId,projectId,scopeKey,[],boundary);
  if(!excluded)return;
  for(const id of excluded)ids.add(id);
 }
 return ids;
}

export function retiredBrowserHistoryIsComplete(
 store:AgentStore,coordinationV3:CoordinationV3Store,recovery:ProviderContextRecoveryRequest,
):boolean {
 const {agentId,projectId,scopeKey,sourceRunId}=recovery;
 const runIds=[sourceRunId,...coordinationV3.interruptedProviderSwitchSourceIds(agentId,projectId,scopeKey)];
 return retiredBrowserHistoryIds(store,coordinationV3,agentId,projectId,scopeKey,recovery)!==undefined &&
   uncertainSteeringHistoryIds(store,agentId,projectId,scopeKey,runIds)!==undefined;
}

/** Recognize a fenced generation for independently authored new work.
 * Native continuation requires a same-Chat, acknowledged session without unresolved memory exposure. */
export function interruptedProviderSwitch(
 ctx:Pick<TransitionContext,"store"|"coordinationV3"|"workspace">,
 agent:AgentDto,scopeKey:string,
){
 const {store,coordinationV3,workspace}=ctx;
 const packet=store.acceptedProviderSessionInput(agent.id,true);
 const contract=packet?.sourceManifest.schemaVersion===3?packet.sourceManifest.normalRuntimeContract:undefined;
 if(!contract ||
    contract.workingCopyId!==agent.workingCopy.id || contract.cwd!==agent.workingCopy.rootPath) return;
 const boundary=store.uncertainProviderContextRecoveryBoundary(agent.id);
 if(!boundary || boundary.projectId!==agent.projectId || boundary.scopeKey!==scopeKey ||
    scopeKey!==`conversation:${agent.conversationId}` || agent.workingCopy.state!=='ready' ||
    store.sqlite.prepare("SELECT 1 FROM agent_run_pauses WHERE agent_id=? AND state IN ('paused','resume_requested')").get(agent.id) ||
    coordinationV3.contextRecovery.active(agent.id) || coordinationV3.activeContextRollover(agent.id) ||
    workspace.listDecisions({projectId:agent.projectId,agentId:agent.id,status:'pending'}).length) return;
 if(store.sqlite.prepare(`SELECT 1 FROM provider_operation_outbox operation JOIN scheduler_runs run ON run.id=operation.run_id
   WHERE run.agent_id=? AND operation.state<>'completed' LIMIT 1`).get(agent.id)) return;
 if(contract.contractHash!==boundary.toolContractHash)return;
 const resumesNative = contract.engineId===agent.activeEngine;
 const unknownSteer=boundary.completedUnknownSteering;
 if (resumesNative) {
  // A held transcript can carry previously exposed or unconfirmed memory.
  // Keep this path restricted to generations with no such recorded exposure.
  // A first turn with an acknowledged input and unknown steer can itself own
  // the accepted snapshot even though its aggregate injection state is uncertain.
  const origin = store.providerSessionOriginRunId(agent.id, boundary.providerSessionId)
    ?? (unknownSteer ? packet?.executionId : undefined);
  if (!origin || hasKnownRetainedMemory(store,agent.id,origin,boundary.sourceRunId,boundary.providerSessionId)) return;
  const acknowledged = store.sqlite.prepare(`SELECT 1 FROM scheduler_runs r
    JOIN scheduler_prompt_injections turn ON turn.run_id=r.id AND turn.kind='turn' AND turn.state='acknowledged'
    WHERE r.id=?`).get(boundary.sourceRunId);
  if (!acknowledged) return;
 }
 return {...boundary,resumesNative,unknownSteer};
}

/** Verify the new input against its authored source rather than text or UI
 * origin. In preparation the scheduler has already leased the exact input. */
export function independentProviderSwitchInput(store:AgentStore,agent:AgentDto,activationId?:string,allowRequest=false):boolean {
 if (allowRequest && activationId && store.sqlite.prepare(`SELECT 1 FROM agent_activations a
   JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='request'
   JOIN coordination_requests r ON r.id=source.source_id AND r.project_id=a.project_id
   WHERE a.id=? AND a.agent_id=? AND a.project_id=? AND a.scope_key=? AND a.kind='coordination_request'
   AND a.state IN ('pending','retry_pending','attached') AND r.recipient_agent_id=a.agent_id AND r.conversation_id=?
   AND NOT EXISTS (SELECT 1 FROM activation_sources other WHERE other.activation_id=a.id
     AND other.source_kind IN ('task_decision','reviewed_steering','context_rollover','context_rollover_recovery'))`)
  .get(activationId,agent.id,agent.projectId,`conversation:${agent.conversationId}`,agent.conversationId)) return true;
 const activationFilter=activationId==null
  ? "a.state IN ('pending','retry_pending')"
  : "a.id=? AND a.state IN ('pending','retry_pending','attached')";
 return Boolean(store.sqlite.prepare(`SELECT 1 FROM agent_activations a
   JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='communication'
   JOIN runtime_communications c ON c.id=source.source_id AND c.project_id=a.project_id
   WHERE a.agent_id=? AND a.project_id=? AND a.scope_key=? AND a.kind='human_message'
     AND a.prompt_class='human' AND ${activationFilter}
     AND coalesce(json_extract(a.payload_json,'$.dispatch.engine'),?)=?
     AND json_extract(c.sender_json,'$.kind')='user' AND json_extract(c.sender_json,'$.userId')='local-operator'
     AND c.intent IN ('user_dm','broadcast')
     AND json_extract(a.payload_json,'$.communication.eventId')=json_extract(c.payload_json,'$.communication.eventId')
     AND a.scope_key='conversation:'||json_extract(c.payload_json,'$.communication.conversationId')
     AND NOT EXISTS (SELECT 1 FROM activation_sources inherited WHERE inherited.activation_id=a.id
       AND inherited.source_kind IN ('task_decision','reviewed_steering','context_rollover','context_rollover_recovery'))
   LIMIT 1`).get(agent.id,agent.projectId,`conversation:${agent.conversationId}`,
    ...(activationId==null?[]:[activationId]),agent.activeEngine,agent.activeEngine));
}

/** A cancelled reservation can authorize a new candidate only if it never acquired a Run. */
export function cancelledRetiredBrowserInput(store:AgentStore,coordinationV3:CoordinationV3Store,agent:AgentDto,activationId:string):string|undefined {
 const queued=coordinationV3.queuedOperatorMessage(activationId,agent.projectId);
 if(queued?.state!=='cancelled'||queued.agentId!==agent.id||queued.conversationId!==agent.conversationId)return;
 const neverLeased=store.sqlite.prepare(`SELECT 1 FROM agent_activations a
  JOIN runtime_communication_activation_intake intake ON intake.activation_id=a.id AND intake.agent_id=a.agent_id
  JOIN runtime_communications communication ON communication.id=intake.communication_id AND communication.project_id=a.project_id
  JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='communication' AND source.source_id=communication.id
  WHERE a.id=? AND a.scope_key=? AND json_extract(communication.payload_json,'$.communication.eventId')=? AND NOT EXISTS(
    SELECT 1 FROM scheduler_run_activations attached WHERE attached.activation_id=a.id)`)
  .get(activationId,`conversation:${agent.conversationId}`,queued.communicationEventId);
 const event=neverLeased?store.getCommunicationEvent(agent.projectId,queued.communicationEventId):undefined;
 return event&&event.conversationId===agent.conversationId?queued.communicationEventId:undefined;
}

// These tool definitions and prompt contract are fixed for this process.
const transitionToolContracts = [false, true].map(off => [false, true].map(memory => [false, true].map(computerUse => [false, true].map(assistant =>
 providerToolContractHash([...providerDynamicTools(memory, computerUse, assistant, off),PONDEROSA_HISTORY_TOOL],communicationV3SessionPrompt(off)),
))));

type TransitionEvidenceContext = {opts?: Pick<CreateServerOptions, "managedBrowserPolicy">} & Pick<TransitionContext,"store"|"workspace"|"engineAuthStatuses"> & { app: Parameters<typeof localMemoryFor>[0] };

export function transitionFingerprint(ctx:TransitionEvidenceContext&Partial<Pick<TransitionContext,"coordinationV3">>,projectId:string,agentId:string,activationId:string,mode: "evidence" | "claim_return" | "reservation" = "evidence"):string{
 const {app,store,workspace}=ctx,agent=store.getAgent(agentId),chat=agent&&store.getConversation(agent.conversationId),
  project=agent&&store.getChatContext(agent.conversationId),memory=localMemoryFor(app),session=store.resumeSessionState(agentId);
 const row=store.sqlite.prepare('SELECT payload_json,state,scope_key,kind FROM agent_activations WHERE id=? AND project_id=? AND agent_id=?').get(activationId,projectId,agentId) as {scope_key:string;kind:string}|undefined;
 let grant:unknown;try{grant=memory&&agent?memory.getGrant(agent.conversationId,chat?.branchId?'branches':'dev'):undefined;}catch{grant='unavailable';}
 let policies:unknown;try{const p=new CapabilityPolicyStore(store.sqlite),resolved=p.resolveForAgent(agentId);policies=resolved.layers.map(layer=>[layer.scopeKind,layer.scopeId,p.get(layer.scopeKind,layer.scopeId)??null]);}catch{policies='unavailable';}
 let contractEvidence:unknown;
 try{const packet=store.acceptedProviderSessionInput(agentId);
  contractEvidence=packet&&[packet.executionId,packet.promptHash,packet.systemPromptHash,typeof packet.exactSystemPrompt==='string'?createHash('sha256').update(packet.exactSystemPrompt).digest('hex'):null,packet.sourceManifest.schemaVersion===3?packet.sourceManifest.normalRuntimeContract:null];
 }catch{contractEvidence='saved_contract_unavailable';}
 const prefs=workspace.getPreferences();
 const currentTools=transitionToolContracts[ctx.opts?.managedBrowserPolicy?.mode === "off"?1:0]![memory?1:0]![computerUseToolEnabled(prefs, agent?.activeEngine) ? 1 : 0]![assistantToolsEnabled(prefs, agentId) ? 1 : 0]!;
 const recovery=store.sqlite.prepare('SELECT id,state,progress_json FROM provider_context_recovery_requests WHERE agent_id=? ORDER BY created_at DESC,id DESC LIMIT 1').get(agentId);
 const unsettled=row&&unsettledSettingsTransitionPredecessor(store.sqlite,projectId,agentId,row.scope_key,activationId);
 // Recheck held Requests now that settings handoff authorization also verifies recovered canceled turns.
 const settings=[
  agent&&[agent.id,agent.projectId,agent.conversationId,agent.managerAgentId,agent.role,agent.activeEngine,agent.model,agent.effort,agent.speed,agent.workingCopy,agent.presetSnapshot],
  project&&[project.id,project.hostPath,project.instructions,project.defaultEngine,project.defaultModel,project.defaultEffort],
  [prefs.globalInstructions,prefs.profile,prefs.engineDefaults,prefs.contextRolloverTokens,prefs.contextRolloverWindowFraction,prefs.claudeModelOptions,prefs.connectedToolApprovals],
  grant,policies];
 const fingerprint=[row?.kind==='human_message'?'settings-transition.direct-evidence.v2':row?.kind==='coordination_request'?'settings-transition.v6':'settings-transition.v3',currentTools,contractEvidence,mode==='claim_return' && row ? {...row,state:'pending'} : row,session,
  ...settings,recovery,store.stoppedProviderSessionBoundary(agentId),unsettled];
 if(unsettled&&agent&&session?.toolContractHash) {
  const auth=ctx.engineAuthStatuses?.snapshot(agent.activeEngine);
  fingerprint.push([auth?.state,auth?.authenticated,auth?.billingMode,Boolean(auth?.diagnosticFailure)],
   restoredSettingsInput(store,agent,session.sessionId,session.toolContractHash).map(item=>[item.rolloverId,item.activationId]));
 }
 // A persisted pre-fix hold gets one new admission check on startup. The
 // oldest eligible exact input stays ahead of later inputs through backoff.
 if(memory&&agent&&session&&row?.kind==='human_message'&&assistantMemoryRefreshInput(store,activationId,agentId,projectId,agent.conversationId)){
  const retirements=assistantMemoryRetirements(store,agentId,session.sessionId);
  if(retirements.length)fingerprint.push('assistant-memory-retirement-lineage-v1',retirements,
   oldestAssistantMemoryRefreshInput(store,agentId,projectId,agent.conversationId,agent.activeEngine));
 }
 // A newly drained interrupted session changes admission only for independent input.
 if(ctx.coordinationV3 && agent && row) {
  if(!session&&row.kind==='human_message'&&ctx.opts?.managedBrowserPolicy?.mode==='off'){
   const retired=retiredBrowserHistoryIds(store,ctx.coordinationV3,agentId,projectId,row.scope_key);
   if(!retired||retired.size)fingerprint.push('retired-browser-history',retired?[...retired].sort():null);
   const reserved=ctx.coordinationV3.contextRecovery.reconstructedBoundary(agentId,projectId,row.scope_key)
     ?.progress?.retiredBrowserReconstruction;
   if(reserved&&reserved.activationId!==activationId&&cancelledRetiredBrowserInput(store,ctx.coordinationV3,agent,reserved.activationId))
    fingerprint.push('retired-browser-unleased-cancellation',reserved.activationId);
  }
  const boundary=interruptedProviderSwitch({...ctx,coordinationV3:ctx.coordinationV3},agent,(row as {scope_key:string}).scope_key);
  // Only qualifying existing workflow holds need the new admission recheck.
  if(row.kind==='coordination_request' && session &&
     independentWorkflowRefreshProof(store,ctx.coordinationV3,activationId,session.sessionId))
   fingerprint.push('independent-workflow-refresh-v1');
  if(boundary && independentProviderSwitchInput(store,agent,activationId,boundary.resumesNative))
   fingerprint.push('interrupted-provider-boundary',boundary.sourceRunId,boundary.sourceFence);
  const historyRuns=new Set(ctx.coordinationV3.interruptedProviderSwitchSourceIds(agentId,projectId,row.scope_key));
  if(boundary)historyRuns.add(boundary.sourceRunId);
  if(historyRuns.size){
   const proof=uncertainSteeringHistoryIds(store,agentId,projectId,row.scope_key,[...historyRuns]);
   fingerprint.push('uncertain-steering-history',proof ? [...proof].sort() : null);
  } else if(session && store.acceptedProviderSessionHasUnresolvedSteering(agentId,session.sessionId)) {
   fingerprint.push('unresolved-steering-session');
  }
 }
 const evidenceHash=createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');
 // A stable settings pin can authorize a recheck after an independent turn
 // changed the accepted packet. The packet alone cannot authorize it.
 if(mode!=='reservation'||!agent||!project||grant==='unavailable'||policies==='unavailable')return evidenceHash;
 return evidenceHash+':'+createHash('sha256').update(JSON.stringify([currentTools,...settings])).digest('hex');
}
function contextIncidentKey(projectId:string,agentId:string,scope:string|undefined,session:string|undefined,run:string|undefined,fence:number|undefined):string {
 return `settings-transition:${createHash('sha256').update(JSON.stringify([projectId,agentId,scope,session,run,fence])).digest('hex')}`;
}
function transitionIncidentKey(ctx:TransitionContext,projectId:string,agentId:string,activationId:string):string {
 const scope=ctx.store.sqlite.prepare('SELECT scope_key FROM agent_activations WHERE id=? AND project_id=? AND agent_id=?').get(activationId,projectId,agentId) as {scope_key:string}|undefined;
 const recovery=ctx.coordinationV3.contextRecovery.active(agentId)??ctx.store.uncertainProviderContextRecoveryBoundary(agentId);
 const boundary=ctx.store.stoppedProviderSessionBoundary(agentId)??ctx.store.providerCommandContextBoundary(agentId)??ctx.store.acceptedProviderRecoveryBoundary(agentId);
 return contextIncidentKey(projectId,agentId,scope?.scope_key,recovery?.providerSessionId??boundary?.providerSessionId??ctx.store.resumeSessionState(agentId)?.sessionId,
  recovery?.sourceRunId??boundary?.executionId,recovery?.sourceFence??boundary?.fencingToken);
}
function transitionNotice(ctx:TransitionContext,projectId:string,agentId:string,activationId:string,reason:string,internal=false,evidencePending=false){
 const recovery=ctx.coordinationV3.contextRecovery.active(agentId);
 const uncertain=recovery??ctx.store.uncertainProviderContextRecoveryBoundary(agentId);
 if(uncertain) {
  const running=Boolean(ctx.contextRecoveryRunning?.(agentId));
  internal ||= running;
  // Every producer describes this same boundary, not its current admission pass.
  reason=running?'Restoring the session. Your messages are retained; earlier work is not repeated.'
    : 'Earlier work may have been interrupted. Your messages are retained. Open the Agent to review context recovery.';
 }
 const previous=ctx.workspace.findNotification(n=>n.agentId===agentId&&n.projectId===projectId&&n.status!=='resolved'&&!n.recoveredAt&&Boolean(n.workContext?.activationIds?.includes(activationId)),true);
 const boundaryKey=previous?.workContext?.traceId??transitionIncidentKey(ctx,projectId,agentId,activationId);
 const existing=ctx.workspace.notificationForWork({category:'coordination',projectId,workContext:{kind:'activation',recordId:activationId,traceId:boundaryKey,state:'blocked',occurredAt:''}})
  ??ctx.workspace.getNotificationByDedupeKey(`settings-transition:${activationId}`)
  ??ctx.workspace.getNotificationByDedupeKey(boundaryKey);

 const continuing=existing&&existing.status!=='resolved'&&!existing.recoveredAt;
 const agent=ctx.store.getAgent(agentId),chat=agent&&ctx.store.getConversation(agent.conversationId);
 const work=ctx.coordinationV3.activation(activationId,projectId)?.payload as {text?:unknown}|undefined;
 const source=ctx.store.sqlite.prepare(`SELECT coalesce(json_extract(m.payload_json,'$.communication.eventId'),m.id) AS event_id
  FROM activation_sources s JOIN runtime_communications m ON m.id=s.source_id WHERE s.activation_id=? AND s.source_kind='communication' LIMIT 1`).get(activationId) as {event_id:string}|undefined;
 const assignment=(continuing&&existing.workContext?.assignment?existing.workContext.assignment:source?ctx.store.getCommunicationEvent(projectId,source.event_id)?.text:typeof work?.text==='string'?work.text:undefined)?.replace(/\s+/gu,' ').trim().slice(0,220);
 const activationIds=[...new Set([...(existing&&(existing.status??'open')==='open'?existing.workContext?.activationIds??[existing.workContext?.recordId??activationId]:[]),activationId])];
 const notice=ctx.createOperationalNotification({dedupeKey:existing?.dedupeKey??boundaryKey,renewAfterRecovery:true,internal,category:'coordination',severity:internal?'info':'attention',
  title:`${agent?.title??'Agent'}${chat?.title?` · ${chat.title}`:''} · ${uncertain?'Cannot Respond Yet':'Context Needs Review'}`,body:reason.slice(0,1000),projectId,agentId,...(agent?.conversationId?{conversationId:agent.conversationId}:{}),
  ...(assignment?{contextPreview:assignment.slice(0,120)}:{}),
  workContext:{kind:'activation',recordId:continuing?existing.workContext?.recordId??activationId:activationId,activationIds,traceId:boundaryKey,state:evidencePending?'contract_evidence_pending':internal?'recovering':'blocked',occurredAt:continuing?existing.workContext?.occurredAt??new Date().toISOString():new Date().toISOString(),...(assignment?{assignment}:{})},
  action:{kind:'open_agent',targetId:agentId}});
 // Adopt old per-message notices into the same boundary incident without
 // declaring their work recovered or emitting another push.
 for(const id of activationIds){const old=ctx.workspace.getNotificationByDedupeKey(`settings-transition:${id}`);
  if(old&&old.id!==notice.id)ctx.workspace.classifyNotificationAsInternal(old.id);
 }
}
const repeatedClaimReturnReason =
 "Preparation repeatedly found that the saved context no longer matched current settings. The original work remains queued and will be checked again when its context or settings change.";

export function returnSettingsContractClaim(ctx: TransitionEvidenceContext & Pick<TransitionContext,"coordinationV3">, input: {
 projectId: string; agentId: string; runId: string; fencingToken: number; continuationWorkerId?: string;
}): boolean {
 const {store,coordinationV3}=ctx;
 return store.sqlite.transaction(()=>{
  const claim=store.sqlite.prepare(`SELECT 1 FROM scheduler_runs
   WHERE id=? AND agent_id=? AND project_id=? AND fencing_token=?
     AND status IN ('leased','running') AND (? IS NULL OR lease_owner=?)`)
   .get(input.runId,input.agentId,input.projectId,input.fencingToken,
    input.continuationWorkerId??null,input.continuationWorkerId??null);
  if(!claim)return false;
  const ids=coordinationV3.activationIdsAttachedToRun(input.runId,input.agentId);
  const branchHeld=branchAdmissionHoldsRun(store.sqlite,input.runId);
  if(input.continuationWorkerId===undefined)coordinationV3.deferUninjectedRun(input.runId,input.fencingToken);
  else coordinationV3.deferUnsubmittedContinuation(input.runId,input.fencingToken,input.continuationWorkerId);
  if(branchHeld)return true;
  for(const activationId of ids){
   const activation=coordinationV3.activation(activationId,input.projectId);
   if(!activation || activation.agentId!==input.agentId || !['pending','retry_pending'].includes(activation.state))continue;
   // Both return paths share a budget even if the prepared return changes pending to retry_pending.
   const fingerprint=transitionFingerprint(ctx,input.projectId,input.agentId,activationId,"claim_return");
   const prior=store.sqlite.prepare(`SELECT source_id FROM activation_sources
    WHERE activation_id=? AND source_kind='settings_transition_claim_returns'`).get(activationId) as {source_id:string}|undefined;
   const [previous,count]=prior?.source_id.split(':')??[];
   const attempts=previous===fingerprint?Number(count)+1:1;
   store.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_claim_returns'")
    .run(activationId);
   store.sqlite.prepare("INSERT INTO activation_sources VALUES (?,'settings_transition_claim_returns',?)")
    .run(activationId,`${fingerprint}:${attempts}`);
   if(attempts<3 || !coordinationV3.holdSettingsTransitionReservation({
    ...input,activationId,fingerprint:transitionFingerprint(ctx,input.projectId,input.agentId,activationId,"reservation"),
   }))continue;
   store.sqlite.prepare("UPDATE agent_activations SET last_delivery_error=? WHERE id=?").run(repeatedClaimReturnReason,activationId);
  }
  return true;
 })();
}

const incompatibleHandoffReason='context rollover handoff contract is incompatible; original accepted context retained';
const incompatibleHandoffSourceJoins=`
   JOIN agents owner ON owner.id=r.agent_id AND owner.project_id=r.project_id AND owner.deleted_at IS NULL
     AND owner.active_session_id=r.old_provider_session_id
     AND r.scope_key='conversation:'||owner.conversation_id
     AND r.provider_session_generation=owner.active_session_id
   JOIN scheduler_runs original ON original.id=r.source_run_id AND original.agent_id=r.agent_id
     AND original.project_id=r.project_id AND original.scope_key=r.scope_key
     AND original.status='completed' AND original.prompt_injection_state='injected'
     AND original.provider_session_id=owner.active_session_id`;

// A contract refusal before provider input is evidence about the handoff only.
// Past task outcomes remain untouched and cannot authorize a retry.
function releaseIncompatibleHandoffs(store: AgentStore): void {
 const db=store.sqlite;
 // Probe queued work first so idle checks never walk historical handoffs.
 if(!db.prepare(`SELECT 1 FROM agent_activations a
  WHERE a.state IN ('pending','retry_pending') AND a.kind='human_message' AND a.prompt_class='human'
    AND NOT ${branchAdmissionHoldActivationSql(db, 'a')}
    AND EXISTS(SELECT 1 FROM context_rollovers r ${incompatibleHandoffSourceJoins}
      WHERE r.agent_id=a.agent_id AND r.state='failed'
      AND r.project_id=a.project_id AND r.scope_key=a.scope_key AND instr(r.last_error,?)>0)
  LIMIT 1`).get(incompatibleHandoffReason))return;
 db.transaction(()=>{
  const held=db.prepare(`SELECT a.id,a.agent_id,r.id AS rollover_id
   FROM context_rollovers r
   ${incompatibleHandoffSourceJoins}
   JOIN provider_inputs packet ON packet.execution_id=original.id AND packet.agent_id=original.agent_id AND packet.project_id=original.project_id
   JOIN activation_sources link ON link.source_kind='context_rollover' AND link.source_id=r.id
   JOIN agent_activations handoff ON handoff.id=link.activation_id AND handoff.kind='context_rollover_handoff'
   JOIN agent_activations a ON a.agent_id=r.agent_id AND a.project_id=r.project_id AND a.scope_key=r.scope_key
   WHERE json_extract(packet.source_manifest_json,'$.normalRuntimeContract.contractHash')=owner.active_session_contract_hash
     AND json_extract(packet.source_manifest_json,'$.normalRuntimeContract.engineId')=owner.active_engine
     AND ${failedSettingsHandoffUnsubmittedSql('r')}
     AND instr(r.last_error,?)>0
     AND a.kind='human_message' AND a.prompt_class='human' AND ${transitionUnsubmittedActivationSql('a')}
     AND NOT ${branchAdmissionHoldActivationSql(db, 'a')}
     AND NOT EXISTS(SELECT 1 FROM activation_sources guard WHERE guard.activation_id=a.id
       AND guard.source_kind IN ('task_decision','reviewed_steering','context_rollover','context_rollover_recovery','branch_guidance',
         'task_decision_repair_wait','task_reply_repair_wait','settings_transition_hold'))
     AND NOT EXISTS(SELECT 1 FROM context_rollovers other WHERE other.agent_id=r.agent_id AND other.id<>r.id
       AND other.state IN ('requested','handoff_committed','session_retiring','continuation_ready','outcome_unknown'))
     AND NOT EXISTS(SELECT 1 FROM scheduler_runs running WHERE running.agent_id=r.agent_id AND running.status IN ('leased','running'))
     AND NOT EXISTS(SELECT 1 FROM agent_run_pauses pause WHERE pause.agent_id=r.agent_id AND pause.state IN ('paused','resume_requested'))
     AND NOT EXISTS(SELECT 1 FROM provider_context_recovery_requests recovery WHERE recovery.agent_id=r.agent_id AND recovery.state='unsupported_fenced')
   ORDER BY r.created_at DESC,r.id DESC`).all(incompatibleHandoffReason) as {id:string;agent_id:string;rollover_id:string}[];
  for(const item of held){
   const agent=store.getAgent(item.agent_id);
   if(!agent || !independentProviderSwitchInput(store,agent,item.id))continue;
   const marked=db.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
    SELECT ?,'incompatible_handoff_recovery',? WHERE NOT EXISTS(SELECT 1 FROM activation_sources
      WHERE activation_id=? AND source_kind='incompatible_handoff_recovery')`).run(item.id,item.rollover_id,item.id);
   if(!marked.changes)continue;
   db.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
    VALUES(?,'settings_transition_release',?),(?,'settings_transition_retry_pending','preflight')`)
    .run(item.id,item.rollover_id,item.id);
   db.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind IN ('settings_transition_reservation_wait','settings_transition_reservation_config')").run(item.id);
  }
 })();
}

// A prepared replacement which never entered the provider is safe to abandon
// only under the exact restored accepted contract. Its receipts remain history.
function restoredSettingsInput(store: AgentStore, agent: AgentDto, sessionId: string, contractHash: string) {
 return store.sqlite.prepare(`SELECT r.id AS rolloverId, original.id AS activationId, original.payload_json AS payload
   FROM context_rollovers r
   JOIN agents owner ON owner.id=r.agent_id AND owner.project_id=r.project_id
     AND owner.active_session_id=r.old_provider_session_id AND owner.active_session_contract_hash=?
   JOIN activation_sources link ON link.source_kind='context_rollover' AND link.source_id=r.id
   JOIN agent_activations handoff ON handoff.id=link.activation_id AND handoff.kind='context_rollover_handoff'
     AND handoff.agent_id=r.agent_id AND handoff.project_id=r.project_id AND handoff.scope_key=r.scope_key
   JOIN scheduler_run_activations submitted ON submitted.activation_id=handoff.id AND submitted.consumed_at IS NOT NULL
   JOIN scheduler_runs old_run ON old_run.id=submitted.run_id AND old_run.agent_id=r.agent_id
     AND old_run.project_id=r.project_id AND old_run.scope_key=r.scope_key AND old_run.provider_session_id=r.old_provider_session_id
   JOIN continuation_handoffs note ON note.id=r.handoff_event_id AND note.agent_id=r.agent_id AND note.source_execution_id=old_run.id
   JOIN agent_activations original ON original.id=json_extract(handoff.payload_json,'$.settingsTransition.activationId')
     AND original.agent_id=r.agent_id AND original.project_id=r.project_id AND original.scope_key=r.scope_key
   JOIN scheduler_runs replacement ON replacement.id=r.replacement_run_id AND replacement.agent_id=r.agent_id
     AND replacement.project_id=r.project_id AND replacement.scope_key=r.scope_key
   JOIN scheduler_run_activations attached ON attached.run_id=replacement.id AND attached.activation_id=r.continuation_activation_id
   JOIN agent_activations continuation ON continuation.id=attached.activation_id AND continuation.kind='context_rollover_continuation'
     AND json_extract(continuation.payload_json,'$.rolloverId')=r.id
   WHERE r.agent_id=? AND r.project_id=? AND r.scope_key=? AND r.provider_session_generation=?
     AND json_extract(handoff.payload_json,'$.settingsTransition.oldSessionId')=r.old_provider_session_id
     AND json_extract(handoff.payload_json,'$.settingsTransition.oldContractHash')=owner.active_session_contract_hash
     AND json_extract(handoff.payload_json,'$.settingsTransition.sourceRunId')=r.source_run_id
     AND r.state IN ('failed','outcome_unknown') AND r.terminal_at IS NOT NULL AND r.replacement_input_committed_at IS NOT NULL
     AND r.replacement_session_id IS NULL AND r.replacement_session_at IS NULL AND r.replacement_verified_at IS NULL
     AND old_run.status='completed' AND old_run.prompt_injection_state='injected' AND old_run.fencing_token<replacement.fencing_token
     AND replacement.status IN ('failed','cancelled','outcome_unknown') AND replacement.terminal_at IS NOT NULL
     AND replacement.prompt_injection_state='not_injected' AND replacement.provider_session_id IS NULL AND attached.consumed_at IS NULL
     AND NOT ${runExitUnprovenSql('replacement.id','replacement.prompt_injection_state')}
     AND NOT EXISTS(SELECT 1 FROM scheduler_prompt_injections i WHERE i.run_id=replacement.id
       AND (i.state NOT IN ('pending','cancelled') OR i.submitted_at IS NOT NULL OR i.acknowledged_at IS NOT NULL OR i.provider_turn_id IS NOT NULL))
     AND NOT EXISTS(SELECT 1 FROM events accepted WHERE accepted.agent_id=r.agent_id
       AND accepted.type IN ('session_snapshot','context_rollover_session_accepted')
       AND (json_extract(accepted.payload_json,'$.executionId')=replacement.id OR json_extract(accepted.payload_json,'$.rolloverId')=r.id))
     AND NOT EXISTS(SELECT 1 FROM scheduler_runs other WHERE other.agent_id=r.agent_id
       AND (other.status IN ('leased','running') OR other.fencing_token>old_run.fencing_token AND other.prompt_injection_state<>'not_injected'))
     AND NOT EXISTS(SELECT 1 FROM provider_operation_outbox operation JOIN scheduler_runs owner_run ON owner_run.id=operation.run_id
       WHERE owner_run.agent_id=r.agent_id AND operation.state<>'completed')
     AND original.kind='human_message' AND ${transitionUnsubmittedActivationSql('original')}
     AND NOT EXISTS(SELECT 1 FROM activation_sources guard WHERE guard.activation_id=original.id
       AND guard.source_kind IN ('task_decision','task_decision_repair_wait','task_reply_repair_wait','reviewed_steering','settings_transition_hold'))
   LIMIT 2`).all(contractHash,agent.id,agent.projectId,`conversation:${agent.conversationId}`,sessionId) as
   {rolloverId:string;activationId:string;payload:string}[];
}

// TEMP triggers belong to the SQLite connection, which can outlive an AgentStore wrapper.
const transitionWakes = new WeakMap<AgentStore["sqlite"], ContextTransitionWake>();
export function pollSettingsTransitionReservations(ctx: TransitionContext): void {
 const db = ctx.store.sqlite;
 let wake = transitionWakes.get(db);
 if (!wake) {
  wake = new ContextTransitionWake(db);
  transitionWakes.set(db, wake);
 }
 const pass = wake.take(ctx.workspace.getPreferences(), performance.now());
 if (pass) reconcileSettingsTransitionReservations(ctx, pass);
}

/** Fingerprints release only an admission recheck, never a notification. */
export function reconcileSettingsTransitionReservations(ctx:TransitionContext, pass?: NonNullable<ReturnType<ContextTransitionWake['take']>>){
 if (!pass || pass.maintenance) releaseIncompatibleHandoffs(ctx.store);
 const rows=ctx.store.sqlite.prepare(`SELECT DISTINCT a.id,a.project_id,a.agent_id,a.state,a.last_delivery_error,
    owner.conversation_id AS chat_id, chat.branch_id
  FROM activation_sources held JOIN agent_activations a ON a.id=held.activation_id
  LEFT JOIN agents owner ON owner.id=a.agent_id AND owner.project_id=a.project_id
  LEFT JOIN conversations chat ON chat.id=owner.conversation_id AND chat.project_id=a.project_id
  WHERE held.source_kind='settings_transition_reservation_wait'
    AND a.state IN ('pending','retry_pending','attached','outcome_unknown','cancelled')
    AND NOT ${branchAdmissionHoldActivationSql(ctx.store.sqlite, 'a')}
  ORDER BY a.id`).all() as Array<{id:string;project_id:string;agent_id:string;state:string;last_delivery_error:string|null;chat_id:string|null;branch_id:string|null}>;
 for(const row of pass ? pass.select(rows) : rows)try{
  const old=ctx.workspace.getNotificationByDedupeKey(`settings-transition:${row.id}`);
  if(old&&old.status!=='resolved'&&!old.workContext?.activationIds)transitionNotice(ctx,row.project_id,row.agent_id,row.id,old.body);
  // The notification pass still settles cancelled work. Its reservation has nothing to recheck.
  if(row.state==='cancelled')continue;
  const stillHeld=ctx.coordinationV3.settingsTransitionReservationHeld({
   projectId:row.project_id,agentId:row.agent_id,activationId:row.id,fingerprint:transitionFingerprint(ctx,row.project_id,row.agent_id,row.id,"reservation"),
  });
  if(row.last_delivery_error===repeatedClaimReturnReason){
   if(stillHeld){
    const incident=ctx.workspace.getNotificationByDedupeKey(transitionIncidentKey(ctx,row.project_id,row.agent_id,row.id));
    if(!incident || incident.status==='resolved' || incident.recoveredAt ||
       !incident.workContext?.activationIds?.includes(row.id))
     transitionNotice(ctx,row.project_id,row.agent_id,row.id,repeatedClaimReturnReason);
   }else ctx.store.sqlite.prepare("UPDATE agent_activations SET last_delivery_error=NULL WHERE id=? AND last_delivery_error=?")
    .run(row.id,repeatedClaimReturnReason);
  }
 }catch{/* A failed recheck never clears the existing hold. */}
 if (pass && !pass.maintenance) return;
 const terminal=ctx.store.sqlite.prepare(`SELECT DISTINCT a.id,a.project_id,a.agent_id FROM context_rollovers r
  JOIN activation_sources src ON src.source_kind='context_rollover' AND src.source_id=r.id
  JOIN agent_activations handoff ON handoff.id=src.activation_id AND handoff.kind='context_rollover_handoff'
  JOIN agent_activations a ON a.id=json_extract(handoff.payload_json,'$.settingsTransition.activationId')
  WHERE r.state IN ('failed','outcome_unknown') AND a.state IN ('pending','retry_pending') AND NOT EXISTS
   (SELECT 1 FROM activation_sources released WHERE released.activation_id=a.id AND released.source_kind='settings_transition_release' AND released.source_id=r.id)`).all() as Array<{id:string;project_id:string;agent_id:string}>;
 for(const row of terminal)try{transitionNotice(ctx,row.project_id,row.agent_id,row.id,
  'The context handoff did not finish or its result is unknown. The original work remains queued. Review Context recovery before retrying; the handoff will not be replayed automatically.');}catch{/* The durable hold remains in place. */}
 const maintenance=ctx.store.sqlite.prepare(`SELECT a.id,a.project_id,a.agent_id FROM agent_activations a
  JOIN provider_context_recovery_requests recovery ON recovery.agent_id=a.agent_id AND recovery.project_id=a.project_id
    AND recovery.scope_key=a.scope_key AND recovery.state='unsupported_fenced'
  WHERE a.kind='human_message' AND a.state IN ('pending','retry_pending')`).all() as Array<{id:string;project_id:string;agent_id:string}>;
 for(const row of maintenance)try{transitionNotice(ctx,row.project_id,row.agent_id,row.id,'');}catch{/* A read failure never clears retained work. */}
 ctx.workspace.forEachNotification(notice=>{
  if(!notice.dedupeKey?.startsWith('settings-transition:')||notice.status==='resolved'||notice.recoveredAt||!notice.projectId||!notice.agentId)return;
  const ids=notice.workContext?.activationIds??[notice.dedupeKey.slice('settings-transition:'.length)];
  let recovered=true,recovering=true,requiresAction=false;
  for(const id of ids){
   const activation=ctx.coordinationV3.activation(id,notice.projectId);
   if(!activation||['consumed','cancelled'].includes(activation.state))continue;
   const held=ctx.store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind IN ('settings_transition_reservation_wait','settings_transition_hold','task_decision_repair_wait','task_reply_repair_wait')").get(id);
   const owner=ctx.coordinationV3.activeContextRollover(notice.agentId);
   const source=owner&&ctx.store.sqlite.prepare('SELECT fencing_token FROM scheduler_runs WHERE id=? AND agent_id=? AND project_id=? AND scope_key=?').get(owner.sourceRunId,notice.agentId,notice.projectId,owner.scopeKey) as {fencing_token:number}|undefined;
   const owned=owner&&source&&notice.workContext?.traceId===contextIncidentKey(notice.projectId,notice.agentId,owner.scopeKey,owner.oldProviderSessionId,owner.sourceRunId,source.fencing_token);
   const admitted=activation.state==='attached'&&!held&&!owner&&!ctx.coordinationV3.contextRecovery.active(notice.agentId)&&!ctx.store.uncertainProviderContextRecoveryBoundary(notice.agentId)&&ctx.store.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations attached JOIN scheduler_runs r ON r.id=attached.run_id
    WHERE attached.activation_id=? AND r.agent_id=? AND r.project_id=? AND r.prompt_injection_state='injected' AND r.started_at IS NOT NULL AND r.status IN ('leased','running','completed')`).get(id,notice.agentId,notice.projectId);
   if(admitted)continue;
   recovered=false;
   const explicitHold=ctx.coordinationV3.contextRecovery.active(notice.agentId)||ctx.store.uncertainProviderContextRecoveryBoundary(notice.agentId);
   if(held&&notice.workContext?.state!=='contract_evidence_pending'||explicitHold)requiresAction=true;
   if(held||!owned||explicitHold)recovering=false;
  }
  if(recovered)ctx.resolveOperationalNotification(notice.dedupeKey,true);
  else if(recovering)transitionNotice(ctx,notice.projectId,notice.agentId,ids[0]!,notice.body,true);
  else if(notice.heldContextRequestId||(requiresAction&&notice.kind==='information'))transitionNotice(ctx,notice.projectId,notice.agentId,ids[0]!,
   'The queued work still has a context or access hold. Review Context recovery and the Agent’s activity before continuing; earlier uncertain effects will not be replayed.');
 },true);
}

export function hasKnownRetainedMemory(store:AgentStore,agentId:string,originId:string,sourceId:string,sessionId:string):boolean{
 return Boolean(store.sqlite.prepare(`WITH RECURSIVE lineage(origin_id,source_id,session_id) AS (
      VALUES(?,?,?)
      UNION
      SELECT json_extract(h.payload_json,'$.settingsTransition.authorizationOriginRunId'),r.source_run_id,r.old_provider_session_id
      FROM lineage l JOIN context_rollovers r ON r.agent_id=? AND r.replacement_run_id=l.origin_id
        AND r.replacement_session_id=l.session_id AND r.state='completed' AND r.completion_reason='replacement_verified'
      JOIN activation_sources x ON x.source_kind='context_rollover' AND x.source_id=r.id
      JOIN agent_activations h ON h.id=x.activation_id AND h.kind='context_rollover_handoff'
      WHERE json_extract(h.payload_json,'$.settingsTransition.sourceRunId')=r.source_run_id
        AND json_extract(h.payload_json,'$.settingsTransition.oldSessionId')=r.old_provider_session_id
        AND json_type(h.payload_json,'$.settingsTransition.authorizationOriginRunId')='text'
     )
     SELECT 1 FROM lineage l JOIN scheduler_runs first ON first.id=l.origin_id AND first.agent_id=?
      JOIN scheduler_runs last ON last.id=l.source_id AND last.agent_id=first.agent_id AND last.scope_key=first.scope_key
      JOIN scheduler_runs r ON r.agent_id=first.agent_id AND r.scope_key=first.scope_key AND r.fencing_token BETWEEN first.fencing_token AND last.fencing_token
      JOIN memory_exposure_sources e ON e.run_id=r.id
     UNION
     SELECT 1 FROM lineage l JOIN scheduler_runs current ON current.id=l.origin_id AND current.agent_id=?
      JOIN context_rollovers parent ON parent.agent_id=current.agent_id AND parent.replacement_run_id=current.id
        AND parent.replacement_session_id=l.session_id AND parent.state='completed'
      JOIN scheduler_runs older ON older.agent_id=current.agent_id AND older.scope_key=current.scope_key AND older.fencing_token<current.fencing_token
      JOIN memory_exposure_sources e ON e.run_id=older.id
     UNION
     SELECT 1 FROM lineage l JOIN scheduler_runs first ON first.id=l.origin_id AND first.agent_id=?
      JOIN scheduler_runs last ON last.id=l.source_id AND last.agent_id=first.agent_id AND last.scope_key=first.scope_key
      JOIN scheduler_runs r ON r.agent_id=first.agent_id AND r.scope_key=first.scope_key AND r.fencing_token BETWEEN first.fencing_token AND last.fencing_token
      JOIN memory_exposure_runs e ON e.run_id=r.id WHERE e.pending<>0 OR e.uncertain<>0 OR e.unverified<>0
     UNION
     SELECT 1 FROM lineage l JOIN scheduler_runs current ON current.id=l.origin_id AND current.agent_id=?
      JOIN context_rollovers parent ON parent.agent_id=current.agent_id AND parent.replacement_run_id=current.id
        AND parent.replacement_session_id=l.session_id AND parent.state='completed'
      JOIN scheduler_runs older ON older.agent_id=current.agent_id AND older.scope_key=current.scope_key AND older.fencing_token<current.fencing_token
      JOIN memory_exposure_runs e ON e.run_id=older.id WHERE e.pending<>0 OR e.uncertain<>0 OR e.unverified<>0
     LIMIT 1`)
      .get(originId,sourceId,sessionId,agentId,agentId,agentId,agentId,agentId));
}

export function ownsPendingWorkflowRequest(store: AgentStore, activationId: string, conversationId: string): boolean {
 return Boolean(store.sqlite.prepare(`SELECT 1 FROM agent_activations activation
   JOIN activation_sources source ON source.activation_id=activation.id AND source.source_kind='request'
   JOIN coordination_requests request ON request.id=source.source_id
   JOIN branch_attempts attempt ON attempt.request_id=request.id
   JOIN branch_step_executions step ON step.id=attempt.step_execution_id
   JOIN branch_executions execution ON execution.id=step.execution_id
   WHERE activation.id=? AND activation.kind='coordination_request' AND request.state='open'
     AND request.recipient_agent_id=activation.agent_id AND request.project_id=activation.project_id
     AND request.conversation_id=? AND attempt.state='waiting' AND attempt.cancel_requested=0
     AND step.state='waiting' AND execution.state IN ('running','waiting') AND execution.cancel_requested=0`)
  .get(activationId,conversationId));
}

/** Reserve a real old-session handoff before eligible pending work is leased.
 * This only attempts a transition when the accepted policy and owner can be
 * checked against current state; all other admission paths keep their existing
 * behavior. requestContextRollover rechecks the source and queue transactionally. */
export async function requestSettingsTransition(input: {
  app:PonderosaServer; opts:CreateServerOptions; store:AgentStore; coordinationV3:CoordinationV3Store;
  assets:AssetStore;
  workspace:WorkspaceStore; engines:ReadonlyMap<string,EngineRegistration>; engineAuthStatuses:EngineAuthStatusCache;
  cachedModelOptions:(adapter:Adapter,projectId?:string)=>ModelOption[]|undefined;
  excludedAgentIds:readonly string[];
  candidate:{activationId:string;agentId:string;projectId:string;scopeKey:string}|undefined;
  createOperationalNotification:TransitionNotices['createOperationalNotification'];resolveOperationalNotification:TransitionNotices['resolveOperationalNotification'];
}):Promise<boolean> {
 const {app,opts,store,coordinationV3,workspace,engines,engineAuthStatuses,cachedModelOptions,excludedAgentIds,candidate}=input;
 if(!candidate)return true;
 const managedBrowserOff = opts.managedBrowserPolicy?.mode === "off";
 const pending=store.sqlite.prepare(`SELECT id,agent_id AS agentId,project_id AS projectId,kind
  FROM agent_activations WHERE id=? AND project_id=? AND agent_id=? AND scope_key=?
   AND state IN ('pending','retry_pending')`).get(candidate.activationId,candidate.projectId,candidate.agentId,candidate.scopeKey) as {id:string;agentId:string;projectId:string;kind:string}|undefined;
 if(!pending)return true;
 const ordinaryAdmission=pending.kind==='human_message'||pending.kind==='coordination_request';
 const candidateAgent=store.getAgent(pending.agentId);
 // This exact informational answer was recovered from a drained process.
 // Dispatch forces a fresh session; the uncertain old session is never resumed.
 if(candidateAgent && candidate.scopeKey===`conversation:${candidateAgent.conversationId}` &&
    !coordinationV3.activeContextRollover(pending.agentId) && !coordinationV3.contextRecovery.active(pending.agentId) &&
    store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='decision_ack_recovery'").get(pending.id)) return true;
 const interrupted=candidateAgent && interruptedProviderSwitch(input,candidateAgent,candidate.scopeKey);
 const selectedAdapter=candidateAgent && engines.get(candidateAgent.activeEngine)?.adapter;
 const nativeAdapter=selectedAdapter && [CodexAdapter.prototype,ClaudeAdapter.prototype].includes(Object.getPrototypeOf(selectedAdapter)) &&
  !Object.hasOwn(selectedAdapter,'openSession');
 const interruptedOutcome=interrupted && store.sqlite.prepare("SELECT status FROM scheduler_runs WHERE id=?")
  .get(interrupted.sourceRunId) as {status:string}|undefined;
 // An acknowledged but interrupted Run can use the existing fresh-generation
 // path even when its adapter cannot prove native continuity. Keep measured
 // Stop maintenance for cancelled Runs.
 const providerSwitch=interrupted?.resumesNative && !interrupted.unknownSteer && !nativeAdapter && interruptedOutcome?.status!=='outcome_unknown'
  ? undefined : interrupted;
 const historicalSources=new Set(coordinationV3.interruptedProviderSwitchSourceIds(pending.agentId,pending.projectId,candidate.scopeKey));
 const uncertain=candidateAgent && store.uncertainProviderContextRecoveryBoundary(candidateAgent.id);
 if(uncertain?.scopeKey===candidate.scopeKey && uncertain.projectId===pending.projectId) historicalSources.add(uncertain.sourceRunId);
 const historicalWork=coordinationV3.wakesInterruptedProviderWork(pending.id,historicalSources);
 // Same-Chat wakes must pass the same retained contract check before leasing.
 const checkQueuedContract=Boolean(nativeAdapter&&candidateAgent&&store.resumeSessionState(pending.agentId)&&
   candidate.scopeKey===`conversation:${candidateAgent.conversationId}`&&
   !pending.kind.startsWith('context_rollover_')&&!coordinationV3.activeContextRollover(pending.agentId)&&
   !store.sqlite.prepare('SELECT 1 FROM agent_pause_recoveries WHERE activation_id=?').get(pending.id)&&
   !store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='reviewed_steering'").get(pending.id));
 if(!ordinaryAdmission&&!providerSwitch&&!historicalWork&&!checkQueuedContract)return true;
 let shouldHold=false;
 const localHolds=unrecordedHolds.get(coordinationV3)??new Map<string,string>();unrecordedHolds.set(coordinationV3,localHolds);
 let currentFingerprint:string;
 try{currentFingerprint=transitionFingerprint(input,pending.projectId,pending.agentId,pending.id);}catch{currentFingerprint='unavailable';}
 const priorLocalHold=localHolds.get(pending.id);
 if(priorLocalHold===currentFingerprint)return false;
 if(priorLocalHold)localHolds.delete(pending.id);
 const hold=(reason:string,internal=false):boolean=>{
  try{const fingerprint=transitionFingerprint(input,pending.projectId,pending.agentId,pending.id,"reservation");
   const held=coordinationV3.holdSettingsTransitionReservation({projectId:pending.projectId,agentId:pending.agentId,activationId:pending.id,fingerprint})||
    coordinationV3.holdUncertainSettingsTransitionReservation({projectId:pending.projectId,agentId:pending.agentId,activationId:pending.id,scopeKey:candidate.scopeKey,fingerprint});
   if(held){localHolds.delete(pending.id);if(internal)app.log.info({agentId:pending.agentId,activationId:pending.id,condition:'contract_evidence_pending'},reason);try{transitionNotice(input,pending.projectId,pending.agentId,pending.id,reason,internal,internal);}catch{app.log.error({activationId:pending.id},'Context-review notice could not be recorded; the durable hold remains.');}}
   else localHolds.set(pending.id,fingerprint.split(':')[0]!);
  }catch{localHolds.set(pending.id,currentFingerprint);app.log.error({activationId:pending.id},'Context hold could not be recorded; this work remains blocked locally.');}
  return false;
 };
  try{
   const row=store.sqlite.prepare(`SELECT a.scope_key,a.payload_json FROM agent_activations a WHERE a.id=? AND a.agent_id=? AND a.state IN ('pending','retry_pending') AND a.available_at<=? AND NOT EXISTS (SELECT 1 FROM activation_sources held WHERE held.activation_id=a.id AND held.source_kind IN ('task_decision_repair_wait','task_reply_repair_wait','branch_schedule_update','settings_transition_hold')) AND NOT EXISTS (SELECT 1 FROM activation_outbox audit WHERE audit.activation_id=a.id AND audit.event_kind='communication_revision' AND audit.processed_at IS NULL)`).get(pending.id,pending.agentId,new Date().toISOString()) as {scope_key:string;payload_json:string}|undefined;
   const payload=row?JSON.parse(row.payload_json) as {dispatch?:{engine?:unknown;model?:unknown;effort?:unknown;speed?:unknown}}:undefined;
   const dispatch=payload?.dispatch,agent=candidateAgent,project=agent&&store.getChatContext(agent.conversationId);
   let queuedPacket:ReturnType<AgentStore['acceptedProviderSessionInput']>;
   if(checkQueuedContract&&row&&agent&&(typeof dispatch?.engine!=='string'||dispatch.engine===agent.activeEngine)){
    try{queuedPacket=store.acceptedProviderSessionInput(agent.id);}
    catch(cause){return hold(freshFailureDiagnostic(cause,'Saved context evidence is unavailable; Ponderosa retains the original work.'),true);}
   }
   const queuedContract=queuedPacket?.sourceManifest.schemaVersion===3?queuedPacket.sourceManifest.normalRuntimeContract:undefined;
   const queuedModel=queuedContract?.model&&agent&&project&&selectedAdapter&&
     queuedContract.engineId===agent.activeEngine&&queuedContract.workingCopyId===agent.workingCopy.id&&
     queuedContract.cwd===agent.workingCopy.rootPath
      ? settingsTransitionTarget(agent,project,selectedAdapter,workspace.getPreferences(),
          cachedModelOptions(selectedAdapter,project.id),dispatch).targetModel : undefined;
   const queuedModelChanged=Boolean(queuedModel&&queuedModel!==queuedContract?.model);
   shouldHold=queuedModelChanged;
   if(historicalWork)
    return hold('An earlier provider Run has an uncertain outcome. Its task remains in history without automatic replay.',true);
   if(row&&!coordinationV3.settingsTransitionUnsubmittedActivation({projectId:pending.projectId,agentId:pending.agentId,activationId:pending.id,scopeKey:row.scope_key}))
    return hold('The earlier delivery attempt cannot be proven unsubmitted. The original work remains queued for review.');
   if(agent && historicalSources.size && typeof dispatch?.engine==='string' && dispatch.engine!==agent.activeEngine &&
      store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_retry_pending'").get(pending.id) &&
      [...historicalSources].some(id=>store.getLatestRun(agent.id,id)?.engine===dispatch.engine))
    return hold('The saved instruction is pinned to the previous provider and remains held for review.');
   if(providerSwitch?.resumesNative && !ordinaryAdmission &&
      store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='reviewed_steering'").get(pending.id)) return true;
   if(providerSwitch && (!agent||row?.scope_key!==providerSwitch.scopeKey||!independentProviderSwitchInput(store,agent,pending.id,providerSwitch.resumesNative)))
    return hold('The selected provider is waiting for an independent instruction. Earlier work remains in history.',true);
   store.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='interrupted_provider_switch' AND source_id IS NOT ?")
    .run(pending.id,providerSwitch?.sourceRunId??null);
   const accepted=agent&&store.resumeSessionState(agent.id);
   if(agent&&!accepted&&unfinishedAssistantMemoryRetirement(store,agent.id,pending.projectId))
    return hold('The saved provider session for the memory retirement is unavailable. The original work remains queued for review.');
   const stopped=agent&&store.stoppedProviderSessionBoundary(agent.id);
   const stoppedUsage=stopped&&store.acceptedProviderSessionContextUsage(agent!.id);
   const steeringSourceRuns=[...historicalSources,...(providerSwitch ? [providerSwitch.sourceRunId] : [])];
   if(!uncertainSteeringHistoryIds(store,pending.agentId,pending.projectId,candidate.scopeKey,steeringSourceRuns))
    return hold('Earlier steering has incomplete source proof. The new instruction remains queued until its history can be separated safely.',true);
   if (agent && row && !accepted) {
    if(!retiredBrowserHistoryIds(store,coordinationV3,agent.id,agent.projectId,row.scope_key))
     return hold('Retired browser context has incomplete input proof. The new instruction remains queued for review.',true);
    const reconstruction=coordinationV3.contextRecovery.reconstructedBoundary(agent.id,agent.projectId,row.scope_key);
    const reserved=reconstruction?.progress?.retiredBrowserReconstruction;
    if(reserved){
     if(!managedBrowserOff||!nativeAdapter||!independentProviderSwitchInput(store,agent,pending.id)||
        (reserved.activationId!==pending.id&&!cancelledRetiredBrowserInput(store,coordinationV3,agent,reserved.activationId)))
      return hold('Browser retirement is waiting for an independently saved instruction with exact recovery evidence. This work remains queued.');
     store.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
      VALUES(?,'settings_transition_retry_pending','preflight')`).run(pending.id);
    }
   }

   if (managedBrowserOff && nativeAdapter && uncertain && row && agent?.activeEngine==='codex' &&
       pending.kind==='human_message' && independentProviderSwitchInput(store,agent,pending.id)) {
    const saved=store.acceptedProviderSessionInput(agent.id,true);
    const contract=saved?.sourceManifest.schemaVersion===3?saved.sourceManifest.normalRuntimeContract:undefined;
    if (contract && Array.isArray(contract.dynamicTools) && runtimeToolsRequireManagedBrowser(contract.dynamicTools)) {
     if(!retiredBrowserHistoryIds(store,coordinationV3,agent.id,agent.projectId,row.scope_key,uncertain))
      return hold('Retired browser context has incomplete input proof. The new instruction remains queued for review.',true);
     if (!coordinationV3.contextRecovery.active(agent.id)) coordinationV3.contextRecovery.requestMaintenance(uncertain);
     return hold('The saved browser contract requires canonical recovery. Earlier provider effects remain held for review.');
    }
   }
   if(providerSwitch) {
    // This input needs its own recheck and must not carry a coalesced callback
    // or activation from the generation being left behind.
    store.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
      VALUES(?,'settings_transition_retry_pending','preflight'),(?,'interrupted_provider_switch',?)`)
      .run(pending.id,pending.id,providerSwitch.sourceRunId);
    return true;
   }
   if(row&&agent&&nativeAdapter&&independentProviderSwitchInput(store,agent,pending.id)&&store.sqlite.prepare(
    "SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='incompatible_handoff_recovery'").get(pending.id))return true;
   if(agent&&row&&unsettledSettingsTransitionPredecessor(store.sqlite,pending.projectId,pending.agentId,row.scope_key,pending.id)){
    shouldHold=true;
    if(nativeAdapter&&selectedAdapter&&project&&accepted&&queuedPacket?.exactSystemPrompt&&queuedContract?.observedBillingMode&&
      !stopped&&!uncertain&&!coordinationV3.contextRecovery.active(agent.id)&&!coordinationV3.activeContextRollover(agent.id)&&
      !workspace.listDecisions({projectId:agent.projectId,agentId:agent.id,status:'pending'}).length&&
      queuedContract.contractHash===accepted.toolContractHash&&queuedContract.workingCopyId===agent.workingCopy.id&&
      agent.workingCopy.state==='ready'&&queuedContract.cwd===agent.workingCopy.rootPath&&queuedContract.engineId===agent.activeEngine) {
     const candidates=restoredSettingsInput(store,agent,accepted.sessionId,queuedContract.contractHash);
     const original=candidates.length===1?candidates[0]:undefined;
     if(original && independentProviderSwitchInput(store,agent,original.activationId)) {
      const prefs=workspace.getPreferences(),policy=new CapabilityPolicyStore(store.sqlite).resolveForAgent(agent.id);
      const restrictions=runtimeRestrictions(policy,agent.activeEngine);
      const approvals=effectiveConnectedToolApprovals(agent.activeEngine,prefs.connectedToolApprovals,restrictions);
      const tools=filterRuntimeToolsForCapabilities([...providerDynamicTools(Boolean(opts.localMemory),
        computerUseToolEnabled(prefs,agent.activeEngine),assistantToolsEnabled(prefs,agent.id),managedBrowserOff),PONDEROSA_HISTORY_TOOL],policy);
      const restored=settingsTransitionTarget(agent,project,selectedAdapter,prefs,cachedModelOptions(selectedAdapter,project.id),
        (JSON.parse(original.payload) as {dispatch?:TransitionDispatch}).dispatch);
      const engine=engines.get(agent.activeEngine);
      if(engine?.authStatus&&engineAuthStatuses.snapshot(agent.activeEngine).state==='unknown') {
       await engineAuthStatuses.read(agent.activeEngine,engine.authStatus);
       if(currentFingerprint!==transitionFingerprint(input,pending.projectId,pending.agentId,pending.id))return false;
      }
      const auth=engineAuthStatuses.snapshot(agent.activeEngine);
      const authCurrent=engineAuthStatuses.captureAuthentication(agent.activeEngine);
      const promptHash=createHash('sha256').update(queuedPacket.exactSystemPrompt).digest('hex');
      const toolHash=effectiveProviderToolHash(providerToolContractHash(tools,communicationV3SessionPrompt(managedBrowserOff)),
        Boolean(policy.restrictedCapabilityIds.length),restrictions,approvals);
      const memory=localMemoryFor(app),source=store.providerCommandContextBoundary(agent.id);
      const origin=store.providerSessionOriginRunId(agent.id,accepted.sessionId);
      const memoryCurrent=source&&origin&&source.providerSessionId===accepted.sessionId&&
        (memory ? await memory.retainedMemoryExposureStatus(agent.id,agent.conversationId,accepted.sessionId,origin,source.executionId)==='valid'
          : !opts.localMemory&&!hasKnownRetainedMemory(store,agent.id,origin,source.executionId,accepted.sessionId));
      if(memoryCurrent&&auth.state==='known'&&auth.authenticated&&!auth.diagnosticFailure&&auth.billingMode===queuedContract.observedBillingMode&&
        restored.targetModel===queuedContract.model&&restored.targetEffort===queuedContract.effort&&restored.targetSpeed===(queuedContract.speed??'standard')&&
        promptHash===queuedPacket.systemPromptHash&&settingsHandoffContractHash(queuedContract,toolHash,promptHash,row.scope_key,
          queuedContract.contractHash)===queuedContract.contractHash&&
        runtimePromptCompatibilityHash(await transitionSystemPrompt(agent,project,prefs,opts))===runtimePromptCompatibilityHash(queuedPacket.exactSystemPrompt)&&
        authCurrent()&&currentFingerprint===transitionFingerprint(input,pending.projectId,pending.agentId,pending.id)&&
        stableJson(restoredSettingsInput(store,agent,accepted.sessionId,queuedContract.contractHash))===stableJson(candidates)) {
       store.sqlite.transaction(()=>{
        store.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
          VALUES(?,'settings_transition_release',?),(?,'restored_settings_unsubmitted',?),(?,'settings_transition_retry_pending','preflight')`)
          .run(original.activationId,original.rolloverId,original.activationId,original.rolloverId,original.activationId);
       })();
       // Re-select with the original, older human input now eligible.
       return false;
      }
     }
    }
    return hold('An earlier session handoff still needs cleanup or review. Open the Agent to check Context recovery.');
   }
   if(stopped&&row){
    if(!stopped.cleanupConfirmed)return hold('The earlier task stays stopped while its exact input or cleanup requires review. The new instruction remains queued; no provider input was sent.');
    if(row.scope_key!==stopped.scopeKey)return hold('The new instruction changes scope from the stopped context. Its earlier work is preserved; review the context before continuing.');
    if(!stoppedUsage||coordinationV3.contextRecovery.active(agent!.id))return hold('The earlier task stays stopped. Use Context recovery to preserve its native context for this new queued instruction; earlier effects will not be replayed.');
   }
   const recovered=agent&&store.acceptedProviderRecoveryBoundary(agent.id);
   if(agent&&row&&!stopped&&(coordinationV3.contextRecovery.active(agent.id)||uncertain||
      !recovered&&store.acceptedProviderSessionHasUnresolvedSteering(agent.id)))
    return hold('Earlier provider input or effects remain unconfirmed. Use Context recovery; this new instruction stays queued without replaying the original work.');
   const boundary=agent&&(store.providerCommandContextBoundary(agent.id)??recovered);
   // Only the existing accepted measurement after explicit hold dismissal may
   // expose a formerly interrupted packet here; this is not ordinary resume permission.
   let packet:ReturnType<AgentStore['acceptedProviderSessionInput']>;
   try{packet=queuedPacket??(agent?(store.acceptedProviderSessionInput(agent.id)??(recovered?store.acceptedProviderSessionInput(agent.id,true):undefined)):undefined);void packet?.exactSystemPrompt;}
   catch(cause){return hold(freshFailureDiagnostic(cause,'Saved context evidence is unavailable; Ponderosa retains the original work.'),true);}
   const contract=packet?.sourceManifest.schemaVersion===3?packet.sourceManifest.normalRuntimeContract:undefined;
   const retirements=agent&&accepted?assistantMemoryRetirements(store,agent.id,accepted.sessionId):[];
   if(retirements.length){
    shouldHold=true;
    const retirement=retirements[0]!,memory=localMemoryFor(app);
    const origin=agent&&accepted&&store.providerSessionOriginRunId(agent.id,accepted.sessionId);
    const blocked=(detail='The saved memory transition authority is incomplete or no longer current.')=>
     hold(`${detail} The original message remains queued. Use Retry on its delivery after the missing evidence or access is restored.`);
    if(agent&&row&&!assistantMemoryRefreshInput(store,pending.id,agent.id,pending.projectId,retirement.chat_id))
     return hold('This delivery has no exact Assistant Send for the memory refresh. It remains queued for separate review.');
    if(!row||!agent||!accepted||!memory||!nativeAdapter||!boundary||!origin||retirements.length!==1||
       !contract||contract.version!==1||contract.engineId!==agent.activeEngine||typeof packet?.exactSystemPrompt!=='string'||
       boundary.providerSessionId!==accepted.sessionId||boundary.toolContractHash!==contract.contractHash||
       createHash('sha256').update(packet.exactSystemPrompt).digest('hex')!==packet.systemPromptHash||
       !contract.capabilityRestrictions||contract.cwd!==agent.workingCopy.rootPath||
       contract.workingCopyId!==agent.workingCopy.id||agent.workingCopy.state!=='ready'||
       stopped||recovered||coordinationV3.activeContextRollover(agent.id)||
       retirement.run_id!==boundary.executionId||retirement.fencing_token!==boundary.fencingToken||
       retirement.chat_id!==agent.conversationId||retirement.project_id!==pending.projectId||
       (typeof dispatch?.engine==='string'&&dispatch.engine!==agent.activeEngine))return blocked();
    const oldest=()=>oldestAssistantMemoryRefreshInput(store,agent.id,pending.projectId,retirement.chat_id,agent.activeEngine);
    if(oldest()!==pending.id)return hold('An earlier Assistant message owns the memory refresh. This message remains queued behind it.');
    const proof=await memory.prepareRetainedInputProof({agentId:agent.id,chatId:retirement.chat_id,
     sessionId:accepted.sessionId,originRunId:origin,sourceRunId:retirement.run_id,currentRunId:retirement.run_id,retirement});
    if(currentFingerprint!==transitionFingerprint(input,pending.projectId,pending.agentId,pending.id))return false;
    if(proof.status!=='valid'||!proof.isCurrent())return blocked(proof.issue??(proof.status==='changed'
     ? 'A disclosed memory version or its access changed outside the confirmed update or forget.'
     : 'The saved memory version, rollover lineage, or exposure receipt could not be verified.'));
    return store.sqlite.transaction(()=>{
     const selected=coordinationV3.peekNextRunnable({excludedAgentIds});
     if(selected?.activationId!==pending.id||selected.scopeKey!==row.scope_key||oldest()!==pending.id||!proof.isCurrent()||
        !coordinationV3.settingsTransitionUnsubmittedActivation({projectId:pending.projectId,agentId:agent.id,activationId:pending.id,scopeKey:row.scope_key}))return false;
     const cutoff=store.communicationHistoryBoundary(pending.projectId)?.canonicalOrdinal;
     if(!cutoff)return blocked();
     // Passive deliveries have no transcript ordinal. Capture their exact recipient boundary in the same transaction.
     if(!Array.isArray(retirement.pending_delivery_cutoff))store.sqlite.prepare(`UPDATE memory_exposure_runs
       SET assistant_retirement_json=json_set(assistant_retirement_json,'$.cutoff_ordinal',?,
         '$.pending_delivery_cutoff', json((SELECT json_group_array(delivery.id)
           FROM communication_v4_next_run_recipients recipient
           JOIN communication_v4_next_run_deliveries delivery ON delivery.id=recipient.delivery_id
           WHERE recipient.agent_id=? AND recipient.state='pending' AND delivery.project_id=? AND delivery.conversation_id=?)))
       WHERE run_id=?`).run(retirement.cutoff_ordinal??cutoff,agent.id,retirement.project_id,retirement.chat_id,retirement.run_id);
     store.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
       VALUES(?,'settings_transition_retry_pending','preflight'),(?,'assistant_memory_refresh',?)`)
       .run(pending.id,pending.id,retirement.run_id);
     return true;
    }).immediate();
   }
   // An engine switch cannot hand off a native session; run preparation
   // retires it and seeds a fresh session from bounded canonical context.
   if(row&&agent&&contract&&contract.engineId!==agent.activeEngine)return true;
   // Workspace guidance/profile edits must not bypass continuity merely because
   // the accepted boundary cannot support a verified native handoff.
   shouldHold=Boolean(row&&agent&&project&&accepted);
   if(shouldHold&&typeof packet?.exactSystemPrompt!=='string')
    return hold('The saved provider instructions are unavailable. Ponderosa retains this message without repeating earlier work.',true);
   const acceptedPromptChanged=Boolean(row&&agent&&project&&accepted&&typeof packet?.exactSystemPrompt==='string'&&
    runtimePromptCompatibilityHash(await transitionSystemPrompt(agent,project,workspace.getPreferences(),opts))!==runtimePromptCompatibilityHash(packet.exactSystemPrompt));
   if(currentFingerprint!==transitionFingerprint(input,pending.projectId,pending.agentId,pending.id))return false;
   shouldHold=queuedModelChanged||acceptedPromptChanged;
   const unchangedOrHold=(reason:string)=>shouldHold?hold(reason+' The original work remains queued for context review.'):true;

   // Older accepted packets may have no runtime contract, while their Run
   // origin and a later explicit global-read removal are still available.
   // Treat that signal as a possible change, not proof of historical access.
   if(!contract&&row&&agent&&boundary&&accepted&&packet?.executionId&&
      boundary.providerSessionId===accepted.sessionId&&row.scope_key===`conversation:${agent.conversationId}`){
    const legacyMemory=localMemoryFor(app);
    if(legacyMemory){
     const status=await legacyMemory.retainedMemoryExposureStatus(agent.id,agent.conversationId,accepted.sessionId,packet.executionId,boundary.executionId);
     if(status==='changed'||status==='unavailable')
      return hold(status==='changed'?'A memory source previously used by this Agent was revoked or changed. The original work remains queued for context review.':
       'A previously used memory source could not be checked. The original work remains queued for context review.');
    }else{
     const known=hasKnownRetainedMemory(store,agent.id,packet.executionId,boundary.executionId,accepted.sessionId);
     if(known)return hold('A previously used memory source cannot be checked because Local Memory is unavailable. The original work remains queued for context review.');
    }
    if(legacyMemory?.legacyPossibleGlobalRevocation(agent.id,agent.conversationId,packet.executionId))
     return hold('Global memory access may have been removed since this older session began. Its earlier memory exposure is unavailable; the original work remains queued for context review.');
   }
   // A legacy packet may lack the full contract while still retaining the
   // accepted exact prompt. A demonstrable prompt change is not an unchanged
   // legacy session, and cannot safely use the ordinary reseed fallback.
   if(!contract && row && agent && project && accepted && typeof packet?.exactSystemPrompt==='string' &&
      agent.projectId===pending.projectId && project.id===pending.projectId &&
      row.scope_key===`conversation:${agent.conversationId}` && agent.workingCopy.state==='ready'){
    const currentHash=runtimePromptCompatibilityHash(await transitionSystemPrompt(agent,project,workspace.getPreferences(),opts));
    if(currentFingerprint!==transitionFingerprint(input,pending.projectId,pending.agentId,pending.id))return false;
    if(currentHash!==runtimePromptCompatibilityHash(packet.exactSystemPrompt))
     return hold('The earlier provider instructions lack complete saved context evidence. Ponderosa retains the queued work.',true);
   }
   // Do not silently reseed an explicitly changed task when the old
   // accepted generation cannot be attributed to a completed boundary.
   const requiresKnownBoundary=Boolean(accepted&&agent&&row&&
     (queuedModelChanged || (typeof dispatch?.model==='string' && dispatch.model.trim()) ||
      typeof dispatch?.effort==='string' || typeof dispatch?.speed==='string'));
   if(requiresKnownBoundary&&(!boundary||!packet||!contract||contract.version!==1))
    return hold('The earlier provider session lacks a complete, verified context boundary. Ponderosa retains the queued work.',true);
   const policy=agent?new CapabilityPolicyStore(store.sqlite).resolveForAgent(agent.id):undefined;
   const restrictions=agent&&policy?runtimeRestrictions(policy,agent.activeEngine):undefined;
   const prior=contract?.capabilityRestrictions;
   const grantExpansion=Boolean(restrictions&&isGrantOnlyRestrictionsChange(prior,restrictions));
   const savedTools=retainedRuntimeTools(contract);
   const comparisonPolicy=grantExpansion&&policy?{...policy,restrictedCapabilityIds:prior!.restrictedCapabilityIds}:policy;
   const currentTools=comparisonPolicy?filterRuntimeToolsForCapabilities([...providerDynamicTools(Boolean(opts.localMemory), computerUseToolEnabled(workspace.getPreferences(), agent?.activeEngine), assistantToolsEnabled(workspace.getPreferences(), agent?.id),managedBrowserOff),PONDEROSA_HISTORY_TOOL],comparisonPolicy):undefined;
   const toolsChanged=Boolean(contract&&(!savedTools||JSON.stringify(savedTools)!==JSON.stringify(currentTools)));
   shouldHold ||= grantExpansion||toolsChanged;
   if(agent&&coordinationV3.activeContextRollover(agent.id))return true;
   if(accepted&&(!packet||!contract||contract.version!==1))return hold('The saved provider contract is incomplete. Ponderosa retains the queued work.',true);
   if(!row||!agent||!project||!boundary||!accepted||!packet||!contract||!policy||!restrictions||contract.version!==1||
      agent.projectId!==pending.projectId||project.id!==pending.projectId||row.scope_key!==`conversation:${agent.conversationId}`||
      boundary.providerSessionId!==accepted.sessionId||boundary.toolContractHash!==contract.contractHash||
      contract.engineId!==agent.activeEngine||contract.workingCopyId!==agent.workingCopy.id||
      agent.workingCopy.state!=='ready'||contract.cwd!==agent.workingCopy.rootPath||
      typeof packet.exactSystemPrompt!=='string'||typeof packet.executionId!=='string'||
      (typeof dispatch?.engine==='string'&&dispatch.engine!==agent.activeEngine))return unchangedOrHold('The saved provider boundary does not match the current Agent, Chat, runtime or queued work.');
   const independentWorkflow = nativeAdapter && pending.kind==='coordination_request' && historicalSources.size>0 &&
     store.sqlite.prepare(`SELECT 1 FROM branch_attempts attempt JOIN activation_sources source ON source.source_id=attempt.request_id
       WHERE source.activation_id=? AND source.source_kind='request'`).get(pending.id);
   if(independentWorkflow && store.sqlite.prepare(`SELECT 1 FROM scheduler_runs WHERE agent_id=? AND provider_session_id=?
      AND status='outcome_unknown' AND prompt_injection_state<>'not_injected'`).get(agent.id,accepted.sessionId)){
    const proof=independentWorkflowRefreshProof(store,coordinationV3,pending.id,accepted.sessionId);
    if(!proof) return hold('An earlier workflow outcome is unknown and the new Request cannot be verified as independent with current inputs and drained authority. The Request remains queued.');
    return store.sqlite.transaction(()=>{
     const selected=coordinationV3.peekNextRunnable({excludedAgentIds});
     if(selected?.activationId!==pending.id || selected.agentId!==agent.id || selected.projectId!==pending.projectId ||
        selected.scopeKey!==row.scope_key || currentFingerprint!==transitionFingerprint(input,pending.projectId,pending.agentId,pending.id)) return false;
     store.sqlite.prepare(`DELETE FROM activation_sources WHERE activation_id=? AND source_kind IN
       ('workflow_context_refresh','independent_workflow_refresh')`).run(pending.id);
     store.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
       VALUES(?,'settings_transition_retry_pending','preflight'),(?,'workflow_context_refresh',?), (?,'independent_workflow_refresh',?)`)
       .run(pending.id,pending.id,accepted.sessionId,pending.id,proof);
     return true;
    }).immediate();
   }
   const memoryOrigin = store.providerSessionOriginRunId(agent.id, accepted.sessionId) ?? packet.executionId;
   const memory=localMemoryFor(app);
   if(!memory){
    const known=hasKnownRetainedMemory(store,agent.id,memoryOrigin,boundary.executionId,accepted.sessionId);
    if(known)return hold('A previously used memory source cannot be checked because Local Memory is unavailable. The original work remains queued for context review.');
   }
   const exposure=memory&&await memory.retainedMemoryExposureStatus(agent.id,agent.conversationId,accepted.sessionId,memoryOrigin,boundary.executionId);
   // An in-flight check of the old generation cannot bind a new hold after retirement.
   if(currentFingerprint!==transitionFingerprint(input,pending.projectId,pending.agentId,pending.id))return false;
   if(exposure==='changed')
    return hold('A memory source previously used by this Agent was revoked or changed. Prior Agent text cannot yet be attributed safely; the original work remains queued for context review.');
   if(exposure==='unavailable')
    return hold('A previously used memory source could not be checked. The original work remains queued for context review.');
   if(exposure==='unknown'&&memory?.legacyPossibleGlobalRevocation(agent.id,agent.conversationId,memoryOrigin))
    return hold('Global memory access may have been removed since this older session began. Its earlier memory exposure is unavailable; the original work remains queued for context review.');
   if(exposure==='unknown'&&contract.capabilityRestrictions&&
      !contract.capabilityRestrictions.restrictedCapabilityIds.includes(CAPABILITY_IDS.memoryRead)&&
      new CapabilityPolicyStore(store.sqlite).resolveForAgent(agent.id).restrictedCapabilityIds.includes(CAPABILITY_IDS.memoryRead))
    return hold('Memory read access was removed since this older session began. Its earlier memory exposure is unavailable; the original work remains queued for context review.');
   // A verified replacement still belongs to this exact queued task. A
   // capability change after the handoff cannot silently adopt its summary.
   const completedTransition=store.sqlite.prepare(`SELECT COALESCE(verified.payload_json,h.payload_json) payload_json FROM context_rollovers r
    JOIN activation_sources x ON x.source_kind='context_rollover' AND x.source_id=r.id
    JOIN agent_activations h ON h.id=x.activation_id AND h.kind='context_rollover_handoff'
    LEFT JOIN agent_activations verified ON verified.id=r.continuation_activation_id AND verified.kind='context_rollover_continuation'
    WHERE r.agent_id=? AND r.project_id=? AND r.state='completed' AND r.completion_reason='replacement_verified'
     AND r.scope_key=? AND r.replacement_run_id IS NOT NULL AND r.replacement_session_id=?
     AND ((r.replacement_run_id=? AND json_extract(h.payload_json,'$.settingsTransition.activationId')=?) OR EXISTS (
       SELECT 1 FROM json_each(h.payload_json,'$.settingsTransition.diagnostics.recoveredDirectActivationIds') WHERE value=?))
    ORDER BY r.updated_at DESC LIMIT 1`).get(agent.id,pending.projectId,row.scope_key,accepted.sessionId,boundary.executionId,pending.id,pending.id) as {payload_json:string}|undefined;
   const completedMarker=completedTransition?JSON.parse(completedTransition.payload_json)?.settingsTransition:undefined;
   const completedProof = completedMarker?.diagnostics?.derivedDirectMessage as DirectMessageHistoryProof | undefined;
   if (completedProof?.document) {
    const { result } = verifyDirectMessageRecovery(input, agent, completedMarker.sourceRunId, completedMarker.oldSessionId);
    if (!('proof' in result) || stableJson(result.proof) !== stableJson(completedProof))
     return hold('The application document no longer matches the verified handoff. The original work remains queued for review.');
   }
   if(completedMarker?.targetRestrictionsHash){
    const current=runtimeRestrictions(new CapabilityPolicyStore(store.sqlite).resolveForAgent(agent.id),agent.activeEngine);
    if(createHash('sha256').update(JSON.stringify(current)).digest('hex')!==completedMarker.targetRestrictionsHash)
     return hold('Access changed after the context handoff. The original work remains queued for review.');
    const approvals=effectiveConnectedToolApprovals(agent.activeEngine,workspace.getPreferences().connectedToolApprovals,current);
    if(completedMarker.targetToolApprovalsHash&&createHash('sha256').update(JSON.stringify(approvals)).digest('hex')!==completedMarker.targetToolApprovalsHash)
     return hold('Tool approvals changed after the context handoff. The original work remains queued for review.');
   }
   const engine=engines.get(agent.activeEngine);
   if(!engine||![CodexAdapter.prototype,ClaudeAdapter.prototype].includes(Object.getPrototypeOf(engine.adapter))||Object.hasOwn(engine.adapter,'openSession'))return unchangedOrHold('This provider adapter does not support the verified context handoff.');
   const initialFingerprint=transitionFingerprint(input,pending.projectId,pending.agentId,pending.id);
   const {targetModel,targetEffort,targetSpeed}=settingsTransitionTarget(agent,project,engine.adapter,workspace.getPreferences(),cachedModelOptions(engine.adapter,project.id),dispatch);
   if(!targetModel?.trim()||!contract.model?.trim())return unchangedOrHold('The saved or target model is missing, so the instruction-change handoff cannot be verified.');
   const modelChanged=targetModel!==contract.model;
   shouldHold ||= modelChanged;
   const changed=modelChanged||targetEffort!==contract.effort||targetSpeed!==(contract.speed??'standard');
   // A same-scope instruction change must bridge the old provider context,
   // even when model settings themselves are unchanged.
   const targetInstructions=await transitionInstructionSnapshot(agent,project,workspace.getPreferences(),opts);
   const targetSystemPrompt=targetInstructions.systemPrompt;
   const targetSystemPromptCompatibilityHash=runtimePromptCompatibilityHash(targetSystemPrompt);
   if(initialFingerprint!==transitionFingerprint(input,pending.projectId,pending.agentId,pending.id))return false;
   const promptChanged=targetSystemPromptCompatibilityHash!==runtimePromptCompatibilityHash(packet.exactSystemPrompt);
   if(stopped&&(changed||promptChanged||toolsChanged||grantExpansion))
    return hold('Recovered context from the stopped task is retained, but the requested settings change lacks a verified handoff. The new instruction remains queued for review.');
   if(grantExpansion&&(changed||promptChanged||toolsChanged))return hold('Access expanded together with other runtime settings. The original work remains queued for context review.');
   const sameNativePolicy=!promptChanged&&!toolsChanged&&!grantExpansion&&prior&&
     prior.filesystemWriteRestricted===restrictions.filesystemWriteRestricted&&
     JSON.stringify(prior.restrictedCapabilityIds)===JSON.stringify(restrictions.restrictedCapabilityIds)&&
     JSON.stringify(prior.restrictedConnectorNames)===JSON.stringify(restrictions.restrictedConnectorNames);
   if((!changed&&!promptChanged&&!toolsChanged&&!grantExpansion) || (changed&&!modelChanged&&sameNativePolicy)){
    store.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind IN ('settings_transition_retry_pending','workflow_context_refresh')").run(pending.id);
    return true;
   }
   if(exposure==='unknown')
    return hold('The Agent’s earlier memory exposure cannot be verified. The original work remains queued for context review.');
   shouldHold=true;
   assertRetainedNativeAuthentication(contract,engineAuthStatuses.snapshot(agent.activeEngine));
   if(Boolean(opts.localMemory)!==Boolean(memory))return hold('Memory access could not be verified. The original work remains queued; review the Agent’s context before retrying.');
   const authorization=memory?.transitionAuthorization(agent.id,agent.conversationId,accepted.sessionId,memoryOrigin,boundary.executionId);
   if(memory&&!authorization)return hold('Earlier memory access could not be verified or a source changed. The original work remains queued; review the Agent’s context before retrying.');
   if(memory&&authorization&&!await memory.validateTransitionReads(agent.id,agent.conversationId,memoryOrigin,boundary.executionId,boundary.executionId,authorization.signature))
    return hold('A memory source used by this Agent changed or is unavailable. The original work remains queued; review its context before retrying.');
   if(!grantExpansion&&(!prior||restrictions.filesystemWriteRestricted!==prior.filesystemWriteRestricted||
      JSON.stringify(restrictions.restrictedCapabilityIds)!==JSON.stringify(prior.restrictedCapabilityIds)||
      JSON.stringify(restrictions.restrictedConnectorNames)!==JSON.stringify(prior.restrictedConnectorNames)))return unchangedOrHold('Capability restrictions changed, so the retained context cannot be transferred under the current access policy.');
   const handoffPolicy=grantExpansion?{...policy,restrictedCapabilityIds:prior!.restrictedCapabilityIds}:policy;
   const handoffRestrictions=runtimeRestrictions(handoffPolicy,agent.activeEngine);
   if(grantExpansion&&(handoffRestrictions.filesystemWriteRestricted!==prior!.filesystemWriteRestricted||
    JSON.stringify(handoffRestrictions.restrictedCapabilityIds)!==JSON.stringify(prior!.restrictedCapabilityIds)||
    JSON.stringify(handoffRestrictions.restrictedConnectorNames)!==JSON.stringify(prior!.restrictedConnectorNames)))return hold('The saved restrictions cannot be verified. The original work remains queued for context review.');
   const tools=savedTools;
   if(!tools)return hold('The saved tool contract is incomplete. Ponderosa retains this message without repeating earlier work.',true);
   const preferences=workspace.getPreferences();
   const legacyTools = managedBrowserOff && filterRuntimeToolsForCapabilities([
     ...providerDynamicTools(Boolean(opts.localMemory), computerUseToolEnabled(preferences, agent.activeEngine),
       assistantToolsEnabled(preferences, agent.id)), PONDEROSA_HISTORY_TOOL,
   ], policy);
   // Verify the retired contract as evidence without opening its provider session.
   const browserOnlyChange = managedBrowserOff && !changed && !grantExpansion && !stopped && !recovered &&
     (promptChanged || toolsChanged) && JSON.stringify(legacyTools) === JSON.stringify(tools) &&
     runtimePromptCompatibilityHash(await transitionSystemPrompt(agent,project,preferences,opts,false)) ===
       runtimePromptCompatibilityHash(packet.exactSystemPrompt);
   if (managedBrowserOff && !browserOnlyChange && runtimeToolsRequireManagedBrowser(tools))
    return hold('The earlier provider contract requires managed browsing and other settings also changed. The original input remains queued for context review.');
   const communicationPrompt=communicationV3SessionPrompt(managedBrowserOff && !browserOnlyChange);
   // The old provider already has its accepted system prompt. Use its exact
   // recorded bytes for the old-session handoff; the replacement receives
   // current guidance after the handoff is verified.
   const systemPrompt=packet.exactSystemPrompt,systemPromptHash=createHash('sha256').update(systemPrompt).digest('hex');
   const ordinaryToolHash=providerToolContractHash(tools,communicationPrompt);
   const handoffApprovals=effectiveConnectedToolApprovals(agent.activeEngine,preferences.connectedToolApprovals,handoffRestrictions);
   const targetApprovals=effectiveConnectedToolApprovals(agent.activeEngine,preferences.connectedToolApprovals,restrictions);
   const targetToolApprovalsHash=createHash('sha256').update(JSON.stringify(targetApprovals)).digest('hex');
   const toolHash=effectiveProviderToolHash(ordinaryToolHash,Boolean(handoffPolicy.restrictedCapabilityIds.length),handoffRestrictions,handoffApprovals);
   const oldHash=settingsHandoffContractHash(contract,toolHash,systemPromptHash,row.scope_key,contract.contractHash);
   if(oldHash!==contract.contractHash)return hold('The saved provider contract cannot yet be verified. Ponderosa retains this message without repeating earlier work.',true);
   if (browserOnlyChange) {
    if (!currentTools || (memory && exposure !== 'valid'))
     return hold('The earlier memory exposure cannot be verified for the managed browser contract refresh.');
    const targetHash = effectiveProviderToolHash(providerToolContractHash(currentTools,communicationV3SessionPrompt(true)),
      Boolean(policy.restrictedCapabilityIds.length),restrictions,targetApprovals);
    return store.sqlite.transaction(() => {
     const selected = coordinationV3.peekNextRunnable({excludedAgentIds});
     if (selected?.activationId !== pending.id || selected.scopeKey !== row.scope_key ||
         initialFingerprint !== transitionFingerprint(input,pending.projectId,pending.agentId,pending.id) ||
         !coordinationV3.settingsTransitionUnsubmittedActivation({projectId:pending.projectId,agentId:agent.id,activationId:pending.id,scopeKey:row.scope_key})) return false;
     store.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='managed_browser_refresh'").run(pending.id);
     store.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
       VALUES(?,'settings_transition_retry_pending','preflight'),(?,'managed_browser_refresh',?)`)
       .run(pending.id,pending.id,JSON.stringify({
         sourceRunId:boundary.executionId, sourceFence:boundary.fencingToken, sessionId:accepted.sessionId,
         contractHash:contract.contractHash, targetHash, targetSystemPromptCompatibilityHash,
         targetModel, targetEffort, targetSpeed,
         ...(authorization ? {memoryOrigin, memorySignature:authorization.signature} : {}),
       }));
     return true;
    }).immediate();
   }
   const contractChanges = [toolsChanged && 'dynamic_tools', promptChanged && 'system_prompt', modelChanged && 'model',
    targetEffort!==contract.effort && 'effort', targetSpeed!==(contract.speed??'standard') && 'speed', grantExpansion && 'permissions'].filter((code):code is string=>Boolean(code));
   const targetInstructionRevision=promptChanged ? targetInstructions.revision() : undefined;
   const instructionSources=targetInstructionRevision ? changedRuntimeInstructionSources(
    packet.sourceManifest.schemaVersion===3 ? packet.sourceManifest.instructionRevision : undefined,targetInstructionRevision) : undefined;
   const acceptedTail=store.acceptedProviderSessionCommunicationEventIds(agent.id);if(!acceptedTail)return hold('The prior context boundary is unavailable. The original work remains queued; review the Agent’s context before retrying.');
   const direct=toolsChanged&&pending.kind==='human_message' ? verifyDirectMessageRecovery(input,agent,boundary.executionId,accepted.sessionId).result : {code:'not_applicable' as const};
   if (direct.code !== 'not_applicable' && !('proof' in direct)) {
    app.log.info({agentId:agent.id,activationId:pending.id,contractChanges,historyProof:direct.code},'Direct-message context proof held');
    return hold('The earlier direct message could not be verified against its accepted provider input. The original work remains queued for review.');
   }
   if ('proof' in direct && !acceptedTail.includes(direct.proof.eventId)) acceptedTail.push(direct.proof.eventId);
   const measured=store.acceptedProviderSessionContextUsage(agent.id)?.usage;
   const pressure=evaluateContextRolloverPressure(measured?{usedTokens:measured.usedTokens,...(measured.windowTokens===undefined?{}:{windowTokens:measured.windowTokens})}:{usedTokens:0},preferences);
   const freshWorkflow=acceptedTail.length===0 && ownsPendingWorkflowRequest(store,pending.id,agent.conversationId);
   if (acceptedTail.length===0 && !freshWorkflow) {
    app.log.info({agentId:agent.id,activationId:pending.id,contractChanges,historyProof:'eligible_tail_empty'},'Context handoff held');
    return hold('The prior context has no verified history tail. The original work remains queued for review.');
   }
   const frozen=freshWorkflow?undefined:store.bindContextRolloverBoundary({agentId:agent.id,currentConversationId:agent.conversationId,submittedCommunicationEventIds:acceptedTail,maxUtf8Bytes:Math.min(pressure.lowWaterMark,MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES)});
   const reserved=store.sqlite.transaction(()=>{
   const selected=coordinationV3.peekNextRunnable({excludedAgentIds});
   if(!selected||selected.activationId!==candidate.activationId||selected.agentId!==candidate.agentId||selected.scopeKey!==candidate.scopeKey||
      initialFingerprint!==transitionFingerprint(input,pending.projectId,pending.agentId,pending.id))return false;
   if (!frozen) {
    if (!ownsPendingWorkflowRequest(store,pending.id,agent.conversationId) ||
        !coordinationV3.settingsTransitionUnsubmittedActivation({projectId:pending.projectId,agentId:agent.id,activationId:pending.id,scopeKey:row.scope_key})) return false;
    // Keep the real workflow request as the sole input of the fresh Run.
    store.sqlite.prepare(`DELETE FROM activation_sources WHERE activation_id=? AND source_kind='workflow_context_refresh' AND source_id<>?`)
      .run(pending.id,accepted.sessionId);
    store.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
      VALUES(?,'settings_transition_retry_pending','preflight'),(?,'workflow_context_refresh',?)`).run(pending.id,pending.id,accepted.sessionId);
    return true;
   }
   const recoveredDirectActivationIds = 'proof' in direct ? (store.sqlite.prepare(`
     SELECT a.id FROM agent_activations a WHERE a.agent_id=? AND a.project_id=? AND a.scope_key=?
       AND a.kind='human_message' AND json_extract(a.payload_json,'$.communication.intent')='user_dm'
       AND ${transitionUnsubmittedActivationSql('a')}
       AND (? OR a.id=? OR EXISTS(SELECT 1 FROM activation_sources held WHERE held.activation_id=a.id
         AND held.source_kind IN ('settings_transition_reservation_wait','settings_transition_retry_pending')))
     ORDER BY a.created_at,a.rowid LIMIT 64`).all(agent.id,agent.projectId,row.scope_key,direct.proof.document?1:0,pending.id) as {id:string}[]).map(item=>item.id) : [];
   coordinationV3.requestContextRollover({projectId:agent.projectId,agentId:agent.id,oldProviderSessionId:accepted.sessionId,providerSessionGeneration:accepted.sessionId,
    ...(measured?{detectedOccupancy:measured.usedTokens,...(measured.aggregateTokens===undefined?{}:{aggregateTokens:measured.aggregateTokens}),...(measured.windowTokens===undefined?{}:{contextWindow:measured.windowTokens})}:{}),
    threshold:pressure.threshold,lowWaterMark:pressure.lowWaterMark,sourceRunId:boundary.executionId,sourceActivationIds:coordinationV3.activationIdsAttachedToRun(boundary.executionId,agent.id),scopeKey:row.scope_key,conversationId:agent.conversationId,
    compactionCutoffOrdinal:frozen.canonicalOrdinal,compactionCutoffEventId:frozen.communicationEventId,recentTail:frozen.recentTail,
    settingsTransition:{reason:changed||grantExpansion?'settings':'prompt',targetSystemPromptCompatibilityHash,
      targetSystemPromptHash:grantExpansion?systemPromptHash:createHash('sha256').update(targetSystemPrompt).digest('hex'),targetRestrictionsHash:createHash('sha256').update(JSON.stringify(restrictions)).digest('hex'),targetToolApprovalsHash,activationId:pending.id,sourceRunId:boundary.executionId,sourceFence:boundary.fencingToken,oldContractHash:contract.contractHash,oldSessionId:accepted.sessionId,engineId:agent.activeEngine,model:contract.model!,...(contract.effort?{effort:contract.effort}:{}),...(contract.speed?{speed:contract.speed}:{}),targetModel,...(targetEffort?{targetEffort}:{}),targetSpeed,...(authorization?{authorizationSignatureHash:authorization.signature,authorizationOriginRunId:memoryOrigin}:{}),
      diagnostics:{contractChanges,...(targetInstructionRevision?{instructionSources,targetInstructionRevision}:{}),historyProof:'proof' in direct?direct.code:'existing_tail',...('proof' in direct&&(direct.code==='legacy_recovered'||direct.proof.document)?{derivedDirectMessage:direct.proof}:{}),
        ...(recoveredDirectActivationIds.length?{recoveredDirectActivationIds}:{})}},
   });
   store.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_retry_pending'").run(pending.id);
   app.log.info({agentId:agent.id,activationId:pending.id,contractChanges,instructionSources,historyProof:direct.code},'Verified settings transition reserved');
   return true;
   })();
   return reserved;
  }catch(cause){
   // If SQLite committed before a caller saw an exception, adopt the matching
   // durable rollover instead of replaying it or releasing the queued work.
   const existing=coordinationV3.activeContextRollover(pending.agentId);
   const owns=existing&&store.sqlite.prepare(`SELECT 1 FROM agent_activations WHERE kind='context_rollover_handoff'
    AND json_extract(payload_json,'$.rolloverId')=? AND json_extract(payload_json,'$.settingsTransition.activationId')=?`).get(existing.id,pending.id);
   if(owns)return false;
   return shouldHold?hold(freshFailureDiagnostic(cause,'Ponderosa could not prepare the context handoff. The original work remains queued; review the Agent’s activity before retrying.')):true;
  }
}
