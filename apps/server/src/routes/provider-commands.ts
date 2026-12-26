import { assistantMemoryRetirements } from "../assistant-memory-retirement.js";
import { branchAdmissionHoldsAgent } from "@ponderosa/agents";
import { localMemoryFor } from "../local-memory.js";
import { hasKnownRetainedMemory, independentProviderSwitchInput, retiredBrowserHistoryIsComplete, settingsTransitionTarget, transitionFingerprint, transitionSystemPrompt } from "../context-transition-admission.js";
import { chatArchiveBlocksAgent } from "@ponderosa/agents";
import { registerNativeHistoryRoutes } from "./native-history.js";
import { NativeHistoryAuthority } from "../native-history-authority.js";
import { registerNativeTaskRoutes } from "./native-tasks.js";
import { registerSourceEffectRoutes } from "./source-effects.js";
import { registerNativeControlRoutes } from "./native-controls.js";
import { registerContextRecoveryRoutes } from "./context-recovery.js";
import { createHash, randomUUID } from "node:crypto";
import { runtimePromptCompatibilityHash } from "../prompts.js";
import type {
  CancelAgentRunRequest,
  CancelAgentRunResponse,
  EngineCapabilities,
  ModelOption,
  ProviderUsageStateDto,
  ProviderContextRecoveryRequest,
  RuntimeProcessHandle,
  RuntimeSession,
} from "@ponderosa/core";
import { filterRuntimeToolsForCapabilities, PONDEROSA_HISTORY_TOOL, publicProviderFailure, runtimeRestrictions } from "@ponderosa/core";
import {
  CapabilityPolicyStore,
  canonicalRefreshPolicySha256,
  CoordinationIdempotencyConflictError,
  ContextRecoveryConflictError,
  MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES,
  type AgentStore,
  type CoordinationV3Store,
  type StoredLogEvent,
  type WorkspaceStore,
} from "@ponderosa/agents";
import type { FastifyInstance } from "fastify";
import { CodexAdapter } from "@ponderosa/engines";
import type {
  ActiveRun,
  CapabilityDiscoveryAuthority,
  CapabilityDiscoveryProcess,
  EngineRegistration,
  PersistentRuntime,
} from "../app-contracts.js";
import {
  RetainedNativeAuthenticationError,
  assertRetainedNativeAuthentication,
  concreteRuntimeSelection,
  assistantToolsEnabled,
  communicationV3SessionPrompt,
  computerUseToolEnabled,
  effectiveConnectedToolApprovals,
  effectiveProviderToolHash,
  providerDynamicTools,
  providerToolContractHash,
  settingsHandoffContractHash,
  runtimeToolsRequireManagedBrowser,
  retainedRuntimeTools,
} from "../runtime-selection.js";
import type { ServerContext } from "../server-context.js";
import type { ProviderProcessAuthority } from "../provider-process-authority.js";
import type { AgentWorkingCopyService } from "../agent-working-copy-service.js";
import { evaluateContextRolloverPressure } from "../context-rollover-pressure.js";
import {
  guardedProviderExceptionStringProperty,
  restrictedProviderExceptionLogDetail,
  restrictedInternalExceptionDiagnostic,
} from "../provider-exception-properties.js";
import {
  projectProviderCapabilities,
  projectProviderCommandResult,
} from "../provider-success-projection.js";
import {
  readProviderContextUsage,
  readProviderSessionIdentifier,
} from "../provider-session-success.js";
import {
  providerProcessHandleFacade,
  providerRuntimeOperation,
  providerSessionFacade,
} from "../provider-session-facade.js";
import { registerAgentRunHistoryRoute } from "./agent-audit.js";

export type ContextRecoveryOperation={id:string;controller:AbortController;stopped?:boolean;stopCleanup?:Promise<void>;phase:"native"|"draining"|"cleanup_pending"};
interface ProviderCommandRoutesContext {
  opts?: Pick<import("../app-contracts.js").CreateServerOptions, "managedBrowserPolicy" | "allowedImportRoots">;
  contextRecoveryMaintenance: {reconcile():Promise<void>;recovering(agentId:string):boolean};
  activeContextRecoveries: Map<string,ContextRecoveryOperation>;
  engineAuthStatuses: import("../engine-auth-cache.js").EngineAuthStatusCache;
  store: AgentStore;
  coordinationV3: CoordinationV3Store;
  workspace: WorkspaceStore;
  engines: ReadonlyMap<string, EngineRegistration>;
  activeRuns: Map<string, ActiveRun>;
  scheduledSessionRollovers: Map<string, string>;
  deletingProjectIds: ReadonlySet<string>;
  deletingAgentIds: ReadonlySet<string>;
  engineCapabilityDiscoveryAuthorities: Set<CapabilityDiscoveryAuthority>;
  serverContext: ServerContext;
  isClosed(): boolean;
  notifyScheduler(): void;
  reusableRuntime(agentId: string): PersistentRuntime | undefined;
  persistentRuntimeForTermination(agentId: string): PersistentRuntime | undefined;
  retireCompletedContextRolloverSession(input: {
    agentId: string;
    projectId?: string;
    rolloverId?: string;
    providerSessionGeneration?: string;
  }): Promise<boolean>;
  closeRunBrowser(agentId: string, run: ActiveRun, reason: string): Promise<void>;
  publishMessageDeliveryChanged(agentId: string): void;
  publish(agentId: string, stored: StoredLogEvent): void;
  cachedModelOptions(
    adapter: EngineRegistration["adapter"],
    projectId?: string,
  ): ModelOption[] | undefined;
  closeCapabilityDiscoveryAuthority(authority: CapabilityDiscoveryAuthority): Promise<void>;
  closeCapabilityDiscoveryProcess(state: CapabilityDiscoveryProcess): Promise<void>;
  providerUsageState(
    registration: EngineRegistration,
    refresh?: "none" | "stale" | "force",
  ): Promise<ProviderUsageStateDto>;
  reportRuntimeCapabilitiesChanged(projectId: string, engineId: string): void;
  reportProviderAccountChanged(engineId: string): void;
  providerProcessAuthority: ProviderProcessAuthority;
  workingCopies: AgentWorkingCopyService;
}

export function authorizedManualRolloverConversationId(
  agent: { conversationId: string },
  sourceConversationId?: string,
  sourceRunHasCommunication = sourceConversationId !== undefined,
): string | undefined {
  // Internal handoff Runs have no authored Communication of their own. Their
  // accepted provider session can still contain collaboration from the
  // Agent's owning Chat, which must retain that exact Chat authority.
  if (!sourceRunHasCommunication) return agent.conversationId;
  return sourceConversationId === agent.conversationId ? agent.conversationId : undefined;
}

class NativeContextUnavailableError extends Error {}

function publicProviderCommandFailure(error: unknown): {
  error: string;
  category: ReturnType<typeof publicProviderFailure>["category"];
  remediation: string;
  retryable?: false;
} {
  if (error instanceof RetainedNativeAuthenticationError) return { error: error.message, category: "unknown",
    remediation: "Recheck native sign-in. Existing session and uncertain work remain held; do not replay or replace them.", retryable: false };
  if (error instanceof NativeContextUnavailableError) return { error: error.message, category: "unknown",
    remediation: "Use Context Refresh after resolving any unfinished work or uncertain outcome.", retryable: false };
  const code = guardedProviderExceptionStringProperty(error, "code")
    ?? guardedProviderExceptionStringProperty(error, "errorCode");
  const category = guardedProviderExceptionStringProperty(error, "category")
    ?? guardedProviderExceptionStringProperty(error, "failureCategory");
  const failure = publicProviderFailure({
    detail: guardedProviderExceptionStringProperty(error, "message"),
    code,
    category,
  });
  return {
    error: failure.summary,
    category: failure.category,
    remediation: failure.remediation,
  };
}

