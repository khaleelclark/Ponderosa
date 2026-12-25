import { assistantChatDeletionBatchPrefix, chatDeletionReviewTarget, publishCompletedChatDeletionBatches } from "./routes/chat-deletion-batches.js";
import {withProjectImportLock} from './project-import-lock.js';
import {isMemoryCleanupHold} from './local-memory-authority.js';
import {localMemoryFor} from './local-memory.js';
import WebSocket from "ws";
import type {
  AgentDeletionReceipt,
  AgentStore,
  ConversationDeletionReceipt,
  CoordinationV3Store,
  WorkspaceStore,
} from "@ponderosa/agents";
import {
  pendingCanonicalRefreshRetirements,
  readManagedArtifactContent,
  removeManagedArtifactContent,
  repairManagedArtifactContent,
  managedArtifactStorageFilenames,
} from "@ponderosa/agents";
import type { DecisionDto, ReadinessCheckDto } from "@ponderosa/core";
import type { AssetStore } from "./assets.js";
import {
  type ActiveRun,
  type AgentMessageCapability,
  type AgentRuntimeAuthority,
  type CreateServerOptions,
  type PonderosaServer,
} from "./app-contracts.js";
import type { BrowserProfileAuthority } from "./browser-profile-authority.js";
import type { BrowserSessionManager } from "./browser-session-manager.js";
import type { CoordinationV3Scheduler } from "./coordination-v3-scheduler.js";
import type { createCommunicationArtifactAuthority } from "./communication-artifacts.js";
import type { createCommunicationJournal } from "./communication-journal.js";
import type { createEngineControlPlane } from "./engine-control-plane.js";
import type { createLinkPreviewService } from "./link-preview-service.js";
import type { createOperationalNotifications } from "./operational-notifications.js";
import type { ProviderUsageCache } from "./provider-usage-cache.js";
import type { createRuntimeAuthority } from "./runtime-authority.js";
import type { createServerReadModels } from "./server-read-models.js";
import type { WebPushDeliveryManager } from "./web-push-delivery.js";
import type { createBrowserAuthority } from "./browser-authority.js";
import type { ProviderProcessAuthority } from "./provider-process-authority.js";
import type { DraftService } from "./routes/drafts.js";
import { finishProjectAssetAuthorityCleanup } from "./project-deletion-coordinator.js";

type ArtifactAuthority = ReturnType<typeof createCommunicationArtifactAuthority>;
type CommunicationJournal = ReturnType<typeof createCommunicationJournal>;
type EngineControlPlane = ReturnType<typeof createEngineControlPlane>;
type LinkPreviewService = ReturnType<typeof createLinkPreviewService>;
type OperationalNotifications = ReturnType<typeof createOperationalNotifications>;
type RuntimeAuthority = ReturnType<typeof createRuntimeAuthority>;
type ReadModels = ReturnType<typeof createServerReadModels>;
type BrowserAuthority = ReturnType<typeof createBrowserAuthority>;

export async function recoverCanonicalAgentCreations(input: {
  store: AgentStore;
  deletingAgentIds: Set<string>;
  appendWorkspace(event: { type: "project_changed"; projectId: string; action: "updated" }): unknown;
  reconcileRuntimeCommunicationProjections(filter: {
    projectId: string;
    communicationEventId: string;
    allowQuarantinedAgentIds: ReadonlySet<string>;
  }): Promise<number>;
  limit?: number;
  projectId?: string;
}): Promise<{ recovered: number; failures: Array<{ operationId: string; error: unknown }> }> {
  const failures: Array<{ operationId: string; error: unknown }> = [];
  let recovered = 0;
  const operations = input.store.listRecoverableAgentCreationOperations()
    .filter((operation) => (!input.projectId || operation.projectId === input.projectId) && operation.status === "canonical_committed" && operation.communicationEventId)
    .slice(0, input.limit ?? 32);
  for (const operation of operations) {
    try {
      await input.reconcileRuntimeCommunicationProjections({
        projectId: operation.projectId,
        communicationEventId: operation.communicationEventId!,
        allowQuarantinedAgentIds: new Set(operation.agentIds),
      });
      input.store.updateAgentCreationOperation(operation.id, {
        status: "completed",
        lastError: null,
      });
      for (const agentId of operation.agentIds) input.deletingAgentIds.delete(agentId);
      try { input.appendWorkspace({ type: "project_changed", projectId: operation.projectId, action: "updated" }); }
      catch { /* Publication failure cannot reopen completed recovery. */ }
      recovered += 1;
    } catch (error) {
      input.store.updateAgentCreationOperation(operation.id, {
        lastError: error instanceof Error ? error.message : "Agent creation projection recovery failed",
      });
      failures.push({ operationId: operation.id, error });
    }
  }
  return { recovered, failures };
}

export function recoverFailedAgentCreations(input: {
  store: AgentStore;
  assets: AssetStore;
  dataDir: string;
  deletingAgentIds: Set<string>;
  handleAgentDeletion(agentId: string): void;
  projectId?: string;
}): { recovered: number; failures: Array<{ operationId: string; error: unknown }> } {
  let recovered = 0;
  const failures: Array<{ operationId: string; error: unknown }> = [];
  for (const operation of input.store.listRecoverableAgentCreationOperations()) {
    if (input.projectId && operation.projectId !== input.projectId) continue;
    if (operation.status === "canonical_committed") continue;
    if((operation.result as {memoryPlan?:unknown[]}|undefined)?.memoryPlan?.length){failures.push({operationId:operation.id,error:new Error(isMemoryCleanupHold(operation.lastError)?operation.lastError!:'Package memory cleanup remains pending')});continue;}
    input.store.updateAgentCreationOperation(operation.id, { status: "rolling_back" });
    let rolledBack = true;
    const authorityBlockedArtifactIds = new Set<string>();
    for (const agentId of [...operation.agentIds].reverse()) {
      try {
        if (input.store.getAgent(agentId) &&
            !input.store.deleteAgent(agentId, input.handleAgentDeletion)) {
          rolledBack = false;
        }
      } catch (error) {
        rolledBack = false;
        failures.push({ operationId: operation.id, error });
      }
    }
    const operationAgentsRemain = operation.agentIds.some((agentId) =>
      input.store.getAgent(agentId));
    for (const identity of operation.artifactIdentities) {
      try {
        if (operationAgentsRemain ||
            !input.assets.removeCreationGeneratedArtifact(operation.projectId, identity)) {
          authorityBlockedArtifactIds.add(identity.id);
          rolledBack = false;
        }
      } catch (error) {
        authorityBlockedArtifactIds.add(identity.id);
        rolledBack = false;
        failures.push({ operationId: operation.id, error });
      }
    }
    for (const artifactId of operation.artifactIds) {
      if (authorityBlockedArtifactIds.has(artifactId)) continue;
      try {
        const artifact = input.store.getProjectArtifact(operation.projectId, artifactId);
        if (artifact?.originAgentId && operation.agentIds.includes(artifact.originAgentId)) {
          input.store.deleteProjectArtifact(
            operation.projectId,
            artifactId,
            "Agent creation recovery rolled back",
          );
          if (input.store.getProjectArtifact(operation.projectId, artifactId)) rolledBack = false;
        }
      } catch (error) {
        rolledBack = false;
        failures.push({ operationId: operation.id, error });
      }
    }
    for (const identity of operation.artifactIdentities) {
      if (authorityBlockedArtifactIds.has(identity.id)) continue;
      try {
        const catalogued = input.store.getProjectArtifact(operation.projectId, identity.id);
        if (catalogued && (!catalogued.originAgentId ||
            !operation.agentIds.includes(catalogued.originAgentId))) continue;
        if (catalogued) {
          rolledBack = false;
          continue;
        }
        const runtime = input.assets.authoritativeRuntimeArtifactMetadataById(
          operation.projectId,
          identity.id,
        );
        if (runtime && (runtime.byteLength !== identity.byteLength ||
            runtime.blobHash !== identity.sha256)) continue;
        if (runtime) input.assets.removeRuntimeArtifactReservation(operation.projectId, identity.id);
        removeManagedArtifactContent(
          input.dataDir,
          operation.projectId,
          identity.id,
          identity.byteLength,
          identity.sha256,
        );
        if (readManagedArtifactContent(
          input.dataDir,
          operation.projectId,
          identity.id,
          identity.byteLength,
          identity.sha256,
        )) rolledBack = false;
      } catch (error) {
        rolledBack = false;
        failures.push({ operationId: operation.id, error });
      }
    }
    if (operationAgentsRemain) rolledBack = false;
    if (rolledBack) {
      input.store.updateAgentCreationOperation(operation.id, {
        status: "rolled_back",
        lastError: null,
      });
      for (const agentId of operation.agentIds) input.deletingAgentIds.delete(agentId);
      recovered += 1;
    }
  }
  return { recovered, failures };
}

type ServerLifecycleContext =
  { drainEngineDiagnostics(): Promise<void>; awaitBrowserStartupRecovery(): Promise<void> | undefined } &
  Pick<ArtifactAuthority, "projectCommunicationArtifact" | "requestArtifactAccess"> &
  Pick<EngineControlPlane,
    "drainEngineCapabilityDiscoveries" | "drainEngineModelCatalogDiscoveries" |
    "engineCapabilityDiscoveries" | "engineCapabilityDiscoveryAuthorities" |
    "engineModelCatalogDiscoveries" | "engineModelCatalogDiscoveryAuthorities"> &
  Pick<LinkPreviewService,
    "closeLinkPreviewPair" | "closeLinkPreviewRegistration" |
    "linkPreviewCloseGraceMs" | "linkPreviewHeartbeatMs" |
    "linkPreviewMaxConnectionLifetimeMs" | "linkPreviewMaxIdleMs" |
    "linkPreviewOwned" | "linkPreviews" | "linkPreviewUpgrade" |
    "linkPreviewWss"> &
  Pick<OperationalNotifications,
    "createOperationalNotification" | "reconcileProjectDeletionOperationalNotifications" |
    "resolveOperationalNotification" | "stopCoordinationAttentionNotifications"> &
  Pick<RuntimeAuthority,
    "drainProviderRuntimeAuthority" | "retireCompletedContextRolloverSession"> &
  Pick<ReadModels, "ensureDecisionResponseActivation"> &
  Pick<CommunicationJournal,
    "refreshCommunicationReconciliation"> &
  Pick<BrowserAuthority, "closeRunBrowser"> & {
    opts: CreateServerOptions;
    store: AgentStore;
    assets: AssetStore;
    drafts: DraftService;
    coordinationV3: CoordinationV3Store;
    workspace: WorkspaceStore;
    reconcileAssistantChatDeletions(): Promise<void>;
    appendWorkspace(event: { type: "project_changed"; projectId: string; action: "updated" }): unknown;
    drainAttachmentUploads(): Promise<void>;
    drainBackgroundImports(): Promise<void>;
    applyResolvedSavedBrowserApproval(decision: DecisionDto): boolean;
    reconcileCommittedProjectDeletions(): void;
    artifactFilesystem: ReadinessCheckDto;
    processContainment: ReadinessCheckDto;
    coordinationV3WorkerId: string;
    activeRuns: Map<string, ActiveRun>;
    runtimeAuthorities: Map<string, AgentRuntimeAuthority>;
    agentMessageCapabilities: Map<string, AgentMessageCapability>;
    agentDeliveryLeases: ReadonlyMap<string, number>;
    conversationDeliveryLeases: ReadonlyMap<string, number>;
    deletingConversationIds: ReadonlySet<string>;
    deletingAgentIds: Set<string>;
    initialAgentCreations: Array<{id:string; projectId:string; agentIds:string[]}>;
    attachmentDeletionInProgress(agentId: string): boolean;
    reconcilingAssetAgentIds: Set<string>;
    onAssetMaintenanceRelease(ownerId: string): void;
    projectBrowserGrants: Map<string, unknown>;
    browserProfiles: BrowserProfileAuthority;
    browserSessions: BrowserSessionManager;
    projectBrowserSessions: BrowserSessionManager;
    providerUsage: ProviderUsageCache;
    webPushDelivery: WebPushDeliveryManager | undefined;
    coordinationV3Scheduler: CoordinationV3Scheduler;
    processAgentDeletionCleanup(receipt: AgentDeletionReceipt): Promise<boolean>;
    processConversationDeletionCleanup(
      receipt: ConversationDeletionReceipt,
    ): Promise<boolean>;
    reconcileRuntimeCommunicationProjections(filter?: {
      projectId?: string;
      communicationEventId?: string;
      allowQuarantinedAgentIds?: ReadonlySet<string>;
    }, options?: {
      yieldEvery?: number;
      deferUnavailableProjects?: boolean;
      onProgress?(phase: "passive_requests" | "runtime_delivery", scanned: number, repaired: number): void;
      shouldContinue?(): boolean;
    }): Promise<number>;
    clearRunLeaseTimer(run: ActiveRun): void;
    clearRunLivenessTimer(run: ActiveRun): void;
    isClosed(): boolean;
    setClosed(): void;
    providerProcessAuthority: ProviderProcessAuthority;
  };

export function leaseAgentAssetReconciliation(
  agentDeliveryLeases: ReadonlyMap<string, number>,
  deletingAgentIds: ReadonlySet<string>,
  attachmentDeletionInProgress: (agentId: string) => boolean,
  reconcilingAssetAgentIds: Set<string>,
  agentId: string,
): (() => void) | undefined {
  if (deletingAgentIds.has(agentId) || attachmentDeletionInProgress(agentId) ||
      (agentDeliveryLeases.get(agentId) ?? 0) > 0 ||
      reconcilingAssetAgentIds.has(agentId)) return undefined;
  reconcilingAssetAgentIds.add(agentId);
  return () => reconcilingAssetAgentIds.delete(agentId);
}