export function registerProviderCommandRoutes(
  app: FastifyInstance,
  context: ProviderCommandRoutesContext,
) {
  const {
    store,
    engineAuthStatuses,
    coordinationV3,
    workspace,
    engines,
    activeRuns,
    activeContextRecoveries,
    scheduledSessionRollovers,
    deletingProjectIds,
    deletingAgentIds,
    engineCapabilityDiscoveryAuthorities,
    serverContext,
    isClosed,
    notifyScheduler,
    reusableRuntime,
    persistentRuntimeForTermination,
    retireCompletedContextRolloverSession,
    closeRunBrowser,
    publishMessageDeliveryChanged,
    publish,
    cachedModelOptions,
    closeCapabilityDiscoveryAuthority,
    closeCapabilityDiscoveryProcess,
    providerUsageState,
    reportRuntimeCapabilitiesChanged,
    reportProviderAccountChanged,
    providerProcessAuthority,
    workingCopies,
  } = context;

  registerSourceEffectRoutes(app, { store });
  registerNativeTaskRoutes(app, { store, activeRuns, unavailable: agentId => {
    const agent = store.getAgent(agentId);
    const project = agent && store.getChatContext(agent.conversationId);
    return isClosed() || !project || deletingAgentIds.has(agentId) || deletingProjectIds.has(project.id);
  } });

const retiredBrowserContract = (contract: import("@ponderosa/core").RetainedNormalRuntimeContract | undefined) =>
  context.opts?.managedBrowserPolicy?.mode === "off" && contract &&
  (!Array.isArray(contract.dynamicTools) || runtimeToolsRequireManagedBrowser(contract.dynamicTools));
const retiredBrowserMessage = "Managed browsing is disabled on this installation. The saved provider contract remains available for review.";
const assertRetainedCommand = (agentId: string, session?: RuntimeSession, expectedExecutionId?: string) => {
  if (branchAdmissionHoldsAgent(store.sqlite, agentId)) throw new Error("Branch admission is held by the host");
  const agent = store.getAgent(agentId);
  const saved = store.resumeSessionState(agentId);
  const packet = store.acceptedProviderSessionInput(agentId);
  const contract = packet?.sourceManifest.schemaVersion === 3 ? packet.sourceManifest.normalRuntimeContract : undefined;
  if (retiredBrowserContract(contract)) throw new Error(retiredBrowserMessage);
  if (!agent || !saved || assistantMemoryRetirements(store,agentId,saved.sessionId).length || !contract || contract.contractHash !== saved.toolContractHash ||
      contract.engineId !== agent.activeEngine || agent.workingCopy.state !== "ready" ||
      contract.workingCopyId !== agent.workingCopy.id || contract.cwd !== agent.workingCopy.rootPath ||
      packet?.exactSystemPrompt === undefined ||
      (expectedExecutionId !== undefined && packet.executionId !== expectedExecutionId) ||
      (session && saved.sessionId !== readProviderSessionIdentifier(session)) ||
      !retainedPermissionsMatch(agentId, agent.activeEngine, contract) ||
      isClosed() || deletingAgentIds.has(agentId) || deletingProjectIds.has(agent.projectId)) {
    throw new Error("Retained native session contract or access is incompatible; existing work remains held.");
  }
  assertRetainedNativeAuthentication(contract, engineAuthStatuses.snapshot(agent.activeEngine));
  return packet.executionId;
};
const nativeControlActive = registerNativeControlRoutes(app, { ...context, assertRetainedAuthentication: assertRetainedCommand });
const activeAgentProviderCommands = new Set<string>();
registerNativeHistoryRoutes(app,{assertRetainedAuthentication:assertRetainedCommand,store,coordinationV3,activeRuns,deletingAgentIds,deletingProjectIds,persistentRuntimeForTermination,isClosed,workingCopies,busy:activeAgentProviderCommands,
  drainNativeHistory: async agents => {
    await providerProcessAuthority.terminateAgents(agents, "native history reservation released");
    for (const agentId of agents) if (providerProcessAuthority.count({agentId}))
      throw Error("Previous native history process has not exited");
  },
});
const retainedPermissionsMatch = (agentId:string, engineId:string, contract:import("@ponderosa/core").RetainedNormalRuntimeContract, sourceRunId?:string) => {
  const current=runtimeRestrictions(new CapabilityPolicyStore(store.sqlite).resolveForAgent(agentId,sourceRunId),engineId);
  const prior=contract.capabilityRestrictions;
  return Boolean(prior && current.filesystemWriteRestricted===prior.filesystemWriteRestricted &&
    JSON.stringify(current.restrictedCapabilityIds)===JSON.stringify(prior.restrictedCapabilityIds) &&
    JSON.stringify(current.restrictedConnectorNames)===JSON.stringify(prior.restrictedConnectorNames));
};
const recoveryChanged=(agentId:string)=>{
  try{publishMessageDeliveryChanged(agentId);}
  catch(error){app.log.error({agentId,exception:restrictedInternalExceptionDiagnostic(error)},"Recovery status publication requires refresh");}
};
const recoveryContext:Parameters<typeof registerContextRecoveryRoutes>[1]={store,coordinationV3,notifyScheduler,
  changed:recoveryChanged,
  support:engineId=>engines.get(engineId)?.adapter.contextRecoverySupport,
  blocker:(agentId,reconstruction)=>{
    const agent=store.getAgent(agentId),recovery=coordinationV3.contextRecovery.active(agentId)??reconstruction;
    if (branchAdmissionHoldsAgent(store.sqlite, agentId, recovery?.scopeKey))
      return {kind:"context_unavailable",message:"Branch admission is held by the host."};
    const predecessorId=recovery?.progress?.deliveryRetryActivationId
      ?recovery.progress.reconstructionPredecessorRolloverId:undefined;
    const reconstructionSource=predecessorId ? coordinationV3.contextRollover(predecessorId)?.sourceRunId:recovery?.sourceRunId;
    const packet=recovery?.progress?.reconstructionRolloverId && reconstructionSource
      ?store.getProviderInput(reconstructionSource,true):store.acceptedProviderSessionInput(agentId,true);
    const contract=packet?.sourceManifest.schemaVersion===3?packet.sourceManifest.normalRuntimeContract:undefined;
    if(!agent||!contract||packet?.exactSystemPrompt===undefined||contract.engineId!==agent.activeEngine||
        (predecessorId && contract.contractHash!==recovery?.toolContractHash) ||
        contract.workingCopyId!==agent.workingCopy.id||contract.cwd!==agent.workingCopy.rootPath||agent.workingCopy.state!=="ready")
      return {kind:"context_unavailable",message:"The exact saved session or working folder is unavailable. Review Agent activity and settings before recovery."};
    const source=recovery?.sourceRunId??store.uncertainProviderContextRecoveryBoundary(agentId)?.sourceRunId;
    if (retiredBrowserContract(contract)) return {kind:"context_unavailable",message:retiredBrowserMessage};
    if(!retainedPermissionsMatch(agentId,agent.activeEngine,contract,source))
      return {kind:"access_changed",message:"Agent access changed since the interrupted session. Review its access settings before continuing."};
    try{assertRetainedNativeAuthentication(contract,engineAuthStatuses.snapshot(agent.activeEngine));}
    catch{return {kind:"authentication",message:"Recheck provider sign-in for this retained session. A changed account or access mode requires review."};}
    return undefined;
  },
  activity:(agentId,recoveryId)=>activeContextRecoveries.get(agentId)?.id===recoveryId
    ? activeContextRecoveries.get(agentId)?.phase==='cleanup_pending' ? "cleanup_pending" : "running"
    : providerProcessAuthority.count({agentId})>0 ? "cleanup_pending" : "idle",
  settle:recovery=>store.sqlite.transaction(()=>{
    const agent=store.getAgent(recovery.agentId);
    if(!agent || isClosed() || branchAdmissionHoldsAgent(store.sqlite, agent.id, recovery.scopeKey) || deletingAgentIds.has(agent.id) || deletingProjectIds.has(agent.projectId) ||
        activeAgentProviderCommands.has(agent.id) || activeRuns.has(agent.id) || coordinationV3.activeAgentRun(agent.id) ||
        activeContextRecoveries.has(agent.id) || providerProcessAuthority.count({agentId:agent.id})!==0 ||
        [...engineCapabilityDiscoveryAuthorities].some(authority=>authority.agentId===agent.id)) return false;
    const packet=store.acceptedProviderSessionInput(agent.id,true);
    const contract=packet?.sourceManifest.schemaVersion===3?packet.sourceManifest.normalRuntimeContract:undefined;
    if(!contract || contract.contractHash!==recovery.toolContractHash || contract.engineId!==agent.activeEngine ||
        agent.workingCopy.state!=="ready" || contract.workingCopyId!==agent.workingCopy.id || contract.cwd!==agent.workingCopy.rootPath ||
        !retainedPermissionsMatch(agent.id,agent.activeEngine,contract,recovery.sourceRunId)) {
      throw new ContextRecoveryConflictError("Recovery access or retained contract changed. Review Agent settings before continuing.");
    }
    assertRetainedNativeAuthentication(contract,engineAuthStatuses.snapshot(agent.activeEngine));
    if(!coordinationV3.contextRecovery.reconcileRecordedCompletion(agent.id,recovery.id,true)) return false;
    coordinationV3.contextRecovery.dismiss(agent.id,recovery.id);
    return true;
  })(),
  stopRecovery: async (agentId,recoveryId) => {
    const operation=activeContextRecoveries.get(agentId);
    const recovery=coordinationV3.contextRecovery.active(agentId);
    if(recovery?.id===recoveryId&&recovery.progress?.deliveryRetryActivationId){
      if(operation&&operation.id!==recoveryId || !operation&&activeAgentProviderCommands.has(agentId) ||
         activeRuns.has(agentId)||coordinationV3.activeAgentRun(agentId))
        throw new ContextRecoveryConflictError('Recovery stop conflicts with an active owner');
      // Fence the release before any await, including when the scheduler is idle.
      coordinationV3.contextRecovery.stopDeliveryRetry(agentId,recoveryId);
      const control=operation??{id:recoveryId,controller:new AbortController(),phase:'cleanup_pending'};
      control.stopped=true;
      control.phase='cleanup_pending';
      activeContextRecoveries.set(agentId,control);
      control.controller.abort();
      control.stopCleanup??=(async()=>{
        await providerProcessAuthority.terminateAgents(new Set([agentId]),'human stop of delivery recovery');
        if(providerProcessAuthority.count({agentId})!==0)throw new Error('Delivery recovery cleanup remains pending');
      })();
      try {await control.stopCleanup;return true;}
      finally {
        if(!operation&&activeContextRecoveries.get(agentId)===control)activeContextRecoveries.delete(agentId);
        recoveryChanged(agentId);
      }
    }
    if (!operation) {
      const phase=recovery?.progress?.phase;
      if (recovery?.id!==recoveryId || !phase || !["reserved","drained","native_started","held"].includes(phase)) return false;
      if (activeRuns.has(agentId) || coordinationV3.activeAgentRun(agentId)) throw new Error("Recovery stop conflicts with a live Run");
      await providerProcessAuthority.terminateAgents(new Set([agentId]),"reconcile interrupted context recovery stop");
      if (providerProcessAuthority.count({agentId})!==0) throw new Error("Interrupted recovery process drain remains pending");
      coordinationV3.contextRecovery.advanceOperation(agentId,recoveryId,phase,"held",{message:"Interrupted recovery process exit observed; unknown native outcome retained without replay"});
      return true;
    }
    if(operation.id!==recoveryId)return false;
    operation.stopped=true;
    operation.controller.abort();
    await providerProcessAuthority.terminateAgents(new Set([agentId]),"human stop of context recovery");
    return true;
  },
  recover: async (recovery,policy) => {
    if (branchAdmissionHoldsAgent(store.sqlite, recovery.agentId, recovery.scopeKey))
      throw new ContextRecoveryConflictError("Branch admission is held by the host");
    const agent = store.getAgent(recovery.agentId);
    if (!agent) throw new Error("Recovery Agent no longer exists");
    const engine = engines.get(agent.activeEngine);
    const packet = store.acceptedProviderSessionInput(agent.id, true);
    const contract = packet?.sourceManifest.schemaVersion === 3 ? packet.sourceManifest.normalRuntimeContract : undefined;
    // Legacy unknown sessions cannot be reconstructed from hashes or authored Chat.
    if (!engine?.adapter.openSession || !contract || packet?.exactSystemPrompt === undefined ||
        contract.contractHash !== recovery.toolContractHash || contract.engineId !== agent.activeEngine || retiredBrowserContract(contract) ||
        !retainedPermissionsMatch(agent.id,agent.activeEngine,contract,recovery.sourceRunId)) return;
    const project = store.getChatContext(agent.conversationId);
    if (!project || project.id !== recovery.projectId) return;
    const assertRecoveryAuthentication = () => {
      const current = store.acceptedProviderSessionInput(agent.id, true);
      if (current?.executionId !== packet.executionId ||
          store.getAgent(agent.id)?.activeEngine !== contract.engineId ||
          !retainedPermissionsMatch(agent.id, agent.activeEngine, contract, recovery.sourceRunId)) {
        throw new Error("Accepted recovery contract or human access changed; recovery remains held.");
      }
      assertRetainedNativeAuthentication(contract, engineAuthStatuses.snapshot(agent.activeEngine));
    };
    if(activeContextRecoveries.has(agent.id)||activeAgentProviderCommands.has(agent.id))return;
    const release = workingCopies.beginUse(agent.id);
    const recoveryControl:ContextRecoveryOperation={id:recovery.id,controller:new AbortController(),phase:"draining"};
    activeContextRecoveries.set(agent.id,recoveryControl);
    activeAgentProviderCommands.add(agent.id);
    recoveryChanged(agent.id);
    let authority: CapabilityDiscoveryAuthority | undefined;
    let phase: import("@ponderosa/core").ProviderContextRecoveryProgress["phase"] = "reserved";
    let reserved = false;
    let acceptedUsage: {usedTokens:number;windowTokens?:number} | undefined;
    let failure: string | undefined;
    try {
      const workingCopy = await workingCopies.resolve(agent, project);
      workingCopies.assertRunAdmission(agent.id, workingCopy);
      if (workingCopy.id !== contract.workingCopyId || workingCopy.rootPath !== contract.cwd) return;
      assertRecoveryAuthentication();
      if(policy==='automatic'&&!coordinationV3.contextRecovery.hasPendingMaintenanceInput(recovery))return;
      if (!coordinationV3.contextRecovery.reserveOperation(agent.id,recovery.id,true)) return;
      reserved = true;
      if(policy==='automatic')coordinationV3.contextRecovery.advanceOperation(agent.id,recovery.id,phase,phase,{automaticMaintenance:true});
      // Drain the retained normal process, including restart-recovered groups,
      // before opening the same native session. No replacement Agent/history.
      const retained = persistentRuntimeForTermination(agent.id);
      if (retained) await retained.session.close();
      await providerProcessAuthority.terminateAgents(new Set([agent.id]), "explicit context recovery drain");
      if (providerProcessAuthority.count({agentId:agent.id}) !== 0) throw new Error("Recovery old-process drain remains pending");
      coordinationV3.contextRecovery.advanceOperation(agent.id,recovery.id,phase,"drained"); phase="drained";
      recoveryControl.phase="native";
      if(recoveryControl.controller.signal.aborted || isClosed() || deletingAgentIds.has(agent.id) || deletingProjectIds.has(project.id))
        throw new Error("Recovery stopped before native input");
      authority = {projectId:project.id,agentId:agent.id,engineId:agent.activeEngine,
        key:`context-recovery:${recovery.id}`,controller:recoveryControl.controller,processes:new Set(),settled:false};
      engineCapabilityDiscoveryAuthorities.add(authority);
      const owner = authority;
      const operation = (async () => {
        assertRecoveryAuthentication();
        const raw = await providerRuntimeOperation("open retained recovery session", () => engine.adapter.openSession!({
          agentId:agent.id,cwd:contract.cwd,resumeSessionId:recovery.providerSessionId,history:[],
          systemPrompt:packet.exactSystemPrompt,model:contract.model,effort:contract.effort,speed:contract.speed,
          dynamicTools:contract.dynamicTools,
          capabilityRestrictions:contract.capabilityRestrictions,
          handleDynamicToolCall:async()=>{throw new Error("Recovery commands have no live Run tool authority");},
          handleElicitation:async()=>({action:"cancel" as const}),
          onRuntimeSpawned:rawHandle=>{
            const handle=providerProcessHandleFacade(rawHandle);
            owner.processes.add({handle});
            providerProcessAuthority.register(handle,{purpose:"context recovery",projectId:project.id,agentId:agent.id});
            if (isClosed() || deletingAgentIds.has(agent.id) || deletingProjectIds.has(project.id) || owner.controller.signal.aborted) {
              owner.controller.abort();
              throw new Error("Recovery interrupted during process admission");
            }
          },onRuntimeRootExit:()=>undefined,signal:owner.controller.signal,
        }));
        const session=providerSessionFacade(raw);
        if (readProviderSessionIdentifier(session)!==recovery.providerSessionId || !session.invokeCommand) throw new Error("Recovery native session changed or has no compaction command");
        if (owner.controller.signal.aborted || isClosed() || deletingAgentIds.has(agent.id) || deletingProjectIds.has(project.id)) throw new Error("Recovery stopped or interrupted by shutdown or deletion");
        if (!retainedPermissionsMatch(agent.id,agent.activeEngine,contract,recovery.sourceRunId))
          throw new Error("Human access changed during recovery admission");
        assertRecoveryAuthentication();
        // Commit before the mutating RPC. A lost acknowledgement is never retried.
        if(policy==='automatic'&&!coordinationV3.contextRecovery.hasPendingMaintenanceInput(recovery))return;
        coordinationV3.contextRecovery.advanceOperation(agent.id,recovery.id,phase,"native_started"); phase="native_started";
        const result=projectProviderCommandResult(await session.invokeCommand("compact"));
        const usage=result.contextUsage;
        if (result.outcome==="completed"&&usage?.providerSessionGeneration===recovery.providerSessionId)
          acceptedUsage={usedTokens:usage.usedTokens,...(usage.windowTokens!==undefined?{windowTokens:usage.windowTokens}:{})};
        // The exact result survives cleanup failures/restart without becoming
        // accepted occupancy until this operation's processes actually exit.
        coordinationV3.contextRecovery.advanceOperation(agent.id,recovery.id,phase,phase,
          {nativeOutcome:result.outcome??"outcome_unknown",...acceptedUsage});
        if (result.outcome!=="completed") throw new Error(result.message ?? "Native compaction outcome is unconfirmed; no replay is permitted");
      })();
      owner.operation=operation;
      await operation;
    } catch (error) {
      if (!reserved && error instanceof RetainedNativeAuthenticationError) throw error;
      failure=publicProviderCommandFailure(error).error;
      app.log.error({providerError:restrictedProviderExceptionLogDetail(error),agentId:agent.id},"Context recovery held");
    } finally {
      const recoveryOperation=activeContextRecoveries.get(agent.id);
      if(recoveryOperation?.id===recovery.id)recoveryOperation.phase="draining";
      // Acceptance follows observed exit of the recovery process too. Persisted
      // native_started after a crash stays held; no native query means no replay.
      const drain = async () => {
        if (!reserved) return;
        if (authority) { authority.settled=true; await closeCapabilityDiscoveryAuthority(authority); }
        await providerProcessAuthority.terminateAgents(new Set([agent.id]), "context recovery completion drain");
        if (providerProcessAuthority.count({agentId:agent.id})!==0) throw new Error("Recovery completion drain remains pending");
      };
      const commitAfterDrain=()=>{
        if(!reserved)return;
        if(coordinationV3.contextRecovery.active(agent.id)?.progress?.phase==='context_accepted'||
            coordinationV3.contextRecovery.reconcileRecordedCompletion(agent.id,recovery.id))return;
        if(acceptedUsage&&!failure&&!activeContextRecoveries.get(agent.id)?.stopped&&!isClosed()&&
            !deletingAgentIds.has(agent.id)&&!deletingProjectIds.has(project.id)) {
          assertRecoveryAuthentication();
          const event=store.recordProviderRecoveryContextUsage(agent.id,recovery.id,acceptedUsage);
          if(!event)throw new Error("Recovery context-usage publication boundary changed");
          const current=coordinationV3.contextRecovery.active(agent.id)!;
          coordinationV3.contextRecovery.advanceOperation(agent.id,recovery.id,current.progress!.phase,"context_accepted",{...acceptedUsage,contextUsageEventSequence:event.seq});
          publish(agent.id,event);
        }else {
          const current=coordinationV3.contextRecovery.active(agent.id)!;
          coordinationV3.contextRecovery.advanceOperation(agent.id,recovery.id,current.progress!.phase,"held",{message:failure??
            (current.progress?.nativeOutcome==='completed'?"Native compaction completed; fresh context occupancy is unavailable":"Recovery stopped before a verified native result")});
        }
      };
      let drained = false;
      try {
        await drain(); drained = true;
        commitAfterDrain();
      } finally {
        if (drained) { activeContextRecoveries.delete(agent.id); activeAgentProviderCommands.delete(agent.id); release(); }
        else {
          if(recoveryOperation?.id===recovery.id)recoveryOperation.phase="cleanup_pending";
          recoveryChanged(agent.id);
          // Retain working-folder use and the admission barrier until exit is observed.
          void (async () => {
            let retryDelayMs=250;
            for (;;) {
              await new Promise<void>(resolve => { const timer=setTimeout(resolve,retryDelayMs); timer.unref?.(); });
              try {
                await drain();
                try { commitAfterDrain(); }
                catch (error) { app.log.error({providerError:restrictedProviderExceptionLogDetail(error),agentId:agent.id},"Recovery cleanup state requires reconciliation"); }
                activeContextRecoveries.delete(agent.id); activeAgentProviderCommands.delete(agent.id); release();recoveryChanged(agent.id); return;
              }
              catch (error) {
                retryDelayMs=Math.min(retryDelayMs*2,5000);
                try { const current=coordinationV3.contextRecovery.active(agent.id),progress=current?.progress;
                  if(current&&progress)coordinationV3.contextRecovery.advanceOperation(agent.id,current.id,progress.phase,progress.phase,
                    {maintenanceAttempts:Math.min(12,(progress.maintenanceAttempts??0)+1),nextMaintenanceAt:new Date(Date.now()+retryDelayMs).toISOString()});
                }catch{}
                app.log.error({providerError:restrictedProviderExceptionLogDetail(error),agentId:agent.id},"Recovery cleanup remains pending");recoveryChanged(agent.id);
              }
            }
          })();
        }
      }
    }
  },
  unavailable:(agentId,projectId)=>isClosed() || branchAdmissionHoldsAgent(store.sqlite, agentId) || chatArchiveBlocksAgent(store.sqlite, agentId) || deletingAgentIds.has(agentId) || deletingProjectIds.has(projectId) ||
    activeAgentProviderCommands.has(agentId) || activeRuns.has(agentId) || Boolean(coordinationV3.activeAgentRun(agentId)) ||
    [...engineCapabilityDiscoveryAuthorities].some(authority=>authority.agentId===agentId),
};
registerContextRecoveryRoutes(app,recoveryContext);

async function deliveryRetryMemoryGuard(
  agent: NonNullable<ReturnType<AgentStore["getAgent"]>>,
  boundary: Parameters<typeof coordinationV3.contextRecovery.requestDeliveryRetry>[0],
  activationId: string,
  handoff: NonNullable<ReturnType<typeof coordinationV3.contextRecovery.interruptedSettingsHandoff>>,
) {
  const memory = localMemoryFor(app);
  const { authorizationOriginRunId: origin, authorizationSignatureHash: signature, sourceRunId } = handoff;
  const blocked = () => new ContextRecoveryConflictError('Earlier memory access could not be verified. Check the Agent’s memory access before trying delivery again.');
  const retirementResetSequence = () => {
    const recovery = coordinationV3.contextRecovery.deliveryRetryObservation(agent.id,activationId);
    if (!recovery?.progress?.reconstructionRolloverId) return undefined;
    if (recovery.sourceRunId !== boundary.sourceRunId || recovery.sourceFence !== boundary.sourceFence ||
        recovery.providerSessionId !== boundary.providerSessionId || recovery.progress.deliveryRetryActivationId !== activationId) throw blocked();
    return coordinationV3.contextRecovery.deliveryRetryRetirementReset(recovery);
  };
  if (memory && origin && signature) {
    const args = [agent.id, agent.conversationId, origin, sourceRunId, boundary.sourceRunId, signature] as const;
    if (!await memory.validateTransitionReads(...args, retirementResetSequence())) throw blocked();
    return () => {
      if (!memory.transitionAuthorizationStillValid(...args, false, retirementResetSequence())) throw blocked();
    };
  }
  const sessionOrigin = store.providerSessionOriginRunId(agent.id, boundary.providerSessionId);
  const guard = () => {
    retirementResetSequence();
    if (origin || signature || !sessionOrigin || hasKnownRetainedMemory(store, agent.id, sessionOrigin, sourceRunId, boundary.providerSessionId) ||
        memory?.legacyPossibleGlobalRevocation(agent.id, agent.conversationId, sessionOrigin)) throw blocked();
  };
  guard();
  return guard;
}

async function prepareDeliveryContextRetry(
  boundary: Parameters<typeof coordinationV3.contextRecovery.requestDeliveryRetry>[0],
  activationId: string,
) {
  const observed=coordinationV3.contextRecovery.deliveryRetryObservation(boundary.agentId,activationId);
  const current=observed?.state==='unsupported_fenced'?observed:undefined;
  if (current && (current.progress?.deliveryRetryActivationId !== activationId ||
      current.projectId !== boundary.projectId || current.sourceRunId !== boundary.sourceRunId ||
      current.sourceFence !== boundary.sourceFence)) return undefined;
  const handoff = coordinationV3.contextRecovery.interruptedSettingsHandoff(boundary, activationId);
  if (!handoff) return undefined;

  const agent = store.getAgent(boundary.agentId);
  if (!agent || workspace.getPreferences().providerAvailability[agent.activeEngine] === false)
    throw new ContextRecoveryConflictError('Enable the Agent’s provider in Settings, then try delivery again.');
  const assertAdmission=()=>{
    const operation=activeContextRecoveries.get(agent.id);
    if(operation){
      if(!operation.stopped&&current?.id===operation.id&&current.progress?.phase==='reserved')return;
      throw new ContextRecoveryConflictError('Delivery recovery cleanup is still active. Try again when it is idle.');
    }
    if(recoveryContext.unavailable(agent.id,boundary.projectId))
      throw new ContextRecoveryConflictError('The Agent is still settling its earlier work. Try delivery again when it is idle.');
    if(observed?.state==='dismissed'&&observed.progress?.reconstructionRolloverId&&
        !store.resumeSessionState(agent.id)&&persistentRuntimeForTermination(agent.id))
      throw new ContextRecoveryConflictError('Old provider generation has not drained');
    if(workspace.listDecisions({projectId:boundary.projectId,agentId:agent.id,status:'pending'}).length)
      throw new ContextRecoveryConflictError('Resolve the Agent’s pending decision, then try delivery again.');
  };
  assertAdmission();
  const engine = engines.get(agent.activeEngine);
  const reconstruction=observed?.progress?.reconstructionRolloverId?observed:undefined;
  if (engine?.authStatus && recoveryContext.blocker?.(agent.id,reconstruction)?.kind === 'authentication') {
    try { await engineAuthStatuses.refresh(agent.activeEngine, engine.authStatus); }
    catch { /* The blocker below distinguishes unknown evidence from successful verification. */ }
  }
  const assertAccess=()=>{
    if(workspace.getPreferences().providerAvailability[agent.activeEngine]===false)
      throw new ContextRecoveryConflictError('Enable the Agent’s provider in Settings, then try delivery again.');
    const blocker=recoveryContext.blocker?.(agent.id,reconstruction);
    if(blocker)throw new ContextRecoveryConflictError(blocker.message);
  };
  assertAccess();
  const assertMemoryCurrent = await deliveryRetryMemoryGuard(agent, boundary, activationId, handoff);

  // Compare-and-reserve alongside the exact delivery receipt, after all awaits.
  return () => {
    assertAdmission();
    assertAccess();
    assertMemoryCurrent();
    return coordinationV3.contextRecovery.requestDeliveryRetry(boundary,activationId,observed);
  };
}

/** Read the old contract as evidence only. Neither its tools nor its provider
 * session is used by canonical reconstruction. */
async function retiredBrowserReconstructionProof(recovery:ProviderContextRecoveryRequest) {
  const opts=context.opts;
  const agent=store.getAgent(recovery.agentId);
  const project=agent&&store.getChatContext(agent.conversationId);
  const frozen=recovery.progress?.retiredBrowserReconstruction;
  const packet=frozen ? store.getProviderInput(frozen.packetId,true) : store.acceptedProviderSessionInput(recovery.agentId,true);
  const contract=packet?.sourceManifest.schemaVersion===3?packet.sourceManifest.normalRuntimeContract:undefined;
  if(opts?.managedBrowserPolicy?.mode!=='off'||!agent||!project||!packet?.exactSystemPrompt||!contract||
     agent.activeEngine!=='codex'||contract.engineId!==agent.activeEngine||project.id!==recovery.projectId||
     recovery.scopeKey!==`conversation:${agent.conversationId}` || agent.workingCopy.state!=='ready'||
     contract.workingCopyId!==agent.workingCopy.id||contract.cwd!==agent.workingCopy.rootPath||
     contract.contractHash!==recovery.toolContractHash||!Array.isArray(contract.dynamicTools)||
     !runtimeToolsRequireManagedBrowser(contract.dynamicTools)||
     !retainedPermissionsMatch(agent.id,agent.activeEngine,contract,recovery.sourceRunId))return;
  // A retired browser is the only permitted difference. Require an exact
  // accepted packet and an acknowledged opening before relying on its history.
  if(!store.sqlite.prepare(`SELECT 1 FROM scheduler_runs r JOIN scheduler_prompt_injections i
        ON i.run_id=r.id AND i.kind='turn' AND i.state='acknowledged'
      WHERE r.id=? AND r.agent_id=? AND r.project_id=? AND r.scope_key=? AND r.provider_session_id=?
      AND r.fencing_token<=?`).get(packet.executionId,agent.id,project.id,recovery.scopeKey,recovery.providerSessionId,recovery.sourceFence))return;
  const adapter=engines.get('codex')?.adapter;
  if(!adapter || Object.getPrototypeOf(adapter)!==CodexAdapter.prototype || Object.hasOwn(adapter,'openSession'))return;
  const authorized=coordinationV3.contextRecovery.pendingMaintenanceInputIds(recovery);
  const activationId=frozen?.activationId??authorized.find(id=>independentProviderSwitchInput(store,agent,id));
  if(!activationId||!authorized.includes(activationId)||!independentProviderSwitchInput(store,agent,activationId))return;
  const entry=store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(activationId) as {payload_json:string};
  const prefs=workspace.getPreferences();
  if(prefs.providerAvailability.codex===false)return;
  const {targetModel,targetEffort,targetSpeed}=settingsTransitionTarget(agent,project,adapter,prefs,
    context.cachedModelOptions(adapter,project.id),JSON.parse(entry.payload_json).dispatch);
  if(!targetModel||targetModel!==contract.model||targetEffort!==contract.effort||targetSpeed!==(contract.speed??'standard'))return;
  const memory=localMemoryFor(app);
  const origin=store.providerSessionOriginRunId(agent.id,recovery.providerSessionId)??packet.executionId;
  if(hasKnownRetainedMemory(store,agent.id,origin,recovery.sourceRunId,recovery.providerSessionId)||
     memory?.legacyPossibleGlobalRevocation(agent.id,agent.conversationId,origin))return;
  const policy=new CapabilityPolicyStore(store.sqlite).resolveForAgent(agent.id);
  const restrictions=runtimeRestrictions(policy,'codex');
  const approvals=effectiveConnectedToolApprovals('codex',prefs.connectedToolApprovals,restrictions);
  const tools=(off:boolean)=>filterRuntimeToolsForCapabilities([...providerDynamicTools(Boolean(memory),
    computerUseToolEnabled(prefs,'codex'),assistantToolsEnabled(prefs,agent.id),off),PONDEROSA_HISTORY_TOOL],policy);
  if(JSON.stringify(tools(false))!==JSON.stringify(retainedRuntimeTools(contract)))return;
  const hash=(off:boolean)=>effectiveProviderToolHash(providerToolContractHash(tools(off),communicationV3SessionPrompt(off)),
    Boolean(policy.restrictedCapabilityIds.length),restrictions,approvals);
  const oldHash=settingsHandoffContractHash(contract,hash(false),createHash('sha256').update(packet.exactSystemPrompt).digest('hex'),
    recovery.scopeKey,contract.contractHash);
  if(oldHash!==contract.contractHash)return;
  const fingerprint=()=>transitionFingerprint({app,opts,store,workspace,engineAuthStatuses},project.id,agent.id,activationId);
  const before=fingerprint();
  const authCurrent=engineAuthStatuses.captureAuthentication('codex');
  const oldPrompt=await transitionSystemPrompt(agent,project,prefs,opts,false);
  if(runtimePromptCompatibilityHash(oldPrompt)!==runtimePromptCompatibilityHash(packet.exactSystemPrompt))return;
  const targetPromptHash=runtimePromptCompatibilityHash(await transitionSystemPrompt(agent,project,prefs,opts,true));
  if(before!==fingerprint()||!authCurrent())return;
  assertRetainedNativeAuthentication(contract,engineAuthStatuses.snapshot('codex'));
  return {activationId,packetId:packet.executionId,targetHash:hash(true),targetPromptHash};
}

// A bounded native attempt without usable telemetry cannot repair itself by
// polling. Reserve the exact canonical boundary once, then retire its generation.
const reconstructRecovery=async(recovery:import("@ponderosa/core").ProviderContextRecoveryRequest)=>{
  const agentId=recovery.agentId;
  if(recoveryContext.unavailable(agentId,recovery.projectId)||activeContextRecoveries.has(agentId))return;
  const release=workingCopies.beginUse(agentId);
  const operation:ContextRecoveryOperation={id:recovery.id,controller:new AbortController(),phase:"draining"};
  activeContextRecoveries.set(agentId,operation);activeAgentProviderCommands.add(agentId);
  const retiredBrowser=recovery.progress?.retiredBrowserReconstruction;
  const verifyRetirement=async(current:ProviderContextRecoveryRequest)=>{
    if(retiredBrowser && JSON.stringify(await retiredBrowserReconstructionProof(current))!==JSON.stringify(retiredBrowser))
      throw new ContextRecoveryConflictError('Retired browser contract or independent input changed');
  };
  const assertCurrent=()=>{
    const current=coordinationV3.contextRecovery.active(agentId),agent=store.getAgent(agentId);
    if(!agent||current?.id!==recovery.id||isClosed()||operation.stopped||deletingAgentIds.has(agentId)||deletingProjectIds.has(recovery.projectId)||
      activeRuns.has(agentId)||coordinationV3.activeAgentRun(agentId)||
      workspace.listDecisions({projectId:recovery.projectId,agentId,status:"pending"}).length||(!retiredBrowser&&recoveryContext.blocker?.(agentId)))
      throw new ContextRecoveryConflictError('Canonical recovery access or active owner changed');
    coordinationV3.contextRecovery.assertReconstruction(agentId,recovery.id,current.progress?.reconstructionRolloverId);
    if (retiredBrowser && !retiredBrowserHistoryIsComplete(store,coordinationV3,current))
      throw new ContextRecoveryConflictError('Earlier provider input has incomplete source proof for browser retirement');
    return {agent,current};
  };
  try {
    let {agent,current}=assertCurrent();
    const project=store.getChatContext(agent.conversationId);
    if(!project||project.id!==recovery.projectId)throw new ContextRecoveryConflictError('Recovery project changed');
    const copy=await workingCopies.resolve(agent,project);
    workingCopies.assertRunAdmission(agentId,copy);
    ({agent,current}=assertCurrent());
    await verifyRetirement(current);
    ({agent,current}=assertCurrent());
    if(copy.id!==agent.workingCopy.id||copy.rootPath!==agent.workingCopy.rootPath)throw new ContextRecoveryConflictError('Recovery working folder changed');
    let assertMemoryCurrent: (() => void) | undefined;
    if (current.progress?.deliveryRetryActivationId) {
      const handoff = coordinationV3.contextRecovery.interruptedSettingsHandoff(current, current.progress.deliveryRetryActivationId);
      if (!handoff) throw new ContextRecoveryConflictError('Interrupted settings handoff changed before delivery recovery');
      assertMemoryCurrent = await deliveryRetryMemoryGuard(agent, current, current.progress.deliveryRetryActivationId, handoff);
      ({agent,current}=assertCurrent());
      assertMemoryCurrent();
    }
    let rolloverId=current.progress?.reconstructionRolloverId;
    if(!rolloverId){
      const ids=store.acceptedProviderSessionCommunicationEventIds(agentId);
      if(!ids)throw new ContextRecoveryConflictError('Exact canonical recovery history is unavailable');
      const conversationId=recovery.scopeKey.startsWith('conversation:')?recovery.scopeKey.slice('conversation:'.length):undefined;
      const pressure=evaluateContextRolloverPressure({usedTokens:workspace.getPreferences().contextRolloverTokens},workspace.getPreferences());
      const boundary=store.bindContextRolloverBoundary({agentId,...(conversationId?{currentConversationId:conversationId}:{}),
        submittedCommunicationEventIds:ids,maxUtf8Bytes:Math.min(pressure.lowWaterMark,MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES)});
      // The rollover and backlink commit together; never refreeze this tail on restart.
      rolloverId=coordinationV3.requestContextRollover({projectId:recovery.projectId,agentId,
        oldProviderSessionId:recovery.providerSessionId,providerSessionGeneration:recovery.providerSessionId,
        recoveryReconstruction:{recoveryId:recovery.id},threshold:pressure.threshold,lowWaterMark:pressure.lowWaterMark,
        sourceRunId:recovery.sourceRunId,scopeKey:recovery.scopeKey,...(conversationId?{conversationId}:{}),
        sourceActivationIds:coordinationV3.activationIdsAttachedToRun(recovery.sourceRunId,agentId),
        compactionCutoffOrdinal:boundary.canonicalOrdinal,compactionCutoffEventId:boundary.communicationEventId,recentTail:boundary.recentTail}).rollover.id;
    }
    if(!await retireCompletedContextRolloverSession({agentId,projectId:recovery.projectId,rolloverId,providerSessionGeneration:recovery.providerSessionId}))
      throw new ContextRecoveryConflictError('Old recovery runtime cleanup remains pending');
    // Restart-recovered children may have no in-memory session wrapper.
    await providerProcessAuthority.terminateAgents(new Set([agentId]),'canonical recovery generation retirement');
    await verifyRetirement(assertCurrent().current);
    store.sqlite.transaction(()=>{
      assertCurrent();
      assertMemoryCurrent?.();
      if(providerProcessAuthority.count({agentId})!==0||persistentRuntimeForTermination(agentId))
        throw new ContextRecoveryConflictError('Old recovery runtime or children remain');
      coordinationV3.contextRecovery.completeReconstruction(agentId,recovery.id,rolloverId!);
    })();
    recoveryChanged(agentId);notifyScheduler();
  } finally {
    await operation.stopCleanup?.catch(()=>{ /* The Stop response reports pending cleanup. */ });
    if(activeContextRecoveries.get(agentId)===operation)activeContextRecoveries.delete(agentId);
    activeAgentProviderCommands.delete(agentId);release();
    if(operation.stopped)recoveryChanged(agentId);
  }
};

// Waiting behind another tracked maintenance operation is routine recovery,
// provided the same canonical input/session remains eligible and no real
// decision, access failure or exhausted pre-submission policy requires attention.
context.contextRecoveryMaintenance.recovering=agentId=>{
  const agent=store.getAgent(agentId),recovery=coordinationV3.contextRecovery.active(agentId),
    boundary=recovery??store.uncertainProviderContextRecoveryBoundary(agentId);
  if(!agent||!boundary||isClosed()||chatArchiveBlocksAgent(store.sqlite, agentId)||deletingAgentIds.has(agentId)||deletingProjectIds.has(agent.projectId)||
      (!recovery?.progress?.deliveryRetryActivationId && engines.get(agent.activeEngine)?.adapter.contextRecoverySupport?.status!=="managed_compaction")||
      recoveryContext.blocker?.(agentId)||workspace.listDecisions({projectId:agent.projectId,agentId,status:"pending"}).length||
      !(recovery?.progress?.deliveryRetryActivationId || coordinationV3.contextRecovery.hasPendingMaintenanceInput({...boundary,agentId})))return false;
  if(recovery?.progress?.deliveryRetryActivationId&&recovery.progress.phase!=='reserved')return false;
  return recovery?.progress?.phase==='context_accepted'||Boolean(recovery?.progress?.nativeInvoked && (recovery.progress.maintenanceAttempts??0)<12)||
    !recovery?.progress?.nativeInvoked&&(recovery?.progress?.maintenanceAttempts??0)<3;
};

// The scheduler owns lifecycle maintenance; a browser never starts or polls it.
const coldRecoveryAuthChecks = new Set<string>();
context.contextRecoveryMaintenance.reconcile=async()=>{
  if(isClosed())return;
  let candidates:{agent_id:string}[];
  const deferFailedRead=()=>new Promise<void>(resolve=>{const timer=setTimeout(resolve,5000);timer.unref?.();});
  try { candidates=store.sqlite.prepare(`SELECT agent_id FROM provider_context_recovery_requests WHERE state='unsupported_fenced'
    UNION SELECT a.agent_id FROM agent_activations a
    JOIN activation_sources held ON held.activation_id=a.id AND held.source_kind='settings_transition_reservation_wait'
    WHERE a.kind='human_message' AND a.state IN ('pending','retry_pending') LIMIT 1000`).all() as {agent_id:string}[]; }
  catch(error){app.log.error({exception:restrictedInternalExceptionDiagnostic(error)},"Context maintenance read unavailable");await deferFailedRead();return;}
  let failedRead=false;
  let startedNativeMaintenance=false;
  for(const {agent_id:agentId} of candidates) {
    if(isClosed())return;
    let recovery:ReturnType<typeof coordinationV3.contextRecovery.active>;
    try {
    const agent=store.getAgent(agentId);
    recovery=coordinationV3.contextRecovery.active(agentId);
    if(!agent||chatArchiveBlocksAgent(store.sqlite, agentId)||deletingAgentIds.has(agentId)||deletingProjectIds.has(agent.projectId)||
        activeContextRecoveries.has(agentId)||recoveryContext.unavailable(agentId,agent.projectId))continue;
    const stopped=store.stoppedProviderSessionBoundary(agentId);
    const canStartStoppedMaintenance=stopped?.cleanupConfirmed && !startedNativeMaintenance &&
      engines.get(agent.activeEngine)?.adapter.contextRecoverySupport?.status==='managed_compaction' &&
      coordinationV3.activeRunCount()<workspace.getPreferences().maxConcurrentAgentRuns &&
      !recoveryContext.blocker?.(agentId) && !workspace.listDecisions({projectId:agent.projectId,agentId,status:'pending'}).length;
    if(!recovery&&canStartStoppedMaintenance&&stopped){
      const boundary={...stopped,sourceRunId:stopped.executionId,sourceFence:stopped.fencingToken};
      if(coordinationV3.contextRecovery.hasPendingMaintenanceInput(boundary))
        recovery=coordinationV3.contextRecovery.requestMaintenance(boundary).request;
    }
    if(!recovery||recovery.state!=='unsupported_fenced')continue;
    const progress=recovery.progress;
    if(progress?.nextMaintenanceAt&&Date.parse(progress.nextMaintenanceAt)>Date.now())continue;
    const canRetireBrowser=context.opts?.managedBrowserPolicy?.mode==='off' && agent.activeEngine==='codex' &&
      !progress?.nativeInvoked && !progress?.deliveryRetryActivationId &&
      coordinationV3.contextRecovery.hasPendingMaintenanceInput(recovery);
    const retained=canRetireBrowser&&!progress?.reconstructionRolloverId?store.acceptedProviderSessionInput(agentId,true):undefined;
    const retainedContract=retained?.sourceManifest.schemaVersion===3?retained.sourceManifest.normalRuntimeContract:undefined;
    if(canRetireBrowser && (progress?.retiredBrowserReconstruction || retiredBrowserContract(retainedContract))) {
      if(workspace.listDecisions({projectId:agent.projectId,agentId,status:'pending'}).length)continue;
      const engine=engines.get(agent.activeEngine);
      if(engine?.authStatus&&!engineAuthStatuses.snapshot(agent.activeEngine).observedAt&&!coldRecoveryAuthChecks.has(agent.activeEngine)){
        coldRecoveryAuthChecks.add(agent.activeEngine);
        await engineAuthStatuses.read(agent.activeEngine,engine.authStatus);
      }
      if(!progress?.retiredBrowserReconstruction){
        const proof=await retiredBrowserReconstructionProof(recovery);
        if(!proof || !retiredBrowserHistoryIsComplete(store,coordinationV3,recovery))continue;
        coordinationV3.contextRecovery.reserveRetiredBrowserReconstruction(agentId,recovery.id,proof);
        recovery=coordinationV3.contextRecovery.active(agentId)!;
      }
      await reconstructRecovery(recovery);
      continue;
    }
    const pendingInput=coordinationV3.contextRecovery.hasPendingMaintenanceInput(recovery);
    if(progress?.deliveryRetryActivationId){
      if(progress.phase!=='reserved'||(progress.maintenanceAttempts??0)>=3||recoveryContext.blocker?.(agentId)||
         workspace.listDecisions({projectId:agent.projectId,agentId,status:'pending'}).length)continue;
      await reconstructRecovery(recovery);
      continue;
    }
    if(!pendingInput&&!progress?.automaticMaintenance&&!progress?.reconstructionRolloverId&&providerProcessAuthority.count({agentId})===0)continue;
    if(!pendingInput&&!progress?.nativeInvoked)continue;
    if(workspace.listDecisions({projectId:agent.projectId,agentId,status:"pending"}).length)continue;
    let blocker=recoveryContext.blocker?.(agentId);
    const engine=engines.get(agent.activeEngine);
    if(blocker?.kind==='authentication' && engine?.authStatus &&
      (progress?.nativeInvoked || progress?.reconstructionRolloverId || progress?.phase==='context_accepted') &&
      !engineAuthStatuses.snapshot(agent.activeEngine).observedAt && !coldRecoveryAuthChecks.has(agent.activeEngine)) {
      // Restart drops the in-memory auth observation. Let existing durable work
      // obtain one current observation without repeatedly probing a genuine hold.
      coldRecoveryAuthChecks.add(agent.activeEngine);
      await engineAuthStatuses.read(agent.activeEngine,engine.authStatus);
      blocker=recoveryContext.blocker?.(agentId);
    }
    if(blocker)continue;
    const canCompact=pendingInput && canStartStoppedMaintenance && recovery.sourceRunId===stopped?.executionId &&
      recovery.id===coordinationV3.contextRecovery.byKey(agentId,`maintenance:${recovery.sourceRunId}:${recovery.sourceFence}`)?.id &&
      (!progress || ['reserved','drained'].includes(progress.phase)) && (progress?.maintenanceAttempts??0)<3;
    if(!canCompact && !progress?.nativeInvoked && !progress?.reconstructionRolloverId && progress?.phase!=='context_accepted')continue;
      if(canCompact) {
        startedNativeMaintenance=true;
        await recoveryContext.recover?.(recovery,'automatic');
      } else if(progress?.nativeInvoked) {
        // Prefer exact recorded evidence; missing telemetry never authorizes another compact.
        if(!progress.reconstructionRolloverId&&providerProcessAuthority.count({agentId})>0)await recoveryContext.stopRecovery?.(agentId,recovery.id);
        coordinationV3.contextRecovery.reconcileRecordedCompletion(agentId,recovery.id);
        const measured=coordinationV3.contextRecovery.active(agentId)?.progress;
        if(measured?.phase!=="context_accepted"&&measured?.nativeOutcome==='completed'&&measured.usedTokens!==undefined&&
            providerProcessAuthority.count({agentId})===0&&!recoveryContext.blocker?.(agentId)) {
          const event=store.recordProviderRecoveryContextUsage(agentId,recovery.id,{usedTokens:measured.usedTokens,...(measured.windowTokens!==undefined?{windowTokens:measured.windowTokens}:{})});
          if(event){publish(agentId,event);coordinationV3.contextRecovery.reconcileRecordedCompletion(agentId,recovery.id);}
        }
        const unmeasured=coordinationV3.contextRecovery.active(agentId);
        if(unmeasured?.progress?.nativeInvoked&&unmeasured.progress.phase!=='context_accepted')await reconstructRecovery(unmeasured);
      }
      const observed=coordinationV3.contextRecovery.active(agentId);
      if(observed?.progress?.phase==='context_accepted'&&(pendingInput||observed.progress.automaticMaintenance)&&recoveryContext.settle?.(observed)) {
        recoveryChanged(agentId);notifyScheduler();continue;
      }
      if(observed) {
        if(!observed.progress)coordinationV3.contextRecovery.reserveOperation(agentId,observed.id);
        const pending=coordinationV3.contextRecovery.active(agentId)!;
        if(pending.progress){const attempts=Math.min(12,(pending.progress.maintenanceAttempts??0)+1);
          coordinationV3.contextRecovery.advanceOperation(agentId,pending.id,pending.progress.phase,pending.progress.phase,
            {maintenanceAttempts:attempts,nextMaintenanceAt:new Date(Date.now()+Math.min(500*2**attempts,5000)).toISOString()});}
      }
    }catch(error){
      app.log.error({agentId,exception:restrictedInternalExceptionDiagnostic(error)},"Automatic context maintenance remains held");
      try {
        const observed=coordinationV3.contextRecovery.active(agentId),progress=observed?.progress;
        if(recovery&&(observed?.id!==recovery.id||progress?.deliveryRetryAttemptId!==recovery.progress?.deliveryRetryAttemptId)||
           progress?.deliveryRetryActivationId&&progress.phase==='held')continue;
        if(observed&&progress){const attempts=Math.min(12,(progress.maintenanceAttempts??0)+1);
          coordinationV3.contextRecovery.advanceOperation(agentId,observed.id,progress.phase,progress.phase,
            {maintenanceAttempts:attempts,nextMaintenanceAt:new Date(Date.now()+Math.min(500*2**attempts,5000)).toISOString()});
          if(progress.deliveryRetryActivationId && attempts===3)recoveryChanged(agentId);
        } else failedRead=true;
      }catch{failedRead=true;}
    }
  }
  // Keep the existing tracked scheduler job owned during a storage outage;
  // no per-tick retry flood or second timer loop, and other candidates ran first.
  if(failedRead)await deferFailedRead();
};

for (const action of ['pause','resume'] as const) app.post<{Params:{id:string};Body:{targetRunId?:string;pauseId?:string;idempotencyKey?:string}}>(`/api/agents/:id/${action}`,async(request,reply)=>{
  const body=request.body;
  const key=body?.idempotencyKey?.trim(),target=action==='pause'?body?.targetRunId?.trim():body?.pauseId?.trim();
  if(!key||key.length>200||!target||target.length>200)return reply.code(400).send({error:'Exact target and idempotencyKey are required'});
  if(!store.getAgent(request.params.id))return reply.code(404).send({error:'Agent not found'});
  if (chatArchiveBlocksAgent(store.sqlite, request.params.id)) return reply.code(409).send({ error: "Restore the Chat before changing Run state" });
  try {
    const result=action==='pause'?coordinationV3.pauseAgentRun({agentId:request.params.id,runId:target,idempotencyKey:key}):coordinationV3.resumeAgentRun({agentId:request.params.id,pauseId:target,idempotencyKey:key});
    notifyScheduler();publishMessageDeliveryChanged(request.params.id);
    return {accepted:true,...(result??{})};
  } catch(error){return reply.code(409).send({error:error instanceof Error?error.message:String(error)});}
});

function stopRun(agentId: string, targetRunId: string, idempotencyKey: string) {
  const current = activeRuns.get(agentId);
  let result: ReturnType<CoordinationV3Store["cancelAgentRun"]>;
  try {
    result = coordinationV3.cancelAgentRun({
      agentId,
      idempotencyKey,
      expectedRunId: targetRunId,
    });
  } catch (error) {
    if (error instanceof CoordinationIdempotencyConflictError) {
      return { status: 409 as const, body: {
        error: "the cancellation key belongs to a different Run",
        cancelled: false,
        replayed: false,
      }};
    }
    throw error;
  }
  if (!result.cancelled) {
    const authoritative = coordinationV3.agentSnapshot(agentId).activeRun;
    return { status: 409 as const, body: {
      error: "the targeted Run is no longer active",
      cancelled: false,
      replayed: result.replayed,
      ...(authoritative ? { currentRunId: authoritative.id } : {}),
    }};
  }
  const ownedTarget = current && current.runId === result.runId ? current : undefined;
  if (!result.replayed && ownedTarget) {
    // The scheduler cancellation is already canonical at this point. Reflect
    // that loss of live execution authority immediately so health projections
    // do not keep advertising a responding Run while process teardown drains.
    ownedTarget.ownershipState = "cancelling";
    // A rollover requested by this exact Run is part of the cancelled work,
    // not an independent queued user instruction. Do not let it immediately
    // manufacture a successor after the operator stops the Run.
    scheduledSessionRollovers.delete(agentId);
    const abandonedHandoff = store.continuationHandoffForRun(agentId, result.runId!);
    if (abandonedHandoff && !abandonedHandoff.consumedAt) {
      store.consumeContinuationHandoff(agentId, abandonedHandoff.id, result.runId!);
    }
    void closeRunBrowser(agentId, ownedTarget, "run_cancelled");
  }
  if (!result.replayed && ownedTarget && store.getAgent(agentId)) {
    const lifecycle = store.appendEvent(agentId, {
      type: "agent_lifecycle", status: "cancelled", reason: "agent_cancelled",
      executionId: result.runId!,
    });
    publish(agentId, lifecycle);
  }
  notifyScheduler();
  publishMessageDeliveryChanged(agentId);
  return { status: 200 as const, body: { cancelled: true, replayed: result.replayed } satisfies CancelAgentRunResponse };
}

app.post<{ Params: { id: string }; Body?: CancelAgentRunRequest }>("/api/agents/:id/cancel", async (request, reply) => {
  const idempotencyKey = request.body?.idempotencyKey?.trim();
  const targetRunId = request.body?.targetRunId?.trim();
  if (!idempotencyKey || idempotencyKey.length > 200 || !targetRunId || targetRunId.length > 200) {
    return reply.code(400).send({ error: "targetRunId and an idempotencyKey of at most 200 characters are required" });
  }
  const result = stopRun(request.params.id, targetRunId, idempotencyKey);
  return reply.code(result.status).send(result.body);
});

app.post<{
  Params: { projectId: string };
  Body: { engineId?: string; model?: string; effort?: string; name?: string; argumentsText?: string };
}>("/api/projects/:projectId/provider-commands", async (request, reply) => {
  const project = store.getProject(request.params.projectId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const engineId = request.body?.engineId?.trim() ?? "";
  const engine = engines.get(engineId);
  if (!engine) return reply.code(400).send({ error: "unknown engine" });
  const name = request.body?.name?.trim().replace(/^\/+/, "") ?? "";
  if (name === "native-model") return reply.code(409).send({ error: "Change the model in Agent Settings to start a fresh provider session" });
  if (name === "native-permission-mode") return reply.code(409).send({ error: "Use Agent Settings native controls to change the retained runtime" });
  const argumentsText = request.body?.argumentsText?.trim();
  if (!name || (request.body?.argumentsText !== undefined && typeof request.body.argumentsText !== "string")) {
    return reply.code(400).send({ error: "provider command name and optional argumentsText are required" });
  }
  if (engine.adapter.providerUsageCommand?.name === name) {
    if (argumentsText) return reply.code(400).send({ error: `/${name} does not accept arguments` });
    try {
      return {
        invoked: true,
        name,
        usage: await providerUsageState(engine, "stale"),
      };
    } catch (error) {
      return reply.code(409).send(publicProviderCommandFailure(error));
    }
  }
  if (name.startsWith("goal")) return reply.code(409).send({ error: "Native goal operations require an individual Agent’s live accepted session" });
  if (!engine.adapter.openSession) {
    return reply.code(409).send({ error: "this provider cannot open a command-only session" });
  }
  const selection = concreteRuntimeSelection(engine.adapter, [
    { model: request.body?.model, effort: request.body?.effort },
    project.defaultEngine === engineId ? { model: project.defaultModel, effort: project.defaultEffort } : undefined,
    workspace.getPreferences().engineDefaults?.[engineId],
  ], cachedModelOptions(engine.adapter, project.id));
  const authority: CapabilityDiscoveryAuthority = {
    projectId: project.id,
    engineId,
    key: `project-provider-command:${project.id}:${randomUUID()}`,
    controller: new AbortController(),
    processes: new Set(),
    settled: false,
  };
  const registerProcess = (handle: RuntimeProcessHandle): void => {
    handle = providerProcessHandleFacade(handle);
    const state: CapabilityDiscoveryProcess = { handle };
    authority.processes.add(state);
    providerProcessAuthority.register(handle, {
      purpose: `${engineId} Project provider command`,
      projectId: project.id,
    });
    if (isClosed() || deletingProjectIds.has(project.id) || authority.controller.signal.aborted) {
      void closeCapabilityDiscoveryProcess(state).catch((error) => {
        app.log.error({
          providerError: restrictedProviderExceptionLogDetail(error),
          projectId: project.id,
        }, "project provider-command process cleanup remains pending");
      });
    }
  };
  let invocation: { catalog: EngineCapabilities; message?: string } | undefined;
  const operation = Promise.resolve().then(async () => {
    const rawSession = await providerRuntimeOperation("open provider command session", () => engine.adapter.openSession!({
      agentId: `project-command:${project.id}:${randomUUID()}`,
      cwd: project.hostPath,
      history: [],
      model: selection.model,
      effort: selection.effort,
      onRuntimeSpawned: registerProcess,
      onRuntimeRootExit: () => undefined,
      onCapabilitiesChanged: () => reportRuntimeCapabilitiesChanged(project.id, engineId),
      onProviderAccountChanged: () => reportProviderAccountChanged(engineId),
      signal: authority.controller.signal,
    }));
    const session = providerSessionFacade(rawSession);
    const catalog = session.capabilities
      ? projectProviderCapabilities(await session.capabilities())
      : {
          steering: false,
          persistentSessions: false,
          commands: [],
          mcpServers: [],
          composerCapabilities: [],
        };
    const command = catalog.commands.find((candidate) => candidate.name === name);
    if (!session.capabilities || !session.invokeCommand) {
      throw new Error("this provider does not support structured runtime commands");
    }
    if (!command || command.invocation !== "runtime" || command.status !== "available") {
      const error = new Error(command?.unavailableReason ?? `/${name} is no longer available`);
      Object.assign(error, { catalogVersion: catalog.catalogVersion });
      throw error;
    }
    const result = projectProviderCommandResult(await session.invokeCommand(name, argumentsText));
    invocation = { catalog, ...(result.message ? { message: result.message } : {}) };
    return catalog;
  });
  authority.operation = operation;
  engineCapabilityDiscoveryAuthorities.add(authority);
  try {
    await operation;
    reportRuntimeCapabilitiesChanged(project.id, engineId);
    return {
      invoked: true,
      name,
      catalogVersion: invocation?.catalog.catalogVersion,
      ...(invocation?.message ? { message: invocation.message } : {}),
    };
  } catch (error) {
    return reply.code(409).send(publicProviderCommandFailure(error));
  } finally {
    authority.settled = true;
    try {
      await closeCapabilityDiscoveryAuthority(authority);
    } catch (error) {
      app.log.error({
        providerError: restrictedProviderExceptionLogDetail(error),
        projectId: project.id,
      }, "project provider-command process cleanup remains pending");
    }
  }
});

app.post<{ Params: { id: string }; Body: { name?: string; argumentsText?: string } }>(
  "/api/agents/:id/provider-commands",
  async (request, reply) => {
    const agent = store.getAgent(request.params.id);
    if (!agent) return reply.code(404).send({ error: "agent not found" });
    if (branchAdmissionHoldsAgent(store.sqlite, agent.id)) return reply.code(409).send({ error: "Branch admission is held by the host" });
    if (chatArchiveBlocksAgent(store.sqlite, agent.id)) return reply.code(409).send({ error: "Restore the Chat before using provider commands" });
    if(coordinationV3.contextRecovery.active(agent.id)) return reply.code(409).send({code:"context_recovery_held",error:"An explicit context recovery hold is active"});
    if(new NativeHistoryAuthority(store).held(agent.id))return reply.code(409).send({error:"Native history operation is prepared or uncertain"});
    if(activeAgentProviderCommands.has(agent.id)) return reply.code(409).send({error:"An Agent provider command is already active",retryable:false});
    activeAgentProviderCommands.add(agent.id);
    let holdAgentCommandBarrier = false;
    try {
    if(store.sqlite.prepare("SELECT 1 FROM agent_run_pauses WHERE agent_id=? AND state IN ('paused','resume_requested')").get(agent.id))
      return reply.code(409).send({error:'Agent is paused; Resume or Stop before a provider command'});
    const project = store.getChatContext(agent.conversationId);
    if (!project || project.id !== agent.projectId) return reply.code(409).send({ error: "Agent Chat context is unavailable" });
    const engine = engines.get(agent.activeEngine);
    if (!engine) return reply.code(400).send({ error: "unknown engine" });
    const name = request.body?.name?.trim().replace(/^\/+/, "") ?? "";
    if (name === "native-model") return reply.code(409).send({ error: "Change the model in Agent Settings to start a fresh provider session" });
    if (name === "native-permission-mode") return reply.code(409).send({ error: "Use Agent Settings native controls to change the retained runtime" });
    const argumentsText = request.body?.argumentsText?.trim();
    if (!name || (request.body?.argumentsText !== undefined && typeof request.body.argumentsText !== "string")) {
      return reply.code(400).send({ error: "provider command name and optional argumentsText are required" });
    }
    if (engine.adapter.providerUsageCommand?.name === name) {
      if (argumentsText) return reply.code(400).send({ error: `/${name} does not accept arguments` });
      try {
        return {
          invoked: true,
          name,
          usage: await providerUsageState(engine, "stale"),
        };
      } catch (error) {
        return reply.code(409).send(publicProviderCommandFailure(error));
      }
    }
    if (context.opts?.managedBrowserPolicy?.mode === "off") {
      const accepted = store.acceptedProviderSessionInput(agent.id);
      if (accepted?.sourceManifest.schemaVersion === 3 && retiredBrowserContract(accepted.sourceManifest.normalRuntimeContract))
        return reply.code(503).send({ code: "managed_browser_disabled", error: retiredBrowserMessage });
    }
    const invoke = async (session: RuntimeSession, retainedInvocation = true): Promise<{ catalog: EngineCapabilities; message?: string; outcome?: "completed" | "failed" | "outcome_unknown"; goal?: import("@ponderosa/core").NativeGoalSnapshot | null; goalCleared?: boolean }> => {
      const retainedExecutionId = retainedInvocation ? assertRetainedCommand(agent.id, session) : undefined;
      const catalog = session.capabilities
        ? projectProviderCapabilities(await session.capabilities())
        : {
            steering: false,
            persistentSessions: false,
            commands: [],
            mcpServers: [],
            composerCapabilities: [],
          };
      const command = catalog.commands.find((candidate) => candidate.name === name);
      if (activeRuns.has(agent.id) || coordinationV3.activeAgentRun(agent.id)) {
        throw new Error("structured provider commands require an idle runtime");
      }
      if (!session.capabilities || !session.invokeCommand) {
        throw new Error("this provider does not support structured runtime commands");
      }
      if (!command || command.invocation !== "runtime" || command.status !== "available") {
        const error = new Error(command?.unavailableReason ?? `/${name} is no longer available`);
        Object.assign(error, { catalogVersion: catalog.catalogVersion });
        throw error;
      }
      if(coordinationV3.contextRecovery.active(agent.id)) throw new NativeContextUnavailableError("An explicit context recovery hold is active");
      if (retainedInvocation) assertRetainedCommand(agent.id, session, retainedExecutionId);
      const commandBoundary = name === "compact" ? store.providerCommandContextBoundary(agent.id) : undefined;
      const invocationId = randomUUID();
      if (name === "compact") {
        if (!commandBoundary || readProviderSessionIdentifier(session) !== commandBoundary.providerSessionId) {
          throw new NativeContextUnavailableError("Native /compact requires the accepted compatible provider runtime. Use Context Refresh to rebuild this Agent's context.");
        }
        // Persist before the asynchronous provider call: an acknowledgement,
        // rejection or lost reply cannot certify the old context measurement.
        // This internal, payload-free event never enters Chat or public SSE.
        if (!store.beginProviderCommandContextMutation(agent.id, commandBoundary, invocationId)) {
          throw new NativeContextUnavailableError("A previous native operation or unfinished work has unconfirmed context. Do not repeat Compact; use Context Refresh after resolving any pending work.");
        }
      }
      if (name.startsWith("goal")) {
        const accepted = store.acceptedProviderSessionInput(agent.id);
        const contract = accepted?.sourceManifest.schemaVersion === 3 ? accepted.sourceManifest.normalRuntimeContract : undefined;
        const saved = store.resumeSessionState(agent.id);
        if (!saved || !contract || contract.engineId !== agent.activeEngine || saved.toolContractHash !== contract.contractHash ||
            saved.sessionId !== readProviderSessionIdentifier(session) || !retainedPermissionsMatch(agent.id, agent.activeEngine, contract) ||
            isClosed() || deletingAgentIds.has(agent.id) || deletingProjectIds.has(project.id)) throw new Error("Native goal operation requires the current accepted session and human limits");
      }
      const result = projectProviderCommandResult(await session.invokeCommand(name, argumentsText));
      if (name === "compact") {
        result.outcome ??= "outcome_unknown";
        try {
          const usage = result.contextUsage;
          const providerSessionId = readProviderSessionIdentifier(session);
          const stored = result.outcome === "completed" && usage && commandBoundary && providerSessionId === commandBoundary.providerSessionId &&
              usage.providerSessionGeneration === providerSessionId && !isClosed() &&
              !deletingAgentIds.has(agent.id) && !deletingProjectIds.has(project.id)
            ? store.recordProviderCommandContextUsage(agent.id, commandBoundary, { ...usage, providerSessionGeneration: providerSessionId }, invocationId) : undefined;
          if (stored) {
            publish(agent.id, stored);
            const cancelled = coordinationV3.retireContextRolloverAfterHeadroomRecovery({
              agentId: agent.id, providerSessionGeneration: providerSessionId,
              providerSessionId, usedTokens: usage!.usedTokens,
            });
            if (cancelled) { scheduledSessionRollovers.delete(agent.id); notifyScheduler(); }
          } else {
            result.message ??= "Compaction was invoked; updated context usage could not be recorded. Do not repeat the command solely to refresh telemetry. Context Refresh is required before more work.";
          }
        } catch (error) {
          // Native compaction was invoked. An audit/ownership/telemetry failure
          // must not turn it into a retryable command or trust a stale getter.
          app.log.warn({ providerError: restrictedProviderExceptionLogDetail(error), agentId: agent.id }, "native compact context observation was not recorded");
          result.message ??= "Compaction was invoked; updated context usage could not be recorded. Do not repeat the command solely to refresh telemetry. Context Refresh is required before more work.";
        }
      }
      return { catalog, ...(result.message ? { message: result.message } : {}), ...(result.outcome ? { outcome: result.outcome } : {}),
        ...(result.goal === undefined ? {} : { goal: result.goal }), ...(result.goalCleared === undefined ? {} : { goalCleared: result.goalCleared }) };
    };
    let releaseWorkingCopyUse: () => void;
    try {
      releaseWorkingCopyUse = workingCopies.beginUse(agent.id);
    } catch (error) {
      return reply.code(409).send({
        error: error instanceof Error ? error.message : "This Agent's working folder is changing.",
        retryable: true,
      });
    }
    let cleanupOwnsWorkingCopyUse = false;
    try {
      // Recheck every deletion authority after registering this use. A delete
      // that quarantines later must await this use; one that quarantined first
      // makes this command release immediately without opening a process.
      if (isClosed() || deletingProjectIds.has(project.id) || deletingAgentIds.has(agent.id)) {
        return reply.code(409).send({ error: "this Agent is unavailable for provider commands", retryable: true });
      }
      if (activeRuns.has(agent.id) || coordinationV3.activeAgentRun(agent.id)) {
        return reply.code(409).send({ error: "structured provider commands require an idle runtime", retryable: true });
      }
      try {
      await retireCompletedContextRolloverSession({
        agentId: agent.id,
        projectId: project.id,
      });
      } catch (error) {
        return reply.code(409).send(publicProviderCommandFailure(error));
      }
      const liveSession = reusableRuntime(agent.id)?.session;
      if (liveSession) {
        try {
          const result = await invoke(liveSession);
          reportRuntimeCapabilitiesChanged(agent.projectId, agent.activeEngine);
          return {
            invoked: true,
            name,
            catalogVersion: result.catalog.catalogVersion,
            ...(result.outcome ? { outcome: result.outcome } : {}),
            ...(result.message ? { message: result.message } : {}),
            ...(result.goal === undefined ? {} : { goal: result.goal }), ...(result.goalCleared === undefined ? {} : { goalCleared: result.goalCleared }),
          };
        } catch (error) {
          return reply.code(409).send(publicProviderCommandFailure(error));
        }
      }
      if (name.startsWith("goal")) return reply.code(409).send({ error: "Native goal operations require a live accepted session. Resuming an active native goal can start unscheduled work, so this command does not open a session." });
      if (!engine.adapter.openSession) {
        return reply.code(409).send({ error: "this provider cannot open a command-only session" });
      }

    // Read-only provider commands such as /status should work before an Agent
    // has a warm runtime. Open a short-lived provider session, invoke exactly
    // one structured command, and close it without creating a chat message,
    // Activation, or provider turn. The authority registry makes Project
    // deletion and daemon shutdown wait for the transient process as well.
      let workingCopy: Awaited<ReturnType<AgentWorkingCopyService["resolve"]>>;
      try {
        workingCopy = await workingCopies.resolve(agent, project);
        workingCopies.assertRunAdmission(agent.id, workingCopy);
      } catch (error) {
        return reply.code(409).send({
          error: error instanceof Error ? error.message : "This Agent's working folder is unavailable.",
        });
      }
      const latestRun = store.getLatestRun(agent.id);
      const selection = concreteRuntimeSelection(engine.adapter, [
      { model: latestRun?.model ?? agent.model ?? agent.presetSnapshot?.model, effort: latestRun?.effort ?? agent.effort ?? agent.presetSnapshot?.effort },
      project.defaultEngine === agent.activeEngine ? { model: project.defaultModel, effort: project.defaultEffort } : undefined,
      workspace.getPreferences().engineDefaults?.[agent.activeEngine],
    ], cachedModelOptions(engine.adapter, project.id));
      const persisted = store.resumeSessionState(agent.id);
      const acceptedInput = store.acceptedProviderSessionInput(agent.id);
      const retainedContract = acceptedInput?.sourceManifest.schemaVersion === 3
        ? acceptedInput.sourceManifest.normalRuntimeContract : undefined;
      const exactContract = retainedContract?.version === 1 && persisted &&
        retainedContract.contractHash === persisted.toolContractHash &&
        retainedContract.engineId === agent.activeEngine && retainedContract.workingCopyId === workingCopy.id &&
        retainedContract.cwd === workingCopy.rootPath && acceptedInput?.exactSystemPrompt !== undefined &&
        retainedPermissionsMatch(agent.id,agent.activeEngine,retainedContract,latestRun?.id)
        ? retainedContract : undefined;
      if (persisted) {
        try {
          if (!exactContract) throw new Error("Retained native contract is unavailable or incompatible; no replacement session was opened.");
          assertRetainedCommand(agent.id);
        } catch (error) { return reply.code(409).send(publicProviderCommandFailure(error)); }
      }
      const resumeSessionId = exactContract ? persisted!.sessionId : undefined;
      if (name === "compact" && (!exactContract || !resumeSessionId || !store.providerCommandContextBoundary(agent.id))) {
        return reply.code(409).send({ error: "Native /compact requires the accepted compatible provider runtime. Use Context Refresh to rebuild this Agent's context." });
      }
      const authority: CapabilityDiscoveryAuthority = {
        projectId: project.id,
        agentId: agent.id,
        engineId: engine.adapter.id,
        key: `provider-command:${agent.id}:${randomUUID()}`,
        controller: new AbortController(),
        processes: new Set(),
        settled: false,
      };
      const registerProcess = (handle: RuntimeProcessHandle): void => {
      handle = providerProcessHandleFacade(handle);
      const state: CapabilityDiscoveryProcess = { handle };
      authority.processes.add(state);
      providerProcessAuthority.register(handle, {
        purpose: `${engine.adapter.id} Agent provider command`,
        projectId: project.id,
        agentId: agent.id,
      });
      if (isClosed() || deletingProjectIds.has(project.id) || deletingAgentIds.has(agent.id) || authority.controller.signal.aborted) {
        void closeCapabilityDiscoveryProcess(state).catch((error) => {
          app.log.error({
            providerError: restrictedProviderExceptionLogDetail(error),
            agentId: agent.id,
          }, "transient provider-command process cleanup remains pending");
        });
      }
      };
      let invocation: Awaited<ReturnType<typeof invoke>> | undefined;
      const operation = Promise.resolve().then(async () => {
      if (resumeSessionId) {
        assertRetainedCommand(agent.id, undefined, acceptedInput!.executionId);
        if (store.resumeSessionState(agent.id)?.sessionId !== resumeSessionId) throw new Error("Retained native session changed before reopen");
      }
      const rawSession = await providerRuntimeOperation("open provider command session", () => engine.adapter.openSession!({
        agentId: agent.id,
        cwd: workingCopy.rootPath,
        ...(resumeSessionId ? { resumeSessionId } : {}),
        history: [],
        model: exactContract?.model ?? selection.model,
        effort: exactContract?.effort ?? selection.effort,
        ...(exactContract ? {
          systemPrompt: acceptedInput!.exactSystemPrompt,
          speed: exactContract.speed,
          dynamicTools: exactContract.dynamicTools,
          capabilityRestrictions: exactContract.capabilityRestrictions,
          // A command is not a scheduler Run. Keep the native tool declarations,
          // but never lend a finished Run's capability to a native tool request.
          handleDynamicToolCall: async () => { throw new Error("Provider commands have no live Run tool authority"); },
          handleElicitation: async () => ({ action: "cancel" as const }),
        } : {}),
        onRuntimeSpawned: registerProcess,
        onRuntimeRootExit: () => undefined,
        onCapabilitiesChanged: () => reportRuntimeCapabilitiesChanged(project.id, engine.adapter.id),
        onProviderAccountChanged: () => reportProviderAccountChanged(engine.adapter.id),
        signal: authority.controller.signal,
      }));
      const session = providerSessionFacade(rawSession);
      if (resumeSessionId) assertRetainedCommand(agent.id, session, acceptedInput!.executionId);
      // A session ID echoed from our own resume request is not provider proof.
      // The adapter must confirm the requested saved session before any native
      // mutation can execute; read-only commands remain available.
      if (name === "compact" && resumeSessionId && session.validatesResumeBeforeTurn !== true)
        throw new NativeContextUnavailableError("Native /compact requires provider confirmation of the saved session. Use Context Refresh after resolving any unfinished work.");
      invocation = await invoke(session, Boolean(resumeSessionId));
      return invocation.catalog;
      });
      authority.operation = operation;
      engineCapabilityDiscoveryAuthorities.add(authority);
      cleanupOwnsWorkingCopyUse = true;
      let commandFailure: ReturnType<typeof publicProviderCommandFailure> | undefined;
      let commandSuccess: { invoked: true; name: string; catalogVersion?: string; outcome?: "completed" | "failed" | "outcome_unknown"; message?: string } | undefined;
      try {
        await operation;
        reportRuntimeCapabilitiesChanged(agent.projectId, agent.activeEngine);
        commandSuccess = {
          invoked: true,
          name,
          catalogVersion: invocation?.catalog.catalogVersion,
          ...(invocation?.outcome ? { outcome: invocation.outcome } : {}),
          ...(invocation?.message ? { message: invocation.message } : {}),
        };
      } catch (error) {
        commandFailure = publicProviderCommandFailure(error);
      } finally {
        authority.settled = true;
        try {
          await closeCapabilityDiscoveryAuthority(authority);
          cleanupOwnsWorkingCopyUse = false;
          releaseWorkingCopyUse();
        } catch (error) {
          app.log.error({
            providerError: restrictedProviderExceptionLogDetail(error),
            agentId: agent.id,
          }, "transient provider-command process cleanup remains pending and blocks working-folder changes");
          holdAgentCommandBarrier = true;
          // Keep the command barrier and use lease until process-group exit is actually confirmed.
          // Retrying in the background lets a transient teardown failure heal
          // without ever making destructive folder replacement unsafe.
          void (async () => {
            let retryDelayMs = 250;
            for (;;) {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, retryDelayMs);
                timer.unref?.();
              });
              try {
                await closeCapabilityDiscoveryAuthority(authority);
                releaseWorkingCopyUse();
                activeAgentProviderCommands.delete(agent.id);
                return;
              } catch (retryError) {
                retryDelayMs = Math.min(retryDelayMs * 2, 5_000);
                app.log.warn({
                  providerError: restrictedProviderExceptionLogDetail(retryError),
                  agentId: agent.id,
                }, "transient provider-command process cleanup is still pending");
              }
            }
          })();
        }
      }
      if (commandFailure) return reply.code(409).send({...commandFailure,...(holdAgentCommandBarrier ? {
        cleanupPending:true,
        error:`${commandFailure.error} Command cleanup is still pending. Do not repeat it while cleanup is unresolved.`,
      } : {})});
      if (!commandSuccess) throw new Error("Provider command outcome unavailable");
      return holdAgentCommandBarrier ? {...commandSuccess, cleanupPending:true,
        message:[commandSuccess.message,"Command cleanup is still pending. Do not repeat it while cleanup is unresolved."].filter(Boolean).join(" ")} : commandSuccess;
    } finally {
      if (!cleanupOwnsWorkingCopyUse) releaseWorkingCopyUse();
    }
    } finally { if (!holdAgentCommandBarrier) activeAgentProviderCommands.delete(agent.id); }
  },
);

app.post<{ Params: { id: string }; Body: {
  mode?: string;
  expectedSessionId?: string;
  expectedSourceRunId?: string;
  expectedSourceFence?: number;
  failedRolloverId?: string;
  continuationActivationId?: string;
  expectedDeliverySha256?: string;
  expectedPolicySha256?: string;
} }>("/api/agents/:id/compact", async (request, reply) => {
  const body = request.body;
  const explicitRefresh = body?.mode === "canonical_refresh";
  if (body?.mode !== undefined && (!explicitRefresh ||
      Object.keys(body).some(key => !["mode", "expectedSessionId", "expectedSourceRunId", "expectedSourceFence",
        "failedRolloverId", "continuationActivationId", "expectedDeliverySha256", "expectedPolicySha256"].includes(key)) ||
      [body.expectedDeliverySha256, body.expectedPolicySha256]
        .some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) ||
      [body.expectedSessionId, body.expectedSourceRunId, body.failedRolloverId, body.continuationActivationId]
        .some(value => typeof value !== "string" || !value.trim() || value.length > 200) ||
      !Number.isSafeInteger(body.expectedSourceFence) || body.expectedSourceFence! < 1)) {
    return reply.code(400).send({ error: "Canonical refresh requires the exact session, source Run and fence, failed rollover, queued delivery and review hashes" });
  }
  const agent = store.getAgent(request.params.id);
  if (!agent) return reply.code(404).send({ error: "agent not found" });
  if (branchAdmissionHoldsAgent(store.sqlite, agent.id)) return reply.code(409).send({ error: "Branch admission is held by the host" });
  if (chatArchiveBlocksAgent(store.sqlite, agent.id)) return reply.code(409).send({ error: "Restore the Chat before using provider commands" });
  if(coordinationV3.contextRecovery.active(agent.id)) return reply.code(409).send({code:"context_recovery_held",error:"An explicit context recovery hold is active"});
  if(activeAgentProviderCommands.has(agent.id)) return reply.code(409).send({error:"An Agent provider command is already active"});
  activeAgentProviderCommands.add(agent.id);
  try {
  if(store.sqlite.prepare("SELECT 1 FROM agent_run_pauses WHERE agent_id=? AND state IN ('paused','resume_requested')").get(agent.id))
    return reply.code(409).send({error:'Agent is paused; Resume or Stop before Context Refresh'});
  if (activeRuns.has(request.params.id) || coordinationV3.activeAgentRun(request.params.id)) {
    return reply.code(409).send({ error: "cannot compact an agent with an active run", retryable: true });
  }
  try {
    if (!explicitRefresh) await retireCompletedContextRolloverSession({
      agentId: agent.id,
      projectId: agent.projectId,
    });
  } catch (error) {
    return reply.code(409).send(publicProviderCommandFailure(error));
  }
  const persisted = store.resumeSessionState(agent.id);
  const latestRun = store.getLatestRun(agent.id);
  if (!persisted || !latestRun) {
    return reply.code(409).send({ error: "the agent has no accepted provider session to roll over" });
  }
  if (assistantMemoryRetirements(store,agent.id,persisted.sessionId).length)
    return reply.code(409).send({error:"This native context contains retired memory. Continue with an ordinary Assistant message after any existing hold is resolved."});
  const commandBoundary = store.providerCommandContextBoundary(agent.id);
  const unmeasuredContext = !store.acceptedProviderSessionContextUsage(agent.id) && !store.acceptedProviderSessionInputEstimate(agent.id);
  const canonicalRefresh = unmeasuredContext || explicitRefresh;
  if (canonicalRefresh && (!commandBoundary || commandBoundary.providerSessionId !== persisted.sessionId ||
      workspace.listDecisions({ projectId: agent.projectId, agentId: agent.id, status: "pending" }).length)) {
    return reply.code(409).send({ error: "Context Refresh is waiting for unfinished work, a Decision or an uncertain outcome. Resolve the existing recovery before refreshing.", retryable: false });
  }
  if (explicitRefresh && (unmeasuredContext || body.expectedSessionId !== persisted.sessionId ||
      body.expectedSourceRunId !== commandBoundary!.executionId || body.expectedSourceFence !== commandBoundary!.fencingToken)) {
    return reply.code(409).send({ error: "The exact measured context source changed or is unavailable", retryable: false });
  }
  const runtime = persistentRuntimeForTermination(request.params.id);
  let usage: ReturnType<typeof readProviderContextUsage>;
  try {
    // Canonical retirement never uses live provider telemetry.
    usage = canonicalRefresh ? undefined : readProviderContextUsage(runtime?.session);
  } catch {
    return reply.code(409).send({
      error: "Provider returned invalid structured data.",
      retryable: true,
    });
  }
  const preferences = workspace.getPreferences();
  const pressure = evaluateContextRolloverPressure(
    usage ?? { usedTokens: preferences.contextRolloverTokens },
    preferences,
  );
  const acceptedSessionTail = store.acceptedProviderSessionCommunicationEventIds(agent.id);
  if (!acceptedSessionTail) {
    return reply.code(409).send({
      error: "the accepted provider session predates exact input-boundary tracking and cannot be rolled over safely",
      retryable: false,
    });
  }
  const sourceRun = canonicalRefresh ? store.getLatestRun(agent.id, commandBoundary!.executionId) : latestRun;
  if (!sourceRun) return reply.code(409).send({ error: "The exact accepted source Run is unavailable; context was retained.", retryable: false });
  const sourceCommunication = sourceRun.communicationEventId
    ? store.getCommunicationEvent(agent.projectId, sourceRun.communicationEventId)
    : undefined;
  const rolloverConversationId = authorizedManualRolloverConversationId(
    agent,
    sourceCommunication?.conversationId,
    Boolean(sourceRun.communicationEventId),
  );
  if (explicitRefresh) {
    const memory = localMemoryFor(app);
    const originRunId = store.providerSessionOriginRunId(agent.id, persisted.sessionId);
    const policyHash = () => canonicalRefreshPolicySha256(store.sqlite, agent.id, agent.activeEngine);
    if (policyHash() !== body.expectedPolicySha256) {
      return reply.code(409).send({ error: "The reviewed reduced capability policy changed.", retryable: false });
    }
    const sourceScope = store.sqlite.prepare("SELECT scope_key FROM scheduler_runs WHERE id=? AND agent_id=? AND project_id=?")
      .get(sourceRun.id, agent.id, agent.projectId) as { scope_key: string } | undefined;
    if (!memory || !originRunId || rolloverConversationId !== agent.conversationId ||
        sourceScope?.scope_key !== `conversation:${agent.conversationId}`) {
      return reply.code(409).send({ error: "Exact Chat and earlier memory proof are required for canonical refresh", retryable: false });
    }
    const proof = await memory.prepareRetainedInputProof({
      agentId: agent.id, chatId: agent.conversationId, sessionId: persisted.sessionId,
      originRunId, sourceRunId: sourceRun.id, currentRunId: sourceRun.id,
    });
    const current = store.getAgent(agent.id);
    if (proof.status !== "valid" || !proof.isCurrent() || policyHash() !== body.expectedPolicySha256 ||
        !current || current.activeEngine !== agent.activeEngine ||
        current.workingCopy.id !== agent.workingCopy.id || current.workingCopy.rootPath !== agent.workingCopy.rootPath ||
        JSON.stringify(store.providerCommandContextBoundary(agent.id)) !== JSON.stringify(commandBoundary) ||
        isClosed() || deletingAgentIds.has(agent.id) || deletingProjectIds.has(agent.projectId) ||
        nativeControlActive(agent.id) || chatArchiveBlocksAgent(store.sqlite, agent.id) ||
        coordinationV3.contextRecovery.active(agent.id) ||
        workspace.listDecisions({ projectId: agent.projectId, agentId: agent.id, status: "pending" }).length) {
      return reply.code(409).send({ error: "Earlier memory, access or the exact source changed. The accepted context was retained.", retryable: false });
    }
  }
  let rolloverBoundary: ReturnType<typeof store.bindContextRolloverBoundary>;
  try {
    rolloverBoundary = store.bindContextRolloverBoundary({
      agentId: agent.id,
      ...(rolloverConversationId
        ? { currentConversationId: rolloverConversationId }
        : {}),
      submittedCommunicationEventIds: acceptedSessionTail,
      maxUtf8Bytes: Math.min(pressure.lowWaterMark, MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES),
    });
  } catch (error) {
    return reply.code(409).send({
      error: error instanceof Error ? error.message : "the exact canonical rollover boundary is unavailable",
      retryable: false,
    });
  }
  let requested: ReturnType<typeof coordinationV3.requestContextRollover>;
  try {
    requested = coordinationV3.requestContextRollover({
      projectId: agent.projectId,
      agentId: agent.id,
      oldProviderSessionId: persisted.sessionId,
      providerSessionGeneration: usage?.providerSessionGeneration ?? persisted.sessionId,
      ...(usage === undefined ? {} : { detectedOccupancy: usage.usedTokens }),
      ...(usage?.aggregateTokens !== undefined ? { aggregateTokens: usage.aggregateTokens } : {}),
      threshold: pressure.threshold,
      ...(usage?.windowTokens !== undefined ? { contextWindow: usage.windowTokens } : {}),
      lowWaterMark: pressure.lowWaterMark,
      triggerKind: "human",
      ...(canonicalRefresh ? { canonicalOnlyRefresh: {
        fencingToken: commandBoundary!.fencingToken,
        ...(explicitRefresh ? { afterFailedHandoff: {
          rolloverId: body.failedRolloverId!, continuationActivationId: body.continuationActivationId!,
          deliverySha256: body.expectedDeliverySha256!, policySha256: body.expectedPolicySha256!, engineId: agent.activeEngine,
        } } : {}),
      } } : {}),
      compactionCutoffOrdinal: rolloverBoundary.canonicalOrdinal,
      compactionCutoffEventId: rolloverBoundary.communicationEventId,
      recentTail: rolloverBoundary.recentTail,
      sourceRunId: sourceRun.id,
      sourceActivationIds: canonicalRefresh ? coordinationV3.activationIdsAttachedToRun(sourceRun.id, agent.id) : [],
      // Scheduler authorization accepts only canonical conversation or Agent
      // scopes. The rollover ID and provider generation already provide durable
      // dedupe; inventing a command-specific scope makes the handoff Activation
      // unauthorized and can strand the rollover in requested forever.
      scopeKey: rolloverConversationId
        ? `conversation:${rolloverConversationId}`
        : `agent:${agent.id}`,
      ...(rolloverConversationId
        ? { conversationId: rolloverConversationId }
        : {}),
    });
  } catch (error) {
    return reply.code(409).send({
      error: canonicalRefresh
        ? "Context Refresh is waiting for unfinished work or an uncertain outcome. Resolve its existing Request, Decision or recovery before refreshing."
        : error instanceof Error && error.message === "context_refresh_already_underway"
        ? "An automatic context refresh is already underway. Wait for it to finish before requesting a manual refresh."
        : "Context refresh conflicts with an existing durable boundary.",
      code: error instanceof Error && error.message === "context_refresh_already_underway"
        ? "context_refresh_already_underway" : "context_refresh_conflict",
      retryable: !canonicalRefresh,
    });
  }
  if (canonicalRefresh) {
    try {
      const retired = await retireCompletedContextRolloverSession({ agentId: agent.id, projectId: agent.projectId,
        rolloverId: requested.rollover.id, providerSessionGeneration: persisted.sessionId });
      if (!retired) throw new Error("Canonical refresh retirement was not confirmed");
    } catch {
      return reply.code(409).send({ error: "Context Refresh is recorded, but the old runtime cleanup is still pending. New work remains blocked until cleanup succeeds.", retryable: false });
    }
  }
  if (explicitRefresh) {
    try {
      coordinationV3.assertCanonicalRefreshDispatch({
        agentId: agent.id, projectId: agent.projectId, scopeKey: `conversation:${rolloverConversationId}`,
        activationIds: [body.continuationActivationId!],
      });
    } catch {
      return reply.code(409).send({ error: "The reviewed continuation changed during retirement and remains held.", retryable: false });
    }
  }
  notifyScheduler();
  return {
    compacted: true,
    mode: canonicalRefresh ? "canonical_refresh" as const : "durable_rollover" as const,
    rolloverId: requested.rollover.id,
    replayed: !requested.created,
  };
  } finally { activeAgentProviderCommands.delete(agent.id); }
});

registerAgentRunHistoryRoute(app, serverContext);

app.get<{ Params: { id: string }; Querystring: { exact?: string } }>("/api/runs/:id/provider-input", async (request, reply) => {
  const input = store.getProviderInput(request.params.id, request.query.exact === "1");
  return input ?? reply.code(404).send({ error: "provider input not found" });
});

app.get<{ Params: { id: string }; Querystring: { limit?: string; cursor?: string } }>("/api/agents/:id/work-items", async (request, reply) => {
  if (!store.getAgent(request.params.id)) return reply.code(404).send({ error: "agent not found" });
  const limit = Math.min(500, Math.max(1, Number(request.query.limit ?? 100) || 100));
  try { return store.getWorkItemPage(request.params.id, { limit, cursor: request.query.cursor }); }
  catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : "invalid history cursor" }); }
});
return { stopRun, prepareDeliveryContextRetry, hasActiveOperation: (id: string) => activeAgentProviderCommands.has(id) || activeContextRecoveries.has(id) || nativeControlActive(id) };
}