export function registerServerLifecycle(
  app: PonderosaServer,
  context: ServerLifecycleContext,
): { wakeConversationDeletionCleanup(): void } {
  const {
    opts,
    store,
    assets,
    drafts,
    coordinationV3,
    workspace,
    appendWorkspace,
    applyResolvedSavedBrowserApproval,
    reconcileCommittedProjectDeletions,
    artifactFilesystem,
    processContainment,
    coordinationV3WorkerId,
    activeRuns,
    runtimeAuthorities,
    agentMessageCapabilities,
    agentDeliveryLeases,
    conversationDeliveryLeases,
    deletingConversationIds,
    deletingAgentIds,
    initialAgentCreations,
    attachmentDeletionInProgress,
    reconcilingAssetAgentIds,
    onAssetMaintenanceRelease,
    projectBrowserGrants,
    browserSessions,
    projectBrowserSessions,
    providerUsage,
    webPushDelivery,
    coordinationV3Scheduler,
    processAgentDeletionCleanup,
    processConversationDeletionCleanup,
    reconcileAssistantChatDeletions,
    reconcileRuntimeCommunicationProjections,
    clearRunLeaseTimer,
    clearRunLivenessTimer,
    isClosed,
    setClosed,
    projectCommunicationArtifact,
    requestArtifactAccess,
    drainEngineDiagnostics,
    drainEngineCapabilityDiscoveries,
    drainEngineModelCatalogDiscoveries,
    engineCapabilityDiscoveries,
    engineCapabilityDiscoveryAuthorities,
    engineModelCatalogDiscoveries,
    engineModelCatalogDiscoveryAuthorities,
    closeLinkPreviewPair,
    closeLinkPreviewRegistration,
    linkPreviewCloseGraceMs,
    linkPreviewHeartbeatMs,
    linkPreviewMaxConnectionLifetimeMs,
    linkPreviewMaxIdleMs,
    linkPreviewOwned,
    linkPreviews,
    linkPreviewUpgrade,
    linkPreviewWss,
    createOperationalNotification,
    reconcileProjectDeletionOperationalNotifications,
    resolveOperationalNotification,
    drainProviderRuntimeAuthority,
    retireCompletedContextRolloverSession,
    ensureDecisionResponseActivation,
    refreshCommunicationReconciliation,
    stopCoordinationAttentionNotifications,
    closeRunBrowser,
    providerProcessAuthority,
  } = context;
  let assetSweep: NodeJS.Timeout | undefined;
  let initialAssetSweep: NodeJS.Immediate | undefined;
  let agentDeletionCleanupSweep: NodeJS.Timeout | undefined;
  let conversationDeletionCleanupSweep: NodeJS.Timeout | undefined;
  let agentCreationRecoverySweep: NodeJS.Timeout | undefined;
  let agentDeletionCleanupDraining = false;
  let agentDeletionCleanupOperation: Promise<void> | undefined;
  let conversationDeletionCleanupOperation: Promise<void> | undefined;
  let agentCreationRecoveryOperation: Promise<void> | undefined;
  let assetReconciliationOperation: Promise<void> | undefined;
  let linkPreviewSweep: NodeJS.Timeout | undefined;
  let startupProjectionRecoveryImmediate: NodeJS.Immediate | undefined;
  let startupProjectionRecovery: Promise<void> | undefined;

  const scheduleStartupProjectionRecovery = (): void => {
    startupProjectionRecoveryImmediate = setImmediate(() => {
      startupProjectionRecoveryImmediate = undefined;
      if (isClosed()) return;
      startupProjectionRecovery = Promise.resolve(app.ready()).then(async () => {
        if (isClosed()) return;
        const startedAt = performance.now();
        let nextLog = startedAt, lastPhase: string | undefined;
        let scanned = 0, verifiedProjects = 0, pendingVerificationProjects = 0;
        const progress = (phase: string, repaired: number, totalProjects?: number) => {
          const now = performance.now();
          if (phase === lastPhase && now < nextLog) return;
          lastPhase = phase;
          nextLog = now + 5_000;
          app.log.info({phase, scanned, repaired, verifiedProjects, pendingVerificationProjects, totalProjects,
            elapsedMs: Math.round(now - startedAt)}, "runtime communication projection startup progress");
        };
        const repaired = await reconcileRuntimeCommunicationProjections(undefined, {
          yieldEvery: 1,
          deferUnavailableProjects: true,
          shouldContinue: () => !isClosed(),
          onProgress: (phase, count, repaired) => { scanned = count; progress(phase, repaired); },
        });
        const projects = store.listProjects();
        progress("verify_projects", repaired, projects.length);
        for (const project of projects) {
          if (isClosed()) break;
          const result = await refreshCommunicationReconciliation(project.id);
          if (result === "verified") verifiedProjects += 1;
          if (result === "pending") pendingVerificationProjects += 1;
          progress("verify_projects", repaired, projects.length);
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (!isClosed()) {
          app.log.info(
            { repaired, scanned, verifiedProjects, pendingVerificationProjects,
              elapsedMs: Math.round(performance.now() - startedAt) },
            "runtime communication projection startup recovery completed",
          );
        }
      }).catch((error) => {
        if (!isClosed()) {
          app.log.error({ err: error }, "runtime communication projection startup recovery failed");
        }
      }).finally(() => {
        startupProjectionRecovery = undefined;
      });
    });
    startupProjectionRecoveryImmediate.unref();
  };

  const drainAgentDeletionCleanup = async (): Promise<void> => {
    if (agentDeletionCleanupDraining || isClosed()) return;
    agentDeletionCleanupDraining = true;
    try {
      for (const initial of store.listPendingAgentDeletionReceipts()) {
        if (isClosed()) break;
        let receipt = initial;
        if (!receipt.storageCleanupCompleted) {
          try { store.finishAgentDeletionStorageCleanup(receipt); }
          catch (error) {
            store.recordAgentDeletionCleanupError(receipt.id, error instanceof Error ? error.message : "storage cleanup failed");
          }
          receipt = store.getAgentDeletionReceiptByPreviewHash(receipt.previewHash)!;
        }
        if (!receipt.serverCleanupCompleted&&!isMemoryCleanupHold(receipt.lastError)) await processAgentDeletionCleanup(receipt);
      }
    } catch (error) {
      if (!isClosed()) app.log.error({ err: error }, "Agent deletion cleanup retry failed");
    } finally {
      agentDeletionCleanupDraining = false;
    }
  };
  const runAgentDeletionCleanup = (): Promise<void> => {
    if (agentDeletionCleanupOperation) return agentDeletionCleanupOperation;
    const operation = drainAgentDeletionCleanup().finally(() => {
      if (agentDeletionCleanupOperation === operation) agentDeletionCleanupOperation = undefined;
    });
    agentDeletionCleanupOperation = operation;
    return operation;
  };
  const runConversationDeletionCleanup = (): Promise<void> => {
    if (conversationDeletionCleanupOperation) {
      return conversationDeletionCleanupOperation;
    }
    const operation = (async () => {
      await reconcileAssistantChatDeletions();
      for (const receipt of store.listPendingConversationDeletionReceipts()) {
        if (isClosed()) break;
        if(!isMemoryCleanupHold(receipt.lastError))await processConversationDeletionCleanup(receipt);
      }
      if (!isClosed()) publishCompletedChatDeletionBatches(store, input => {
        const prefix = "chat-deletion-batch:" + assistantChatDeletionBatchPrefix;
        const decision = input.dedupeKey.startsWith(prefix)
          ? workspace.getDecision(input.dedupeKey.slice(prefix.length)) : undefined;
        const target = chatDeletionReviewTarget(store, input.dedupeKey);
        createOperationalNotification({ ...input, category: "system", informational: !target,
          ...(target ? {
            ...target,
            action: { kind: "open_conversation", targetId: target.conversationId },
            body: input.body + "\nOpen the Chat to address the issue and start a fresh deletion review.",
          } : decision ? {
            projectId: decision.projectId, conversationId: decision.conversationId, agentId: decision.agentId,
            ...(decision.conversationId ? { action: { kind: "open_conversation", targetId: decision.conversationId } } : {}),
          } : {}),
        });
      });
    })().catch((error) => {
      if (!isClosed()) app.log.error({ err: error }, "Chat deletion cleanup retry failed");
    }).finally(() => {
      if (conversationDeletionCleanupOperation === operation) {
        conversationDeletionCleanupOperation = undefined;
      }
    });
    conversationDeletionCleanupOperation = operation;
    return operation;
  };
  const runAgentCreationRecovery = (limit = 32): Promise<void> => {
    if (agentCreationRecoveryOperation) return agentCreationRecoveryOperation;
    const operation = recoverCanonicalAgentCreations({
      store,
      appendWorkspace,
      deletingAgentIds,
      reconcileRuntimeCommunicationProjections,
      limit,
    }).then(({ recovered, failures }) => {
      if (recovered > 0 && !isClosed()) {
        app.log.info({ recovered }, "Agent creation projection recovery completed");
      }
      for (const failure of failures) {
        if (!isClosed()) {
          app.log.error(
            { err: failure.error, operationId: failure.operationId },
            "Agent creation projection recovery remains pending",
          );
        }
      }
    }).finally(() => {
      if (agentCreationRecoveryOperation === operation) agentCreationRecoveryOperation = undefined;
    });
    agentCreationRecoveryOperation = operation;
    return operation;
  };
  app.addHook("onReady", async () => {
    const lifecycleStartedAt = performance.now();
    let lifecyclePhaseStartedAt = lifecycleStartedAt;
    const lifecyclePhases: Record<string, number> = {};
    const startLifecyclePhase = (phase: string, items?: number): void => {
      lifecyclePhaseStartedAt = performance.now();
      app.log.info({ phase, items }, "startup phase started");
    };
    const completeLifecyclePhase = (phase: string, items = 0): void => {
      const durationMs = Math.round((performance.now() - lifecyclePhaseStartedAt) * 10) / 10;
      lifecyclePhases[phase] = durationMs;
      app.log.info({ phase, durationMs, items }, "startup phase finished");
    };
    const pendingProjects = store.listPendingProjectDeletions();
    startLifecyclePhase("draft_attachment_authority_recovery", pendingProjects.length);
    // Re-establish durable draft fences before accepting traffic. Committed
    // receipts additionally finish their idempotent projection/file/quota phase.
    for (const pending of pendingProjects) {
      await drafts.fenceMutationGroup(`project:${pending.projectId}`, pending.draftSurfaceIds);
    }
    const syncedDraftAttachments = await drafts.synchronizeAttachmentQuota();
    completeLifecyclePhase("draft_attachment_authority_recovery", syncedDraftAttachments);
    const projectReceipts = store.listPendingProjectDeletionReceipts();
    startLifecyclePhase("project_deletion_draft_recovery", projectReceipts.length);
    for (const initial of projectReceipts) {
      if (initial.draftCleanupCompleted) continue;
      await drafts.fenceMutationGroup(`project:${initial.projectId}`, initial.draftSurfaceIds);
      try {
        for (const draftId of initial.draftSurfaceIds) {
          workspace.deleteDraft(draftId);
          await drafts.deleteSurface(draftId);
        }
        store.markProjectDeletionDraftCleanupComplete(initial.projectId);
        drafts.releaseMutationGroup(`project:${initial.projectId}`);
      } catch (error) {
        store.recordProjectDeletionReceiptCleanupError(
          initial.projectId,
          error instanceof Error ? error.message : "Project draft cleanup failed",
        );
      }
    }
    completeLifecyclePhase("project_deletion_draft_recovery", projectReceipts.length);
    const assetProjectReceipts = store.listPendingProjectDeletionReceipts();
    startLifecyclePhase("project_deletion_asset_recovery", assetProjectReceipts.length);
    for (const receipt of assetProjectReceipts) {
      try {
        finishProjectAssetAuthorityCleanup(store, assets, receipt.projectId);
      } catch (error) {
        store.recordProjectDeletionReceiptCleanupError(
          receipt.projectId,
          error instanceof Error ? error.message : "Project asset authority cleanup failed",
        );
      }
    }
    completeLifecyclePhase("project_deletion_asset_recovery", assetProjectReceipts.length);
    startLifecyclePhase("project_deletion_workspace_recovery");
    // Completed deletion receipts are irreversible canonical authority. Repair
    // any crash gap in the workspace log before the listener becomes ready.
    reconcileCommittedProjectDeletions();
    completeLifecyclePhase("project_deletion_workspace_recovery");
    // A second app may start while another app owns an import in this same
    // process. Wait for that Project's active import before inspecting recovery.
    const startupCreations = [...new Map([...initialAgentCreations,...store.listRecoverableAgentCreationOperations()].map(operation=>[operation.id,operation])).values()];
    startLifecyclePhase("agent_creation_recovery", startupCreations.length);
    for (const projectId of new Set(startupCreations.map(operation=>operation.projectId))) {
      await withProjectImportLock(projectId, async()=>{
        const canonical = await recoverCanonicalAgentCreations({
          store, appendWorkspace, deletingAgentIds, reconcileRuntimeCommunicationProjections,
          limit:Number.POSITIVE_INFINITY, projectId,
        });
        for(const failure of canonical.failures)app.log.error({err:failure.error,operationId:failure.operationId},'Agent creation projection recovery remains pending');
        for(const operation of store.listRecoverableAgentCreationOperations().filter(row=>row.projectId===projectId)){
          if((operation.status==='preparing'||operation.status==='rolling_back')&&(operation.result as {memoryPlan?:unknown[]}|undefined)?.memoryPlan?.length){
            try{
              const memory=localMemoryFor(app);
              if(!memory)throw new Error('Local memory configuration required for package cleanup');
              // Unknown effects require reconciliation; cleanup checks again under the shared queue.
              if(!operation.conversationId||memory.core.database.scopeHasUnsettledMutation('chat:'+operation.conversationId))continue;
              store.updateAgentCreationOperation(operation.id,{status:'rolling_back'});
              await memory.rollbackImportMemory(operation.id);
            }catch(error){store.updateAgentCreationOperation(operation.id,{lastError:error instanceof Error?error.message:String(error)});}
          }
        }
        const recovery = recoverFailedAgentCreations({
          store, assets, dataDir:opts.dataDir, deletingAgentIds, projectId,
          handleAgentDeletion:(id)=>coordinationV3.handleAgentDeletion(id),
        });
        for(const failure of recovery.failures){
          store.updateAgentCreationOperation(failure.operationId,{lastError:failure.error instanceof Error?failure.error.message:'Agent creation rollback remains quarantined'});
          app.log.error({err:failure.error,operationId:failure.operationId},'Agent creation rollback remains quarantined');
        }
        // Startup may have inventoried an import that finished while it waited.
        for(const initial of startupCreations.filter(row=>row.projectId===projectId)){
          const current=store.getAgentCreationOperation(initial.id);
          if(current && (current.status==='completed'||current.status==='rolled_back') &&
             !store.listPendingProjectDeletions().some(row=>row.projectId===projectId)){
            const deleting=new Set(store.listPendingAgentDeletionReceipts().flatMap(row=>row.deletedAgentIds));
            for(const id of initial.agentIds)if(!deleting.has(id))deletingAgentIds.delete(id);
          }
        }
      });
    }
    completeLifecyclePhase("agent_creation_recovery", startupCreations.length);
    startLifecyclePhase("provider_process_recovery");
    const orphanGraceBoundary = Date.now() - 60 * 60 * 1_000;
    const recoveredProviderProcesses = await providerProcessAuthority.recoverPreviousWorkers();
    if (recoveredProviderProcesses > 0) {
      app.log.warn({ recoveredProviderProcesses }, "terminated provider process groups recovered from a previous daemon boot");
    }
    completeLifecyclePhase("provider_process_recovery", recoveredProviderProcesses);
    if (opts.startupMode === "shutdown_recovery") {
      setClosed();
      app.log.info({ recoveredProviderProcesses }, "shutdown recovery verifier completed durable process cleanup");
      return;
    }
    const runtimeArtifacts = coordinationV3.runtimeArtifacts();
    startLifecyclePhase("runtime_asset_association_recovery");
    if (artifactFilesystem.ok) {
      resolveOperationalNotification("startup:artifact-filesystem-capability");
      const recoveredAssociations = await assets.recoverRuntimeCommunicationAssociations((communicationId, projectId, binding) => {
        const decisionId = /^decision:([^:]+):response$/.exec(communicationId)?.[1];
        if (!decisionId) return coordinationV3.runtimeCommunication(communicationId)?.projectId === projectId;
        const decision = workspace.getDecision(decisionId);
        return Boolean(decision?.status === "resolved" && decision.projectId === projectId && decision.agentId === binding.agentId &&
          decision.response?.attachments?.some(file => file.id === binding.attachmentId && file.sha256 === binding.contentHash && file.size === binding.byteLength));
      });
      if (recoveredAssociations.unavailable) {
        app.log.error({ recovery: recoveredAssociations }, "runtime Communication attachment recovery found unavailable immutable content");
      }
      completeLifecyclePhase("runtime_asset_association_recovery", recoveredAssociations.associated + recoveredAssociations.released + recoveredAssociations.unavailable);
      startLifecyclePhase("artifact_authority", runtimeArtifacts.length);
      for (const project of store.listProjects()) {
        const referenced = new Set([
          ...store.getProjectArtifacts(project.id).map((artifact) => artifact.id),
          ...runtimeArtifacts.filter((artifact) => artifact.projectId === project.id).map((artifact) => artifact.id),
        ]);
        const removedFiles = new Set(repairManagedArtifactContent(
          opts.dataDir,
          project.id,
          referenced,
          orphanGraceBoundary,
        ));
        for (const artifact of runtimeArtifacts) {
          if (artifact.projectId === project.id &&
              managedArtifactStorageFilenames(artifact.id).some(name => removedFiles.has(name))) {
            assets.removeRuntimeArtifactReservation(project.id, artifact.id);
          }
        }
      }
      for (const artifact of runtimeArtifacts.filter((candidate) => candidate.ownerKind === "request_update")) {
        const request = coordinationV3.requestForUpdate(artifact.ownerId);
        if (!request || !assets.authoritativeRuntimeArtifact(artifact.projectId, artifact)) continue;
        projectCommunicationArtifact(
          artifact.projectId,
          artifact.originAgentId ?? "local-operator",
          { ...artifact, createdAt: artifact.createdAt, mediaType: "text/markdown" },
          requestArtifactAccess(artifact.ownerId, request),
        );
      }
    } else {
      completeLifecyclePhase("runtime_asset_association_recovery");
      startLifecyclePhase("artifact_authority");
      createOperationalNotification({
        dedupeKey: "startup:artifact-filesystem-capability",
        category: "system",
        severity: "urgent",
        title: "Artifact Filesystem Is Incompatible",
        body: artifactFilesystem.detail,
      });
    }
    completeLifecyclePhase("artifact_authority", runtimeArtifacts.length);
    startLifecyclePhase("decision_recovery");
    if (processContainment.ok) {
      resolveOperationalNotification("startup:process-containment-capability");
    } else {
      createOperationalNotification({
        dedupeKey: "startup:process-containment-capability",
        category: "system",
        severity: "urgent",
        title: "Process Containment Is Incompatible",
        body: processContainment.detail,
      });
    }
    const pendingDecisions = workspace.listDecisions({ status: "pending" });
    for (const decision of pendingDecisions) {
      if (decision.blocking && decision.coordinationRunId && !coordinationV3.repairCanonicalTaskDecisionWait(decision.coordinationRunId)) {
        app.log.warn({ decisionId: decision.id }, "canonical Decision wait repair remains held");
      }
      if (!decision.blocking || !(decision.continuationRequestIds?.length)) continue;
      coordinationV3.suspendQuestionsForDecision({
        runId: decision.coordinationRunId ?? decision.runId,
        agentId: decision.agentId,
        decisionId: decision.id,
        requestIds: decision.continuationRequestIds,
        strict: false,
      });
    }
    const settledDecisions = workspace.listDecisions().filter(decision =>
      decision.status === "resolved" || (decision.status === "cancelled" && decision.response?.skipped));
    for (const decision of settledDecisions) {
      if (decision.blocking && decision.coordinationRunId && decision.response && !coordinationV3.repairCanonicalTaskDecisionWait(decision.coordinationRunId)) {
        app.log.warn({ decisionId: decision.id }, "canonical Decision answer repair remains held");
        continue;
      }
      if (decision.approvalScope?.kind === "saved_browser" && decision.response?.optionId === "approve") {
        try {
          if (!applyResolvedSavedBrowserApproval(decision)) continue;
        } catch (error) {
          app.log.warn({ decisionId: decision.id, error }, "saved-browser approval reconciliation remains pending");
          continue;
        }
      }
      if (decision.continuationRequestIds?.length || decision.approvalScope?.kind === "saved_browser" || coordinationV3.taskDecisionOwnsDelivery(decision.id)) {
        ensureDecisionResponseActivation(decision);
      }
    }
    completeLifecyclePhase("decision_recovery", pendingDecisions.length + settledDecisions.length);
    startLifecyclePhase("orphaned_run_recovery");
    const orphanedRuns = coordinationV3.recoverOrphanedRuns(coordinationV3WorkerId);
    completeLifecyclePhase("orphaned_run_recovery", orphanedRuns.retried + orphanedRuns.outcomeUnknown);
    startLifecyclePhase("context_rollover_recovery");
    for (const rollover of coordinationV3.contextRolloverCanonicalAcceptanceCandidates()) {
      const accepted = [...store.readEvents(rollover.agentId)].reverse().find((stored) =>
        stored.event.type === "context_rollover_session_accepted" &&
        stored.event.rolloverId === rollover.id &&
        stored.event.sessionId === rollover.replacementSessionId &&
        stored.event.executionId === rollover.replacementRunId &&
        stored.event.handoffId === rollover.handoffEventId);
      if (!accepted || accepted.event.type !== "context_rollover_session_accepted") continue;
      try {
        coordinationV3.reconcileContextRolloverCanonicalAcceptance({
          id: rollover.id,
          replacementSessionId: accepted.event.sessionId,
          replacementRunId: accepted.event.executionId,
          handoffEventId: accepted.event.handoffId,
        });
      } catch (error) {
        createOperationalNotification({
          dedupeKey: `context-rollover:${rollover.id}:acceptance-reconciliation-failed`,
          category: "coordination",
          severity: "attention",
          title: "Context Refresh Acceptance Needs Review",
          body: error instanceof Error ? error.message : String(error),
          projectId: rollover.projectId,
          conversationId: rollover.conversationId,
          agentId: rollover.agentId,
          action: { kind: "open_agent", targetId: rollover.agentId },
        });
      }
    }
    for (const rollover of coordinationV3.cancelledContextRolloverReplacements()) {
      if (
        rollover.replacementSessionId &&
        store.resumeSessionId(rollover.agentId) === rollover.replacementSessionId
      ) {
        store.clearResumeSession(rollover.agentId, "explicit_compaction");
      }
      createOperationalNotification({
        dedupeKey: `context-rollover:${rollover.id}:confirmation-missing`,
        category: "coordination",
        severity: "attention",
        title: "Context Refresh Was Cancelled",
        body: "The replacement Run was cancelled before refreshed context could be confirmed. Its bounded handoff is reserved for one authorized Retry Assignment and will not be used by unrelated work.",
        projectId: rollover.projectId,
        conversationId: rollover.conversationId,
        agentId: rollover.agentId,
        action: { kind: "open_agent", targetId: rollover.agentId },
      });
    }
    for (const pending of pendingCanonicalRefreshRetirements(store.sqlite)) {
      try {
        await retireCompletedContextRolloverSession({ agentId: pending.agent_id, projectId: pending.project_id, rolloverId: pending.id });
      } catch (error) {
        app.log.warn({ err: error, rolloverId: pending.id }, "Guarded canonical refresh retirement remains held after restart");
      }
    }
    const failedDecisionConfirmations = store.sqlite.prepare(`SELECT r.id FROM context_rollovers r
      JOIN agent_activations a ON a.id=r.continuation_activation_id
      WHERE r.state='failed' AND r.replacement_run_id IS NULL
        AND json_type(a.payload_json,'$.settingsTransition.targetRestrictionsHash')='text'`).all() as Array<{ id: string }>;
    for (const candidate of failedDecisionConfirmations) {
      try { coordinationV3.prepareContextRolloverContinuation({ id: candidate.id }); }
      catch { /* Preserve any confirmation that cannot be re-admitted exactly. */ }
    }
    for (const initial of coordinationV3.activeContextRollovers()) {
      try {
        let rollover = initial;
        if (rollover.state === "requested") {
          const handoff = store.continuationHandoffForContextRollover(
            rollover.agentId,
            rollover.id,
          );
          if (!handoff) {
            if (coordinationV3.hasViableContextRolloverHandoffActivation(rollover.id)) {
              resolveOperationalNotification(`context-rollover:${rollover.id}:outcome-unknown`);
              app.log.info({
                agentId: rollover.agentId,
                rolloverId: rollover.id,
              }, "context rollover retained its durable pending handoff after restart");
              continue;
            }
            coordinationV3.failContextRollover(
              rollover.id,
              "outcome_unknown",
              "server restarted without a committed or pending rollover handoff",
              "internal",
            );
            resolveOperationalNotification(`context-rollover:${rollover.id}:outcome-unknown`);
            app.log.warn({
              agentId: rollover.agentId,
              rolloverId: rollover.id,
            }, "context rollover had no viable handoff after restart; retained the old context");
            continue;
          }
          rollover = coordinationV3.commitContextRolloverHandoff(rollover.id, handoff.id);
        }
        if (rollover.state === "handoff_committed") {
          rollover = coordinationV3.beginContextRolloverRetirement(rollover.id);
        }
        if (rollover.state === "session_retiring") {
          rollover = coordinationV3.prepareContextRolloverContinuation({
            id: rollover.id,
          });
          if (rollover.completionReason === "no_continuation_required") {
            await retireCompletedContextRolloverSession({
              agentId: rollover.agentId,
              projectId: rollover.projectId,
              rolloverId: rollover.id,
              providerSessionGeneration: rollover.providerSessionGeneration,
            });
            continue;
          }
        }
        if (rollover.state === "continuation_ready" && rollover.replacementRunId && !rollover.replacementSessionId) {
          coordinationV3.failUnidentifiedContextRolloverReplacementAfterRestart(rollover.id);
          createOperationalNotification({
            dedupeKey: `context-rollover:${rollover.id}:candidate-start-unknown`,
            category: "coordination",
            severity: "attention",
            title: "Context Refresh Candidate Was Discarded After Restart",
            body: "The exact replacement input was durable, but no candidate session identity was observed before restart. The old accepted provider session remains authoritative; an explicit authorized Retry may reuse this rollover generation.",
            projectId: rollover.projectId,
            conversationId: rollover.conversationId,
            agentId: rollover.agentId,
            action: { kind: "open_agent", targetId: rollover.agentId },
          });
          continue;
        }
        if (rollover.state === "continuation_ready" && rollover.replacementSessionId) {
          if (rollover.replacementVerifiedAt &&
              store.resumeSessionId(rollover.agentId) === rollover.replacementSessionId) {
            coordinationV3.completeVerifiedContextRolloverReplacement(
              rollover.id,
              rollover.replacementSessionId,
            );
            continue;
          }
          coordinationV3.failContextRollover(
            rollover.id,
            "outcome_unknown",
            "server restarted after the replacement session was recorded but before low-water context confirmation",
            "internal",
          );
          createOperationalNotification({
            dedupeKey: `context-rollover:${rollover.id}:confirmation-missing`,
            category: "coordination",
            severity: "attention",
            title: "Context Refresh Needs Review",
            body: "The replacement provider session ended with the server before safe context headroom was confirmed. The last accepted old provider session remains available; its exact bounded handoff is recorded for review.",
            projectId: rollover.projectId,
            conversationId: rollover.conversationId,
            agentId: rollover.agentId,
            action: { kind: "open_agent", targetId: rollover.agentId },
          });
        }
      } catch (error) {
        if (error instanceof Error && (
          error.message === "context_rollover_session_retirement_failed"
          || error.message === "context_rollover_generation_conflict"
        )) {
          // A completed no-continuation rollover must keep its durable state
          // while startup remains blocked. Marking it failed here would make
          // the stale accepted provider session eligible for reuse.
          throw error;
        }
        coordinationV3.failContextRollover(
          initial.id,
          "outcome_unknown",
          error instanceof Error ? error.message : String(error),
          "internal",
        );
        createOperationalNotification({
          dedupeKey: `context-rollover:${initial.id}:recovery-failed`,
          category: "coordination",
          severity: "attention",
          title: "Context Refresh Recovery Failed",
          body: error instanceof Error ? error.message : String(error),
          projectId: initial.projectId,
          conversationId: initial.conversationId,
          agentId: initial.agentId,
          action: { kind: "open_agent", targetId: initial.agentId },
        });
      }
    }
    completeLifecyclePhase("context_rollover_recovery");
    const empty = new Set<string>();
    let draftCursor = -1;
    let uploadsByOwner = new Map<string, Set<string>>();
    const retainedUploads = (ownerId: string): ReadonlySet<string> => {
      if (draftCursor !== workspace.cursor()) {
        const index = new Map<string, Set<string>>();
        for (const { pendingUploads } of workspace.draftRecoveryInventory()) {
          for (const upload of pendingUploads) {
            const ids = index.get(upload.agentId) ?? new Set<string>();
            for (const id of upload.attachmentIds) ids.add(id);
            index.set(upload.agentId, ids);
          }
        }
        uploadsByOwner = index;
        draftCursor = workspace.cursor();
      }
      return uploadsByOwner.get(ownerId) ?? empty;
    };
    const acquireAssetLease = (ownerId: string, chat: boolean) => {
      const release = leaseAgentAssetReconciliation(
        chat ? conversationDeliveryLeases : agentDeliveryLeases,
        chat ? deletingConversationIds : deletingAgentIds,
        attachmentDeletionInProgress, reconcilingAssetAgentIds, ownerId,
      );
      if (!release || chat) return release;
      return () => {
        release();
        try { onAssetMaintenanceRelease(ownerId); }
        catch (error) {
          app.log.warn({ err:error, agentId:ownerId }, "Asset maintenance wake deferred to scheduler reconciliation");
        }
      };
    };
    const associatedIds = (ownerId: string, chat: boolean) => chat
      ? store.getConversationAttachmentIds(ownerId)
      : store.getMessageAttachmentIds(ownerId);
    const protectedNow = (ownerId: string, chat: boolean, id: string): boolean =>
      retainedUploads(ownerId).has(id) || associatedIds(ownerId, chat).has(id);

    startLifecyclePhase("draft_attachment_deletion_receipts");
    completeLifecyclePhase("draft_attachment_deletion_receipts", await drafts.reconcileAttachmentCleanup());
    const deletionOwners = assets.pendingDeletionOwners();
    startLifecyclePhase("asset_deletion_receipts", deletionOwners.length);
    let completedAssetReceipts = 0;
    for (const { projectId, agentId: ownerId } of deletionOwners) {
      const chat = store.getConversation(ownerId)?.projectId === projectId;
      if (!chat && store.getAgent(ownerId)?.projectId !== projectId) continue;
      const release = acquireAssetLease(ownerId, chat);
      if (!release) continue;
      try {
        completedAssetReceipts += await assets.reconcileDeletionReceipts(
          projectId, ownerId, id => protectedNow(ownerId, chat, id),
        );
      } catch (error) {
        app.log.warn({ err: error }, "asset deletion receipt remains held for retry");
      } finally {
        release();
      }
    }
    const heldAssetOwners = assets.pendingDeletionOwners().length;
    if (heldAssetOwners) {
      app.log.warn({ owners: heldAssetOwners }, "pending asset deletion receipts remain held");
    }
    completeLifecyclePhase("asset_deletion_receipts", completedAssetReceipts);

    startLifecyclePhase("operational_recovery");
    reconcileProjectDeletionOperationalNotifications();
    // Recheck approved Assistant plans before scheduling work. Their exact
    // admissions and existing receipts fence Chats independently of cleanup.
    await reconcileAssistantChatDeletions();
    await runAgentDeletionCleanup();
    completeLifecyclePhase("operational_recovery");

    startLifecyclePhase("scheduler_recovery");
    const unavailableRecipients = coordinationV3.reconcileUnavailableActivationRecipients();
    coordinationV3.expireDue();
    if (!artifactFilesystem.ok || !processContainment.ok || opts.startDrained) await coordinationV3Scheduler.pauseLeasing();
    completeLifecyclePhase("scheduler_recovery", unavailableRecipients.settled);
    startLifecyclePhase("maintenance_scheduling");
    agentDeletionCleanupSweep = setInterval(() => {
      void runAgentDeletionCleanup().catch((error) => {
        if (!isClosed()) app.log.error({ err: error }, "Agent deletion cleanup retry failed");
      });
    }, 30_000);
    agentDeletionCleanupSweep.unref();
    conversationDeletionCleanupSweep = setInterval(() => {
      void runConversationDeletionCleanup();
    }, 30_000);
    conversationDeletionCleanupSweep.unref();
    agentCreationRecoverySweep = setInterval(() => {
      if (isClosed()) return;
      void runAgentCreationRecovery().catch((error) => {
        if (!isClosed()) app.log.error({ err: error }, "Agent creation recovery sweep failed");
      });
    }, 5_000);
    agentCreationRecoverySweep.unref();
    webPushDelivery?.start();
    const reconcileAssets = async () => {
      const startedAt = performance.now();
      let owners = 0, removed = 0;
      app.log.info({ phase: "attachment_sweep" }, "maintenance phase started");
      try {
        await drafts.reconcileAttachmentCleanup(Date.now(), () => !isClosed());
        draftCursor = -1; // Snapshot once per pass and refresh if a draft changes during it.
        for (const project of store.listProjects()) {
          if (isClosed()) break;
          const projectOwners = [
            ...store.listAgents(project.id).map(agent => ({ id: agent.id, chat: false })),
            ...store.listConversations(project.id).map(conversation => ({ id: conversation.id, chat: true })),
          ];
          for (const { id, chat } of projectOwners) {
            if (isClosed()) break;
            removed += await assets.reconcile(
              project.id, id, () => ({ associatedIds: associatedIds(id, chat), retainedStagedIds: retainedUploads(id) }),
              Date.now(), undefined, {
                acquire: () => acquireAssetLease(id, chat),
                protectedNow: assetId => protectedNow(id, chat, assetId),
                shouldContinue: () => !isClosed(),
              },
            );
            owners++;
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        app.log.info({ phase: "attachment_sweep", items: owners, removed,
          durationMs: Math.round(performance.now() - startedAt), interrupted: isClosed() }, "maintenance phase finished");
      } catch (error) {
        if (!isClosed()) app.log.error({ err: error, phase: "attachment_sweep", items: owners,
          durationMs: Math.round(performance.now() - startedAt) }, "maintenance phase failed");
        throw error;
      }
    };
    const runAssetReconciliation = (): Promise<void> => {
      if (assetReconciliationOperation) return assetReconciliationOperation;
      const operation = reconcileAssets().finally(() => {
        if (assetReconciliationOperation === operation) assetReconciliationOperation = undefined;
      });
      assetReconciliationOperation = operation;
      return operation;
    };
    const retryAssetReconciliation = () => {
      if (!isClosed()) void runAssetReconciliation().catch(() => undefined);
    };
    // Complete every readiness hook before polling can compete with recovery.
    initialAssetSweep = setImmediate(() => {
      initialAssetSweep = undefined;
      void Promise.resolve(app.ready()).then(() => {
        if (isClosed()) return;
        const startedAt = performance.now();
        app.log.info({ phase: "scheduler_startup", items: 1 }, "startup phase started");
        try {
          coordinationV3Scheduler.start();
          app.log.info({ phase: "scheduler_startup", items: 1,
            durationMs: Math.round(performance.now() - startedAt) }, "startup phase finished");
        } catch (error) {
          app.log.error({ err: error, phase: "scheduler_startup", items: 0,
            durationMs: Math.round(performance.now() - startedAt) }, "startup phase failed");
        }
        retryAssetReconciliation();
        assetSweep = setInterval(retryAssetReconciliation, 60_000);
        assetSweep.unref();
        if (artifactFilesystem.ok) {
          void assetReconciliationOperation?.catch(() => undefined).then(() => {
            if (!isClosed()) scheduleStartupProjectionRecovery();
          });
        }
      }).catch(() => undefined); // Startup failures are reported by the listener.
    });
    linkPreviewSweep = setInterval(() => {
      const now = Date.now();
      for (const [id, registration] of linkPreviews) {
        if (registration.expiresAt <= now || !linkPreviewOwned(registration)) {
          closeLinkPreviewRegistration(id, 1008, "preview ownership expired");
          continue;
        }
        for (const pair of registration.connections) {
          if (now - pair.openedAt >= linkPreviewMaxConnectionLifetimeMs || now - pair.lastActivityAt >= linkPreviewMaxIdleMs) {
            registration.connections.delete(pair);
            closeLinkPreviewPair(pair, 1001, "preview connection expired");
            continue;
          }
          const clientDead = pair.client.readyState === WebSocket.OPEN && !pair.clientAlive;
          const upstreamDead = pair.upstream.readyState === WebSocket.OPEN && !pair.upstreamAlive;
          if (clientDead || upstreamDead) {
            registration.connections.delete(pair);
            pair.client.terminate();
            pair.upstream.terminate();
            continue;
          }
          if (pair.client.readyState === WebSocket.OPEN) {
            pair.clientAlive = false;
            pair.client.ping();
          }
          if (pair.upstream.readyState === WebSocket.OPEN) {
            pair.upstreamAlive = false;
            pair.upstream.ping();
          }
        }
      }
    }, linkPreviewHeartbeatMs);
    linkPreviewSweep.unref();
    completeLifecyclePhase("maintenance_scheduling");
    setImmediate(() => {
      if (!isClosed()) void runConversationDeletionCleanup();
    });
    app.log.info({
      phases: lifecyclePhases,
      totalMs: Math.round((performance.now() - lifecycleStartedAt) * 10) / 10,
    }, "server lifecycle readiness completed");
  });

  app.addHook("preClose", async () => {
    app.log.info("Ponderosa shutdown HTTP pre-close started");
    app.prepareForShutdown();
    app.server.off("upgrade", linkPreviewUpgrade);
    if (linkPreviewSweep) clearInterval(linkPreviewSweep);
    const shutdownPairs = [...linkPreviews.values()].flatMap((registration) => [...registration.connections]);
    for (const id of [...linkPreviews.keys()]) closeLinkPreviewRegistration(id, 1001, "Ponderosa server shutting down");
    if (shutdownPairs.length > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, linkPreviewCloseGraceMs));
      for (const pair of shutdownPairs) {
        if (pair.client.readyState !== WebSocket.CLOSED) pair.client.terminate();
        if (pair.upstream.readyState !== WebSocket.CLOSED) pair.upstream.terminate();
      }
    }
    linkPreviewWss.close();
    app.server.closeAllConnections();
    app.log.info("Ponderosa shutdown HTTP pre-close completed");
  });

  let providerRuntimeShutdownFinalized = false;
  let shutdownBackgroundCleanupSucceeded = false;
  let attachmentUploadsDrained = false;
  let backgroundImportsDrained = false;
  let shutdownStorageClosed = false;
  const closeShutdownStorageIfReady = (): void => {
    if (!providerRuntimeShutdownFinalized || !shutdownBackgroundCleanupSucceeded ||
        !attachmentUploadsDrained || !backgroundImportsDrained || shutdownStorageClosed) return;
    const startedAt = performance.now();
    app.log.info("Ponderosa shutdown storage cleanup started");
    assets.close();
    context.browserProfiles.close();
    workspace.close();
    // Commit verified projection progress without replaying history here.
    // Incomplete or unsupported work retains the full startup recovery path.
    store.close();
    shutdownStorageClosed = true;
    app.log.info({ durationMs: Math.round(performance.now() - startedAt) }, "Ponderosa shutdown storage cleanup completed");
  };
  const finalizeProviderRuntimeShutdown = async (): Promise<void> => {
    if (!providerRuntimeShutdownFinalized) {
      app.log.info("Ponderosa shutdown provider cleanup started");
      const results = await Promise.allSettled([
        drainProviderRuntimeAuthority("server_shutdown"),
        drainEngineCapabilityDiscoveries(),
        drainEngineModelCatalogDiscoveries(),
        providerUsage.shutdown(),
        drainEngineDiagnostics(),
      ]);
      const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Provider runtime authority shutdown did not complete");
      runtimeAuthorities.clear();
      engineCapabilityDiscoveryAuthorities.clear();
      engineCapabilityDiscoveries.clear();
      engineModelCatalogDiscoveryAuthorities.clear();
      engineModelCatalogDiscoveries.clear();
      activeRuns.clear();
      providerRuntimeShutdownFinalized = true;
      app.log.info("Ponderosa shutdown provider cleanup completed");
    }
    closeShutdownStorageIfReady();
  };
  const boundedBackgroundShutdown = async (label: string, operation: () => void | Promise<void>): Promise<void> => {
    const timeoutMs = 5_000;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      const result = await Promise.race([
        Promise.resolve().then(operation).then(() => "completed" as const),
        timeout,
      ]);
      if (result === "timeout") {
        throw new Error(`${label} cleanup exceeded its ${timeoutMs}ms shutdown deadline`);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  let shutdownRunBrowserClosures: Array<() => Promise<void>> = [];
  let shutdownPrepared = false;
  const prepareStrictShutdown = (): void => {
    if (shutdownPrepared) return;
    shutdownPrepared = true;
    setClosed();
    if (startupProjectionRecoveryImmediate) clearImmediate(startupProjectionRecoveryImmediate);
    if (initialAssetSweep) clearImmediate(initialAssetSweep);
    if (assetSweep) clearInterval(assetSweep);
    if (agentDeletionCleanupSweep) clearInterval(agentDeletionCleanupSweep);
    if (conversationDeletionCleanupSweep) clearInterval(conversationDeletionCleanupSweep);
    if (agentCreationRecoverySweep) clearInterval(agentCreationRecoverySweep);
    void stopCoordinationAttentionNotifications();
    shutdownRunBrowserClosures = [];
    for (const [agentId, run] of activeRuns) {
      shutdownRunBrowserClosures.push(() => closeRunBrowser(agentId, run, "server_shutdown"));
      clearRunLeaseTimer(run);
      clearRunLivenessTimer(run);
      agentMessageCapabilities.delete(run.messageCapability);
      if (run.v3SchedulerRunId && run.v3FencingToken !== undefined) {
        try {
          coordinationV3.failRun({
            runId: run.v3SchedulerRunId,
            fencingToken: run.v3FencingToken,
            workerId: coordinationV3WorkerId,
            sameRunResumable: false,
          });
        } catch { /* an already advanced fence is terminal */ }
      }
      run.controller.abort();
    }
  };
  const finalizeBackgroundShutdown = async (): Promise<void> => {
    if (shutdownBackgroundCleanupSucceeded) return;
    projectBrowserGrants.clear();
    const backgroundOperation = Promise.allSettled([
      boundedBackgroundShutdown("web-push delivery", () => webPushDelivery?.stop()),
      boundedBackgroundShutdown("coordination scheduler", () => coordinationV3Scheduler.stop()),
      boundedBackgroundShutdown("workflow notifications", stopCoordinationAttentionNotifications),
      boundedBackgroundShutdown(
        "runtime communication projection recovery",
        () => startupProjectionRecovery,
      ),
      boundedBackgroundShutdown(
        "Agent deletion maintenance",
        () => agentDeletionCleanupOperation,
      ),
      boundedBackgroundShutdown(
        "Chat deletion maintenance",
        () => conversationDeletionCleanupOperation,
      ),
      boundedBackgroundShutdown(
        "Agent creation recovery",
        () => agentCreationRecoveryOperation,
      ),
      boundedBackgroundShutdown(
        "Agent asset maintenance",
        () => assetReconciliationOperation,
      ),
      ...shutdownRunBrowserClosures.map((close) => Promise.resolve().then(close)),
      Promise.resolve().then(async () => {
        app.log.info({ scope: "run" }, "Ponderosa shutdown browser cleanup started");
        await browserSessions.closeAll("server_shutdown");
        app.log.info({ scope: "run" }, "Ponderosa shutdown browser cleanup completed");
      }),
      Promise.resolve().then(async () => {
        await boundedBackgroundShutdown("managed browser startup recovery", context.awaitBrowserStartupRecovery);
        app.log.info({ scope: "project" }, "Ponderosa shutdown browser cleanup started");
        await projectBrowserSessions.closeAll("server_shutdown");
        app.log.info({ scope: "project" }, "Ponderosa shutdown browser cleanup completed");
      }),
    ]);
    const results = await backgroundOperation;
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Background shutdown cleanup did not complete");
    shutdownBackgroundCleanupSucceeded = true;
    closeShutdownStorageIfReady();
  };
  const finalizeShutdownCleanup = async (): Promise<void> => {
    app.log.info("Ponderosa strict shutdown cleanup started");
    prepareStrictShutdown();
    // Provider authority revocation is an independent barrier. No earlier
    // watcher, scheduler, push, or browser failure can skip it.
    const [backgroundResults, providerResult, importResult, uploadResult] = await Promise.all([
      finalizeBackgroundShutdown().then(
        () => ({ status: "fulfilled" as const }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      ),
      finalizeProviderRuntimeShutdown().then(
        () => ({ status: "fulfilled" as const }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      ),
      // Outside Fastify's timed preClose runner: a framework timeout cannot
      // authorize storage closure while an upload or import still owns work.
      boundedBackgroundShutdown("Agent import", context.drainBackgroundImports).then(
        () => {
          backgroundImportsDrained = true;
          return { status: "fulfilled" as const };
        },
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      ),
      context.drainAttachmentUploads().then(
        () => {
          attachmentUploadsDrained = true;
          return { status: "fulfilled" as const };
        },
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      ),
    ]);
    const backgroundFailures = backgroundResults.status === "rejected" ? [backgroundResults.reason] : [];
    const failures = [
      ...backgroundFailures,
      ...(providerResult.status === "rejected" ? [providerResult.reason] : []),
      ...(uploadResult.status === "rejected" ? [uploadResult.reason] : []),
      ...(importResult.status === "rejected" ? [importResult.reason] : []),
    ];
    if (!failures.length) {
      try { closeShutdownStorageIfReady(); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) {
      const error = new AggregateError(failures, "Ponderosa server shutdown did not complete") as AggregateError & {
        providerRuntimeOnly?: boolean;
      };
      error.providerRuntimeOnly = backgroundFailures.length === 0 &&
        uploadResult.status === "fulfilled" && importResult.status === "fulfilled" &&
        providerResult.status === "rejected";
      throw error;
    }
    app.log.info("Ponderosa strict shutdown cleanup completed");
  };
  app.retryShutdownCleanup = finalizeShutdownCleanup;

  app.addHook("onClose", async () => {
    await finalizeShutdownCleanup();
  });
  return { wakeConversationDeletionCleanup: () => { if (!isClosed()) void runConversationDeletionCleanup(); } };
}
