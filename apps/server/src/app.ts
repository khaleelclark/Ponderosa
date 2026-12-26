import { ModeratorFollowups } from "./moderator-followup.js";
import { unfinishedAssistantMemoryRetirement } from "./assistant-memory-retirement.js";
import { createAssistantMessageIntake } from "./assistant-message-intake.js";
import { BrowserSessionError } from "./browser-security.js";
import { registerGuardedFormRoute } from "./guarded-browser-form.js";
import { verifyRuntimeFormApproval } from "./app-approval.js";
import { configureBranchAdmissionHold } from "@ponderosa/agents";
import { registerGuardedHostedSubmit } from "./guarded-hosted-submit.js";
import { registerGuardedFixtureRoute } from "./guarded-browser-fixture.js";
import {createActiveAccessRevocation} from './active-access-revocation.js';
import {sealProviderNeverStarted} from '@ponderosa/agents';
import {ProviderStartAuthority} from './provider-start-authority.js';
import {registerAgentWorkspaceActions,scanAssistantReport} from './routes/agent-workspace.js';
import {registerLocalMemory,localMemoryFor} from "./local-memory.js";
import {isMemoryCleanupHold} from "./local-memory-authority.js";
import {BranchScriptService} from "./branch-script-service.js";
import {BranchTriggerSourceService,normalizeTriggerSourceConfig} from "./branch-trigger-service.js";
import {freshFailureDiagnostic} from "./working-copy-diagnostic.js";
import {registerCapabilityRoutes} from './routes/capabilities.js';
import {OutputAgentApps} from './output-agent-apps.js';
import {createAssistantGmailArrival} from './assistant-gmail-arrival.js';
import {assistantExternalTargetGranted} from './assistant-host-access.js';
import {registerAssistantTaskRoutes} from './routes/assistant-tasks.js';
import {registerAgentBranchesActions} from './routes/agent-branches.js';
import {registerBranchRoutes} from './routes/branches.js';
import {activeChatResourceOwner,registerProductScope,rewriteProductUrl} from './product-scope.js';
import {BranchResourceService} from "./branch-resource-service.js";
import {BranchInstallationService} from "./branch-installation-service.js";
import {BranchStore} from "@ponderosa/agents";
import { CAPABILITY_IDS, chatBrowserOwnerId, browserOwnerId } from "@ponderosa/core";
import { AgentStore, AssistantTaskStore, chatArchiveBlocksChat, CapabilityPolicyStore, CoordinationV3Store, ProjectDeletionInProgressError, WorkspaceStore, type LogEvent } from "@ponderosa/agents";
import { windowsJobObjectsSupported } from "@ponderosa/native-host";
import type {
  BrowserBrokerHoldDto,
  DecisionDto,
  RuntimeProcessHandle,
  TokenUsageRangeDto,
  TokenUsageSummaryDto,
  WorkspaceEventEnvelope
} from "@ponderosa/core";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createAgentDeletionAuthority } from "./agent-deletion-authority.js";
import { AgentWorkingCopyService } from "./agent-working-copy-service.js";
import {
  type ActiveRun,
  type AgentMessageCapability,
  type AgentRuntimeAuthority,
  type CreateServerOptions,
  type ManagementOperation,
  type ManagementPlan,
  type OneShotRuntimeTeardown,
  type OpeningPersistentRuntime,
  type PersistentRuntime,
  type PersistentRuntimeTeardown,
  type PonderosaServer,
  type Subscriber
} from "./app-contracts.js";
import { ASSET_LIMITS, AssetStore } from "./assets.js";
import { createBrowserAuthority } from "./browser-authority.js";
import { readInstallationManagedBrowserPolicy } from "./managed-browser-policy.js";
import { ComputerUseSessions } from "./computer-use/session.js";
import { linuxComputerUseAvailable, startLinuxComputerUse } from "./computer-use/linux-driver.js";
import { macDesktopAvailable } from "./computer-use/mac-desktop-driver.js";
import { computerUseBrowserAvailable, registerComputerUseRoutes } from "./routes/computer-use.js";
import { createCommunicationArtifactAuthority } from "./communication-artifacts.js";
import { createCommunicationJournal } from "./communication-journal.js";
import { createCommunicationProjectionReconciler } from "./communication-projection-reconciler.js";
import { ContextCursorStore } from "./context-cursors.js";
import { pollSettingsTransitionReservations } from "./context-transition-admission.js";
import { createCoordinationScheduler } from "./coordination-scheduler-service.js";
import { createDeploymentControl } from "./deployment-control.js";
import { AUTH_RETRY_BACKOFF_MS, EngineAuthStatusCache } from "./engine-auth-cache.js";
import { EngineAvailabilityStore } from "./engine-availability-store.js";
import { ResourceAdmission } from "./resource-admission.js";
import { providerProcessHandleFacade } from "./provider-session-facade.js";
import {
  createEngineControlPlane,
  ProviderAdapterBoundaryError,
} from "./engine-control-plane.js";
import { createLinkPreviewService } from "./link-preview-service.js";

import { createAssistantChatDeletion } from "./assistant-chat-deletion.js";
import { createOperationalNotifications } from "./operational-notifications.js";
import {
  descriptorRelativeFilesystemCapability
} from "./project-file-access.js";
import { ProviderUsageCache } from "./provider-usage-cache.js";
import { providerUnavailableNotificationBody } from "./provider-availability-detail.js";
import { restrictedProviderExceptionLogDetail } from "./provider-exception-properties.js";
import { ProviderProcessAuthority } from "./provider-process-authority.js";
import { PocketVoice } from "./pocket-voice.js";
import { registerAgentSurface } from "./routes/agent-surface.js";
import { registerApplicationRoutes } from "./routes/application-routes.js";
import { DraftService } from "./routes/drafts.js";
import {
  createProjectFolderPathBoundary
} from "./routes/project-folders.js";
import { registerServerControlRoutes } from "./routes/server-control.js";
import { createRuntimeAuthority, runtimeCleanupFailed } from "./runtime-authority.js";
import { createRuntimeEventAuthority } from "./runtime-event-authority.js";
import { RuntimeElicitationBroker } from "./runtime-elicitation-broker.js";
import {
  cleanupAgentRuntimeAttachments,
  cleanupAllRuntimeAttachments,
} from "./runtime-attachments.js";
import type { ServerContext } from "./server-context.js";
import { registerServerLifecycle } from "./server-lifecycle.js";
import { LauncherRecordAuthority } from "./launcher-record-authority.js";
import { createConversationDeletionAuthority } from "./conversation-deletion-authority.js";
import {
  publishWorkspaceEvent,
  reconcileCommittedProjectDeletion as reconcileProjectDeletionWorkspace,
  reconcileCommittedProjectDeletions as reconcileProjectDeletionsWorkspace,
} from "./project-deletion-workspace-reconciliation.js";
import { createServerReadModels } from "./server-read-models.js";
import {
  registerBodyParsers,
  registerRequestSecurityHooks,
} from "./server-request-hooks.js";
import { createWebPushConfiguration } from "./web-push-configuration.js";
import { ServerMetrics } from "./server-metrics.js";
export {
  collectReachableArtifactIds,
  rewritePortableArtifactReferences
} from "./artifact-refs.js";
export {
  conciseConversationTitle,
  semanticConversationTitle
} from "./conversation-titles.js";
export {
  normalizeExternalCitations
} from "./external-content.js";
export {
  parseGitStatus
} from "./git-status.js";
export {
  notificationKindForCommunication,
  notificationPreferenceMatches, workspaceAgentEventCategory
} from "./notification-routing.js";
export {
  isProjectFileReferenceAllowed
} from "./project-files.js";
export {
  PROVIDER_TOOL_CONTRACT_HASH,
  providerSessionContractHash
} from "./runtime-selection.js";
export {
  parseTokenUsageRange
} from "./token-usage.js";

export type { CreateServerOptions, EngineRegistration, PonderosaServer } from "./app-contracts.js";

export function createServer(opts: CreateServerOptions): PonderosaServer {
  const managedBrowserPolicy = Object.freeze({ ...(opts.managedBrowserPolicy ?? readInstallationManagedBrowserPolicy()) });
  // Provider processes and their opaque sessions do not survive a daemon
  // restart, so no runtime-only attachment path can remain authoritative.
  const store = opts.store ?? new AgentStore(opts.dataDir);
  const startupDisposers: Array<() => void> = opts.store ? [] : [() => store.abortStartup()];
  try {
  AgentStore.assertCurrent(store);
  const admission = store.stateAdmission();
  try {
    admission.assertRoot(opts.dataDir);
    if (opts.launcherRecords) LauncherRecordAuthority.assertCurrent(opts.launcherRecords, admission);
    opts = { ...opts, managedBrowserPolicy, reportedDataDir: opts.reportedDataDir ?? opts.dataDir, dataDir: admission.dataDir };
  } finally { admission.close(); }
  configureBranchAdmissionHold(store.sqlite, process.env.PONDEROSA_BRANCH_ADMISSION_HOLD);
  cleanupAllRuntimeAttachments(opts.dataDir);
  const networkSecurity: import("@ponderosa/core").ReadinessDto["networkSecurity"] = {
    mode: "trusted_network", bindHost: opts.networkSecurity?.bindHost ?? "127.0.0.1",
    authenticationRequired: false, detail: "Network access is managed by the user; browser origin checks remain enabled.",
  };
  const artifactFilesystem = descriptorRelativeFilesystemCapability(opts.dataDir);
  const processContainment = process.platform === "win32"
    ? windowsJobObjectsSupported()
      ? { ok: true, detail: "Windows Job Object authority is available" }
      : { ok: false, detail: "Windows Job Object authority is unavailable" }
    : { ok: true, detail: "POSIX process-group authority is available" };
  const artifactFilesystemError = () => !artifactFilesystem.ok
    ? `artifact-dependent work is unavailable: ${artifactFilesystem.detail}`
    : !processContainment.ok
      ? `durable work is unavailable: ${processContainment.detail}`
      : undefined;
  const assets = new AssetStore(opts.dataDir);
  startupDisposers.push(() => assets.close());
  const workspace = new WorkspaceStore(opts.dataDir);
  startupDisposers.push(() => workspace.close());
  store.configureCommunicationAttachmentMetadataAuthority((projectId, artifact) =>
    assets.managedProjectArtifactMetadataIsAuthoritative(projectId, artifact));
  let dispatchSettledModeratorFollowups = (_scope: {agentId?: string; engineId?: string} = {}, _refreshReadiness = false): void => {};
  let moderatorProviderBlocked = (_moderatorId: string, _respondentId: string, _refreshing?: Set<string>): boolean => true;
  const moderatorReadinessTimers = new Map<string, {at: number; timer: NodeJS.Timeout}>();
  const moderatorHostHolds = new Set<string>();
  let dispatchSettledAssistantEvidence = (_agentId?: string): void => {};
  const coordinationV3 = new CoordinationV3Store(store.sqlite, {
    onRunSettled: agentId => {
      dispatchSettledAssistantEvidence(agentId);
      dispatchSettledModeratorFollowups({agentId});
    },
    canonicalTaskDecisions: runIds => workspace.decisionsForRuns(runIds),
    attachmentAuthority: {
      resolve: (projectId, agentId, attachmentId) =>
        assets.authoritativeRuntimeAttachment(projectId, agentId, attachmentId),
    },
    artifactAuthority: (projectId, artifact) =>
      assets.authoritativeRuntimeArtifact(projectId, artifact),
    managedArtifactAttachmentAuthority: ({ projectId, artifactIds, sender, audience }) => {
      if (sender.kind !== "agent") throw new Error("managed artifacts may only be attached by an Agent");
      let totalBytes = 0;
      for (const artifactId of artifactIds) {
        const artifact = store.getProjectArtifact(projectId, artifactId);
        if (!artifact || artifact.projectId !== projectId ||
            !store.agentCanReadProjectArtifact(projectId, artifactId, sender.agentId) ||
            !assets.managedProjectArtifactMetadataIsAuthoritative(projectId, artifact)) {
          throw new Error("managed artifact attachment is unavailable or unauthorized");
        }
        totalBytes += artifact.size ?? 0;
        if (totalBytes > ASSET_LIMITS.maxMessageBytes) {
          throw new Error("managed artifact attachments exceed the message byte limit");
        }
        switch (audience.kind) {
          case "organization":
            if (audience.organizationId !== projectId ||
                !store.projectArtifactIsOrganizationVisible(projectId, artifactId)) {
              throw new Error("managed artifact attachment audience is unauthorized");
            }
            break;
          case "agents":
            if (audience.agentIds.some((agentId) =>
              !store.agentCanReadProjectArtifact(projectId, artifactId, agentId))) {
              throw new Error("managed artifact attachment audience is unauthorized");
            }
            break;
          case "user_agent":
            if (!store.operatorCanReadProjectArtifact(projectId, artifactId) ||
                !store.agentCanReadProjectArtifact(projectId, artifactId, audience.agentId)) {
              throw new Error("managed artifact attachment audience is unauthorized");
            }
            break;
          case "user_agents":
            if (!store.operatorCanReadProjectArtifact(projectId, artifactId) ||
                audience.agentIds.some((agentId) =>
                  !store.agentCanReadProjectArtifact(projectId, artifactId, agentId))) {
              throw new Error("managed artifact attachment audience is unauthorized");
            }
            break;
          case "user":
            if (!store.operatorCanReadProjectArtifact(projectId, artifactId)) {
              throw new Error("managed artifact attachment audience is unauthorized");
            }
            break;
          default: {
            const unhandledAudience: never = audience;
            void unhandledAudience;
            throw new Error("managed artifact attachment audience is unsupported");
          }
        }
      }
    },
    managedArtifactAttachmentRevalidator: ({ projectId, artifactIds }) => {
      for (const artifactId of artifactIds) {
        const artifact = store.getProjectArtifact(projectId, artifactId);
        if (!artifact || !assets.managedProjectArtifactIsAvailable(projectId, artifact)) {
          throw new Error("managed artifact attachment bytes are unavailable");
        }
      }
    },
  });
  const {
    communicationArtifactAccess,
    prepareUserCommunicationText,
    projectCommunicationArtifact,
    requestArtifactAccess,
    runtimeArtifactMetadata,
    stageCommunicationArtifact,
  } = createCommunicationArtifactAuthority({ dataDir: opts.dataDir, assets, store });
  const coordinationV3WorkerId = `server:${randomUUID()}`;
  const providerProcessAuthority = new ProviderProcessAuthority(store.sqlite, coordinationV3WorkerId);
  const providerStarts = new ProviderStartAuthority(store.sqlite,coordinationV3WorkerId,providerProcessAuthority);
  const runtimeElicitations = new RuntimeElicitationBroker();
  // Startup recovery terminates any surviving prior-boot provider group before
  // readiness. Retire prompts whose sensitive live half cannot cross the boot.
  for (const decision of workspace.listDecisions({ status: "pending" })) {
    if (!decision.runtimeAction) continue;
    workspace.cancelDecision(decision.id);
  }
  const workspaceSubscribers = new Set<(event: WorkspaceEventEnvelope) => void>();
  const liveSseClosures = new Set<() => void>();
  let assistantTasks: AssistantTaskStore | undefined;
  let gmailArrival: ReturnType<typeof createAssistantGmailArrival> | undefined;
  let reconcileAssistantTasks: (event?: WorkspaceEventEnvelope["event"], includeDue?: boolean) => void = () => {};
  let observeAssistantChatDeletion = (_id: string): void => {};
  let reconcileAssistantChatDeletions = async (): Promise<void> => {};
  const publishWorkspace = (event: WorkspaceEventEnvelope): void => {
    const change = event.event;
    reconcileAssistantTasks(change);
    if (change.type === "notification_changed" && change.decisionId) {
      observeAssistantChatDeletion(change.decisionId);
      const decisionAgent = workspace.getDecision(change.decisionId)?.agentId;
      if (decisionAgent) queueMicrotask(()=>dispatchSettledModeratorFollowups({agentId: decisionAgent}));
    }
    if (change.type === "provider_status_changed" && (!change.usageCreditsInvalidated || change.authenticationObserved)) {
      queueMicrotask(()=>{
        if (change.engineId) dispatchSettledModeratorFollowups({engineId: change.engineId});
        else {
          const held = [...moderatorHostHolds];
          moderatorHostHolds.clear();
          for (const engineId of held) dispatchSettledModeratorFollowups({engineId});
        }
      });
    }
    if (((change.type === "notification_changed" && change.decisionId) ||
         (change.type === "conversation_changed" && change.action === "deleted") ||
         (change.type === "project_changed" && change.action !== "used")) && change.projectId) {
      if (change.type === "notification_changed" && change.decisionId) {
        try {
          const chatId = workspace.getDecision(change.decisionId)?.conversationId;
          if (chatId) coordinationV3.enqueueCoordinationAttentionChat(change.projectId, chatId);
        } catch (err) {
          app.log.warn({ err }, "Workflow notification change could not be queued.");
        }
      }
      void scheduleCoordinationAttentionNotifications(change.projectId);
    }
    publishWorkspaceEvent(workspaceSubscribers, event, error => {
      app.log.warn({ err: error, workspaceEventId: event.id }, "workspace subscriber publication failed");
    });
  };
  const appendWorkspace = (event: Parameters<WorkspaceStore["append"]>[0]): WorkspaceEventEnvelope => {
    const stored = workspace.append(event);
    publishWorkspace(stored);
    return stored;
  };
  const publishWorkspaceSince = (cursor: number): void => {
    for (const event of workspace.readSince(cursor)) publishWorkspace(event);
  };
  const reconcileCommittedProjectDeletion = (projectId: string): WorkspaceEventEnvelope => {
    return reconcileProjectDeletionWorkspace(workspace, publishWorkspace, projectId);
  };
  const reconcileCommittedProjectDeletions = (): void => {
    reconcileProjectDeletionsWorkspace(store, workspace, publishWorkspace);
  };
  const activeContextRecoveries=new Map<string,import("./routes/provider-commands.js").ContextRecoveryOperation>();
  const contextRecoveryMaintenance={reconcile:async()=>{},recovering:(_agentId:string)=>false};
  const contextRecoveryActivity=(agentId:string):"running"|"cleanup_pending"|"idle"=>{const operation=activeContextRecoveries.get(agentId);if(!operation)return contextRecoveryMaintenance.recovering(agentId)?'running':'idle';
    if(operation.phase==='cleanup_pending'&&!operation.stopped&&(coordinationV3.contextRecovery.active(agentId)?.progress?.maintenanceAttempts??0)>=3)return 'idle';
    return operation.phase==='cleanup_pending'?'cleanup_pending':'running';};
  const contextRecoveryRunning=(agentId:string)=>contextRecoveryActivity(agentId)!=='idle';
  const { vapid, webPushConfiguration, webPushConfigurationDetail, webPushConfigured, webPushDelivery } =
    createWebPushConfiguration(opts.dataDir, workspace, publishWorkspaceSince, store, () => {
      reconcileCommunicationFailureNotifications();
      pollSettingsTransitionReservations({ app, opts, store, coordinationV3, workspace, engineAuthStatuses, createOperationalNotification, resolveOperationalNotification,contextRecoveryRunning });
    }, error => app.log.error({ err: error }, "notification reconciliation before push failed"),
    notice => reconcileNotificationPushEligibility(notice));
  store.recoverInterruptedExecutions();
  let closed = false;
  const diagnosticOperations = new Map<Promise<unknown>, string>();
  const activeCodexDiagnosticIds = new Set<string>();
  const trackDiagnostic = (operation: Promise<unknown>, purpose: string): void => {
    diagnosticOperations.set(operation, purpose);
    void operation.then(() => diagnosticOperations.delete(operation), () => diagnosticOperations.delete(operation));
  };
  const engines = new Map(opts.engines.map((engine) => {
    const diagnostic = <T>(kind: string, probe: (options?: import("@ponderosa/core").EngineProbeOptions) => Promise<T>) => (options?: import("@ponderosa/core").EngineProbeOptions): Promise<T> => {
      if (closed) return Promise.reject(new Error("Server is shutting down"));
      const purpose = `${engine.adapter.id} ${kind} diagnostic`;
      const processIds = new Set<string>();
      let settled = false;
      const operation = (async () => {
        await providerProcessAuthority.terminatePurpose(purpose);
        if (closed) throw new Error("Server is shutting down");
        try {
          return await probe({ ...options, onRuntimeSpawned: (raw: RuntimeProcessHandle) => {
            const id = providerProcessAuthority.register(providerProcessHandleFacade(raw), { purpose });
            if (!settled && engine.adapter.id === "codex" && id) {
              processIds.add(id);
              activeCodexDiagnosticIds.add(id);
            }
            if (closed) throw new Error("Server is shutting down");
          } });
        } finally {
          // A probe admitted before shutdown may register its native child after
          // an await. Keep storage/cleanup authority until that probe settles.
          if (closed) await providerProcessAuthority.terminatePurpose(purpose);
          // A failed close is not an expired availability observation: retain its
          // exact process receipt until exit is observed, even after backoff.
          try { providerProcessAuthority.pruneExited(); }
          catch { app.log.warn({ engineId: engine.adapter.id, purpose }, "provider diagnostic exit could not be confirmed"); }
        }
      })().finally(() => {
        settled = true;
        // Any receipt that survives probe settlement still fences admission.
        for (const id of processIds) activeCodexDiagnosticIds.delete(id);
      });
      trackDiagnostic(operation, purpose);
      return operation;
    };
    return [engine.adapter.id, { ...engine, adapter:providerStarts.wrap(engine.adapter),
      ...(engine.authStatus ? { authStatus: diagnostic("authentication", options => engine.authStatus!(options)) } : {}),
      ...(engine.availabilityProbe ? { availabilityProbe: diagnostic("availability", options => engine.availabilityProbe!(options)) } : {}),
    }];
  }));
  const drainEngineDiagnostics = async (): Promise<void> => {
    await Promise.allSettled(diagnosticOperations.keys());
    await providerProcessAuthority.terminateDiagnostics();
  };
  const applyOperatorModelOptions = (): void => {
    const models = workspace.getPreferences().claudeModelOptions.map((model) => ({
      id: model.id,
      label: model.label ?? model.id,
      ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
      kind: "exact" as const,
      source: "operator" as const,
      ...(model.validatedAt ? { validatedAt: model.validatedAt } : {}),
      availability: model.availability ?? "available" as const,
      ...(model.unavailableReason ? { unavailableReason: model.unavailableReason } : {}),
    }));
    for (const { adapter } of engines.values()) {
      adapter.setOperatorModelOptions?.(models);
    }
  };
  applyOperatorModelOptions();
  const tokenUsage = (
    scope: Parameters<AgentStore['getTokenUsage']>[0],
    range: TokenUsageRangeDto = {},
  ): TokenUsageSummaryDto => store.getTokenUsage(scope, range);
  const activeRuns = new Map<string, ActiveRun>();
  const managementPlans = new Map<string, ManagementPlan>(
    store.listAgentManagementPlans().map((plan) => [plan.id, plan]),
  );
  const isArtifactDependentWorkIntake = (method: string, url: string, body?: unknown): boolean => {
    if (method !== "POST" && method !== "PUT" && method !== "PATCH" && method !== "DELETE") return false;
    const pathname = url.split("?", 1)[0]!;
    if (method === "DELETE") return false;
    if (pathname === "/api/agent-management") {
      if (method !== "POST" || !body || typeof body !== "object" || Array.isArray(body)) return false;
      const input = body as { action?: unknown; operations?: unknown; planId?: unknown };
      if (input.action === "plan") {
        return Array.isArray(input.operations) && input.operations.some((operation) =>
          operation && typeof operation === "object" && !Array.isArray(operation) &&
          (operation as { kind?: unknown }).kind === "create_agent");
      }
      if (input.action === "apply" && typeof input.planId === "string") {
        return Boolean(managementPlans.get(input.planId.trim())?.operations.some((operation) => operation.kind === "create_agent"));
      }
      return false;
    }
    // Draft attachments remain ephemeral editor state. They do not enter the
    // Agent asset authority or scheduling state until a separately fenced send.
    return pathname === "/api/agent-messages" || pathname === "/api/agent-coordinate" ||
      pathname === "/api/agent-request-updates" || pathname === "/api/agent-spawn" ||
      /^\/api\/branches\/[^/]+\/executions\/[^/]+\/(?:adopt-host-request|restore-host-graph|rewind-historical)$/u.test(pathname) ||
      /^\/api\/agents\/[^/]+\/(?:messages|attachments)$/u.test(pathname) ||
      /^\/api\/conversations\/[^/]+\/(?:messages|direct-messages|collaboration\/messages)$/u.test(pathname) ||
      /^\/api\/requests\/[^/]+\/retry$/u.test(pathname) ||
      /^\/api\/projects\/[^/]+\/agents$/u.test(pathname) ||
      /^\/api\/projects\/[^/]+\/import-agents$/u.test(pathname) ||
      /^\/api\/projects\/[^/]+\/(?:import-agent-package|copy-agent|agent-import-operations)$/u.test(pathname) ||
      /^\/api\/projects\/[^/]+\/message-deliveries\/[^/]+\/(?:retry|cancel)$/u.test(pathname) ||
      /^\/api\/decisions\/[^/]+\/respond$/u.test(pathname);
  };
  const publicManagementOperations = (operations: ManagementOperation[]): ManagementOperation[] => operations.map((operation) => {
    const providerOperation = { ...operation };
    delete providerOperation.targetRunId;
    return providerOperation;
  });
  const {
    closeLinkPreviewPair,
    closeLinkPreviewRegistration,
    closeLinkPreviewsForAgent,
    linkPreviewCloseGraceMs,
    linkPreviewHeartbeatMs,
    linkPreviewMaxConnectionLifetimeMs,
    linkPreviewMaxIdleMs,
    linkPreviewOwned,
    linkPreviews,
    linkPreviewUpgrade,
    linkPreviewWss,
    registerRoutes: registerLinkPreviewRoutes,
  } = createLinkPreviewService({
    options: opts.linkPreviewScheduling,
    store,
    activeRuns,
    ownsActiveRun: (agentId, run) => ownsActiveRun(agentId, run),
  });
  const runtimeAuthorities = new Map<string, AgentRuntimeAuthority>();
  const runtimeAuthority = (agentId: string, create = false): AgentRuntimeAuthority | undefined => {
    const existing = runtimeAuthorities.get(agentId);
    if (existing || !create) return existing;
    const created: AgentRuntimeAuthority = { oneShots: new Map(), retryAttempt: 0 };
    runtimeAuthorities.set(agentId, created);
    return created;
  };
  const pruneRuntimeAuthority = (agentId: string, authority: AgentRuntimeAuthority): void => {
    if (!authority.opening && !authority.reusable && !authority.closing && authority.oneShots.size === 0 && !authority.retryTimer &&
        !authority.retryInProgress &&
        runtimeAuthorities.get(agentId) === authority) {
      runtimeAuthorities.delete(agentId);
    }
  };
  const reusableRuntime = (agentId: string): PersistentRuntime | undefined => runtimeAuthority(agentId)?.reusable;
  const openingRuntime = (agentId: string): OpeningPersistentRuntime | undefined => runtimeAuthority(agentId)?.opening;
  const closingRuntime = (agentId: string): PersistentRuntimeTeardown | undefined => runtimeAuthority(agentId)?.closing;
  const oneShotRuntime = (agentId: string, runId: string): OneShotRuntimeTeardown | undefined =>
    runtimeAuthority(agentId)?.oneShots.get(runId);
  const organizationEnvelopeStates = new Map<string, { sessionId: string; hash: string }>();
  let wakeProviderScheduler: (() => void) | undefined;
  let wakeAssistantSetup: (() => void) | undefined;
  const providerStatusChanged = (engineId?: string, creditRevokedThrough?: import("@ponderosa/core").ProviderCreditObservationDto) => {
    appendWorkspace({
      type: "provider_status_changed",
      ...(engineId ? { engineId } : {}),
      ...(creditRevokedThrough ? { usageCreditsInvalidated: true, authenticationObserved: true, creditRevokedThrough } : {}),
    });
    wakeProviderScheduler?.();
    wakeAssistantSetup?.();
  };
  const resourceAdmission = new ResourceAdmission(opts.resourceAdmission ?? {
    enabled: process.env.PONDEROSA_RESOURCE_ADMISSION !== "off",
    strictDiskPressure: process.env.PONDEROSA_RESOURCE_DISK_PRESSURE === "strict",
    ...(process.env.PONDEROSA_RESOURCE_RESERVE_MIB ? { reserveBytes: Number(process.env.PONDEROSA_RESOURCE_RESERVE_MIB) * 1024 * 1024 } : {}),
    ...(process.env.PONDEROSA_RESOURCE_STARTUP_MIB ? { startupBytes: Number(process.env.PONDEROSA_RESOURCE_STARTUP_MIB) * 1024 * 1024 } : {}),
  }, opts.resourceAdmissionObservation?.sample, opts.resourceAdmissionObservation?.now,
  opts.resourceAdmissionObservation?.platform, () => providerStatusChanged());
  const engineAvailability = new EngineAvailabilityStore(
    opts.dataDir,
    opts.buildRevision?.trim() || "development",
    providerStatusChanged,
  );
  // Usage helpers only query the provider account; they need an ordinary cwd,
  // not the opaque reference reserved for application-owned storage I/O.
  const providerUsage = new ProviderUsageCache(process.platform === "linux" ? opts.dataDir : process.cwd(), undefined, undefined, (handle, providerId) => {
    providerProcessAuthority.register(handle, { purpose: `${providerId} provider usage` });
  }, (event) => {
    app.log.warn(event, "provider usage retrieval failed");
  }, (creditRevokedThrough) => {
    appendWorkspace({ type: "provider_status_changed", engineId: "codex", usageCreditsInvalidated: true, creditRevokedThrough });
  });
  const engineAuthStatuses = new EngineAuthStatusCache(providerStatusChanged, (id) => {
    if (id !== "codex") return undefined;
    const revoke = providerUsage.captureCreditRevocation();
    return (authenticated, billingMode) => {
      const revoked = (!authenticated || billingMode === "api") && revoke(false);
      providerStatusChanged(id, revoked ? providerUsage.creditRevocationCursor() : undefined);
    };
  });
  const providerEnabled = (engineId: string): boolean => workspace.getPreferences().providerAvailability[engineId] !== false;
  const {
    agentWorkProjection,
    createOperationalNotification,
    reconcileCommunicationFailureNotifications,
    reconcileContextRolloverFormatNotifications,
    reconcileChatDeletionReviewActions,
    reconcileNotificationPushEligibility,
    reconcileOperationalActionClassification,
    startCoordinationAttentionNotifications,
    reconcileLegacyOperationalActions,
    scheduleCoordinationAttentionNotifications,
    stopCoordinationAttentionNotifications,
    reconcileProjectDeletionOperationalNotifications,
    reconcileProjectWorkspace,
    resolveOperationalNotification,
  } = createOperationalNotifications({
    contextRecoveryRunning,
    store,
    coordinationV3,
    workspace,
    publishWorkspaceSince,
    logError: (meta, message) => app.log.error(meta, message),
  });
  startupDisposers.push(() => { void stopCoordinationAttentionNotifications(); });
  for (const engineId of engines.keys()) {
    const denial = engineAvailability.denial(engineId);
    if (denial && providerEnabled(engineId)) createOperationalNotification({
      dedupeKey: `provider:${engineId}:unavailable`,
      category: "provider",
      severity: "attention",
      title: `${engines.get(engineId)?.adapter.displayName ?? engineId} Is Unavailable`,
      body: providerUnavailableNotificationBody(denial.detail, denial.failureCategory),
      action: { kind: "open_settings", targetId: engineId },
    });
    if (!providerEnabled(engineId)) resolveOperationalNotification(`provider:${engineId}:unavailable`);
  }
  const deletingProjectIds = new Set(store.listPendingProjectDeletions().map((entry) => entry.projectId));
  const deletingAgentIds = new Set<string>([...deletingProjectIds].flatMap((projectId) =>
    store.listAgents(projectId, { includePendingCreation: true }).map((agent) => agent.id)));
  const initialAgentCreations = store.listRecoverableAgentCreationOperations();
  for (const operation of initialAgentCreations) {
    for (const agentId of operation.agentIds) deletingAgentIds.add(agentId);
  }
  const deletingConversationIds = new Set(
    store.listPendingConversationDeletionReceipts().map((receipt) => receipt.conversationId),
  );
  const agentCreationConversationLeases = new Map<string, number>();
  const conversationDeliveryLeases = new Map<string, number>();
  const agentDeliveryLeases = new Map<string, number>();
  const deletingAttachmentKeys = new Set<string>();
  const reconcilingAssetAgentIds = new Set<string>();
  const assetMaintenanceDispatchWaits = new Map<string, {projectId:string; activationIds:Set<string>}>();
  const observedAssetMaintenance = new Map<string, {sinceMs: number; reported: boolean}>();
  const contextCursors = new ContextCursorStore(opts.dataDir);
  const {
    browserScopeForRun,
    browserProfiles,
    browserSessions,
    closeAgentBrowsers,
    closeRunBrowser: closeRunBrowserOnly,
    closeRunBrowserAfterRun: closeRunBrowserOnlyAfterRun,
    projectBrowserDto,
    projectBrowserGrants,
    projectBrowserScope,
    projectBrowserSessions,
    restoreSharedBrowsers,
    verifyRetainedBrowserCustody,
    verifyBrowserBrokerLease,
  } = createBrowserAuthority({
    assets,
    dataDir: opts.dataDir,
    browserServiceSocket: opts.browserServiceSocket,
    managedBrowserPolicy,
    verifyManagedBrowserBroker,
    assertRecoveredBeforeOpen: () => {
      if (browserRecovery || browserRecoveryFailed) {
        throw new BrowserSessionError("Managed browser startup recovery is pending or incomplete.", 503, "browser_recovery_required");
      }
    },
    store,
    activeRuns,
    publish: (agentId, stored) => publish(agentId, stored),
    logWarn: (meta, message) => app.log.warn(meta, message),
    persistRuntimeEvent: (agentId, run, event) => persistRuntimeEvent(agentId, run, event as LogEvent),
    providerProcessAuthority,
    browserAdmissionAllowed: (scope) => {
      if (!scope.owner || deletingProjectIds.has(scope.projectId) || deletingAgentIds.has(scope.agentId) ||
          (scope.conversationId && deletingConversationIds.has(scope.conversationId)) ||
          (scope.actorAgentId && deletingAgentIds.has(scope.actorAgentId))) return false;
      if (scope.owner.kind === "chat") {
        const chat = store.getConversation(scope.owner.conversationId);
        if (!chat || chat.deletedAt || chat.projectId !== scope.projectId || scope.conversationId !== chat.id) return false;
      }
      const shared = scope.agentId === browserOwnerId(scope.owner) || scope.agentId === "project-browser:saved-browser";
      const actorId = scope.actorAgentId ?? (!shared ? scope.agentId : undefined);
      if (!actorId) return true;
      const actor = store.getAgent(actorId), run = activeRuns.get(actorId);
      if (!actor || !run || run.runId !== (scope.actorRunId ?? scope.runId) || run.conversationId !== actor.conversationId || !ownsActiveRun(actorId, run)) return false;
      const actorChat = store.getConversation(actor.conversationId);
      if (!actorChat || actorChat.deletedAt || actorChat.projectId !== actor.projectId || deletingConversationIds.has(actorChat.id)) return false;
      if (scope.owner.kind === "chat" && actor.conversationId !== scope.owner.conversationId) return false;
      if (scope.owner.kind === "saved" && !browserProfiles.hasSavedBrowserAccess(actor.projectId, actor.id)) return false;
      if (!shared) return !run.finalSubmissionGrant;
      const grant = projectBrowserGrants.get(browserOwnerId(scope.owner));
      if (!grant || grant.agentId !== actorId || grant.runId !== run.runId ||
          (run.finalSubmissionGrant && grant !== run.finalSubmissionGrant)) return false;
      return true;
    },
  });
  startupDisposers.push(() => browserProfiles.close());
  const applyResolvedSavedBrowserApproval = (decision: DecisionDto): boolean => {
    const scope = decision.approvalScope;
    if (scope?.kind !== "saved_browser" || decision.status !== "resolved" ||
        decision.response?.optionId !== "approve") return true;
    if (managedBrowserPolicy.mode === "off") return false;
    const agent = store.getAgent(scope.agentId);
    if (decision.projectId !== scope.projectId || decision.agentId !== scope.agentId ||
        !agent || agent.projectId !== scope.projectId ||
        deletingProjectIds.has(scope.projectId) || deletingAgentIds.has(scope.agentId) ||
        browserProfiles.savedBrowser()?.profileId !== scope.profileId) return false;
    return browserProfiles.applySavedBrowserApproval(decision.id, scope.profileId, scope.projectId, scope.agentId);
  };
  const managedWorkspacesRoot = path.resolve(opts.dataDir, "workspaces");
  const projectFolderPathBoundary = createProjectFolderPathBoundary({
    managedWorkspacesRoot,
    allowedBrowseRoots: opts.allowedBrowseRoots,
  });
  const drafts = new DraftService(opts.dataDir, store, workspace, assets);
  const desktopSessions = new ComputerUseSessions(startLinuxComputerUse,
    () => app.log.warn("Computer Use desktop cleanup is pending"));
  const desktopAvailable = () => engines.has("codex") && providerEnabled("codex") &&
    (linuxComputerUseAvailable() || macDesktopAvailable() ||
      (managedBrowserPolicy.mode === "on" && computerUseBrowserAvailable()));
  const closeRunBrowser: typeof closeRunBrowserOnly = async (agentId, run, reason) => {
    await Promise.all([closeRunBrowserOnly(agentId, run, reason), desktopSessions.closeForRun(run.runId)]);
  };
  const closeRunBrowserAfterRun: typeof closeRunBrowserOnlyAfterRun = async (agentId, run, reason) => {
    await Promise.all([closeRunBrowserOnlyAfterRun(agentId, run, reason),
      desktopSessions.closeForRun(run.runId).catch(() => app.log.warn("Computer Use desktop cleanup is pending"))]);
  };
  const agentMessageCapabilities = new Map<string, AgentMessageCapability>();
  // An agent can request rollover while its capability is live. The reset is
  // applied only after the turn ends, so it never destroys an in-flight session.
  const scheduledSessionRollovers = new Map<string, string>();
  // Crossing a context threshold at the end of one Run schedules a handoff
  // instruction for the next Run that continues the same provider session.
  const contextRolloverPending = new Map<string, {
    sessionId: string;
    usedTokens: number;
    at: string;
  }>();
  const clearAgentResumeSession = (
    agentId: string,
    reason: Parameters<typeof store.clearResumeSession>[1],
  ): boolean => {
    contextRolloverPending.delete(agentId);
    if (!activeRuns.has(agentId)) {
      cleanupAgentRuntimeAttachments(opts.dataDir, agentId);
    }
    return store.clearResumeSession(agentId, reason);
  };
  // Capability used only by this server's queue dispatcher. It prevents a client
  // from attaching arbitrary collaboration history to a direct agent request.
  // Prevent an internal dequeue from being appended to the tail if another
  // request claims the agent in the tiny dispatch race window.
  // Capability used by Project chat to invoke the same active-run send path as
  // Agent chat without allowing clients to forge canonical communication IDs.
  const v3DispatchKey = randomUUID();
  const subscribers = new Map<string, Set<Subscriber>>();
  // A crashed daemon may leave scheduler Runs or Activations behind. Reapply
  // the durable Project deletion fence before scheduler leasing starts.
  for (const projectId of deletingProjectIds) coordinationV3.prepareProjectDeletion(projectId);
  const projectDeletionInFlightIds = new Set<string>();
  const {
    communicationReconciliation,
    dirtyCommunicationProjects,
    generateConversationTitle,
    recordCommunication,
    refreshCommunicationReconciliation,
    scheduleCommunicationReconciliation,
    startCommunicationReconciliation,
    stopCommunicationReconciliation,
  } = createCommunicationJournal({
    store,
    workspace,
    webPushConfigured,
    webPushDelivery,
    publishWorkspaceSince,
    appendWorkspace,
    logReconciliationError: (projectId, err) =>
      app.log.error({ projectId, err }, "communication projection verification failed"),
  });
  const setClosed = (): void => {
    closed = true;
    for (const {timer} of moderatorReadinessTimers.values()) clearTimeout(timer);
    moderatorReadinessTimers.clear();
    stopCommunicationReconciliation();
  };
  const executionLeaseMs = 6 * 60 * 1000;
  const executionHeartbeatMs = Math.max(1, Math.floor(executionLeaseMs / 3));
  // Once provider execution is claimed, its scheduler fence must remain valid
  // for at least the host execution lease. A shorter dispatch lease is useful
  // before acceptance but must never expire healthy provider work.
  const coordinationV3LeaseMs = Math.max(opts.communicationV3?.leaseMs ?? executionLeaseMs, executionLeaseMs);
  const executionLeaseNow = Date.now;
  const setExecutionLeaseTimer = (callback: () => void, delayMs: number) => setTimeout(callback, delayMs);
  const clearExecutionLeaseTimer = clearTimeout;
  const leaseExpiry = () => new Date(executionLeaseNow() + executionLeaseMs).toISOString();
  const runtimeStallAfterMs = 30_000;
  const runtimeIdleTtlMs = 90_000;
  const configuredMaxIdleSessions = Number.parseInt(process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS ?? "", 10);
  const requestedMaxIdleSessions = configuredMaxIdleSessions;
  const runtimeMaxIdleSessions = Number.isInteger(requestedMaxIdleSessions) && requestedMaxIdleSessions >= 0
    ? requestedMaxIdleSessions
    : 0;
  const runtimeSessionNow = Date.now;
  const setRuntimeIdleTimer = (callback: () => void, delayMs: number) => setTimeout(callback, delayMs);
  const clearRuntimeIdleTimer = clearTimeout;
  const runtimeAuthorityRetryBaseMs = 500;
  const runtimeAuthorityRetryMaxMs = 30_000;
  const runtimeAuthorityRetryRandom = Math.random;
  const setRuntimeAuthorityRetryTimer = (callback: () => void, delayMs: number) => setTimeout(callback, delayMs);
  const clearRuntimeAuthorityRetryTimer = clearTimeout;

  const {
    cancelRuntimeIdleClose,
    capabilityMatchesCleanupRun,
    capabilityOwnsAuthoritativeRun,
    detachPersistentRuntime,
    drainProviderRuntimeAuthority,
    ownsActiveRun,
    ownsActiveRunForAuditDrain,
    pendingRuntimeAuthorityCount,
    persistentRootExited,
    persistentRuntimeForTermination,
    reconcileAgentRuntimeAuthority,
    retireCompletedContextRolloverSession,
    runAuthorization,
    scheduleRuntimeIdleClose,
    teardownOneShotRuntime,
    teardownOpeningRuntime,
    teardownPersistentRuntime,
    teardownPersistentRuntimeInBackground,
  } = createRuntimeAuthority({
    providerProcessAuthority,
    runtimeAuthorities,
    activeRuns,
    agentMessageCapabilities,
    organizationEnvelopeStates,
    scheduledSessionRollovers,
    store,
    coordinationV3,
    coordinationV3WorkerId,
    runtimeAuthorityRetryBaseMs,
    runtimeAuthorityRetryMaxMs,
    runtimeAuthorityRetryRandom,
    runtimeIdleTtlMs,
    runtimeMaxIdleSessions,
    runtimeSessionNow,
    setRuntimeIdleTimer,
    clearRuntimeIdleTimer,
    setRuntimeAuthorityRetryTimer,
    clearRuntimeAuthorityRetryTimer,
    runtimeAuthority,
    pruneRuntimeAuthority,
    reusableRuntime,
    openingRuntime,
    closingRuntime,
    clearAgentResumeSession,
    closeRunBrowser: closeRunBrowserAfterRun,
    closeLinkPreviewsForAgent,
    publish: (agentId, stored) => publish(agentId, stored),
    publishMessageDeliveryChanged: (agentId) => publishMessageDeliveryChanged(agentId),
    createOperationalNotification,
    resolveOperationalNotification,
    notifyScheduler: () => coordinationV3Scheduler?.notify(),
    isClosed: () => closed,
    logError: (meta, message) => app.log.error(meta, message),
    transitionRun: (agentId, run, state) => transitionRun(agentId, run, state),
    clearRunLeaseTimer: (run) => clearRunLeaseTimer(run),
    clearRunLivenessTimer: (run) => clearRunLivenessTimer(run),
  });

  const {
    claimActiveRun,
    clearRunLeaseTimer,
    clearRunLivenessTimer,
    persistRuntimeEvent,
    receiveRuntimeEvent,
    releaseActiveRun,
    renewExecutionLease,
    scheduleRuntimeLivenessHeartbeat,
    transitionRun,
  } = createRuntimeEventAuthority({
    createOperationalNotification,
    resolveOperationalNotification,
    onRunClaimed: (agentId, run) => {
      const agent = store.getAgent(agentId);
      if (managedBrowserPolicy.mode === "on" && agent) {
        projectBrowserSessions.bindNextRun(projectBrowserScope(chatBrowserOwnerId(agent.conversationId)), agentId, run.runId, run.conversationId);
        projectBrowserSessions.bindNextRun(projectBrowserScope("saved-browser"), agentId, run.runId, run.conversationId);
      }
    },
    opts,
    activeRuns,
    store,
    coordinationV3,
    coordinationV3WorkerId,
    assets,
    executionLeaseNow,
    executionHeartbeatMs,
    executionLeaseMs,
    setExecutionLeaseTimer,
    clearExecutionLeaseTimer,
    leaseExpiry,
    ownsActiveRunForAuditDrain,
    closeRunBrowser: closeRunBrowserAfterRun,
    closeLinkPreviewsForAgent,
    publish: (agentId, stored) => publish(agentId, stored),
    publishMessageDeliveryChanged: (agentId) => publishMessageDeliveryChanged(agentId),
    notifyManagerOfChildFailure: (agentId, executionId, failure) =>
      notifyManagerOfChildFailure(agentId, executionId, failure),
    notifyScheduler: () => coordinationV3Scheduler?.notify(),
    isClosed: () => closed,
    logWarn: (meta, message) => app.log.warn(meta, message),
    drainDeploymentIdleAuthorities,
    agentMessageCapabilities,
    scheduledSessionRollovers,
    persistentRuntimeForTermination,
    teardownPersistentRuntimeInBackground,
    coordinationV3LeaseMs,
  });

  const {
    agentDetail,
    agentHealth,
    observeRuntimeStalls,
    agentMessages,
    canonicalConversationContext,
    collaborationViewDetail,
    conversationDetail,
    withMessagePresentation,
    deliveryReceiptsForCommunications,
    ensureDecisionResponseActivation,
    publishCoordinationV3Changed,
    publishMessageDeliveryChanged,
    teamDirectory,
  } = createServerReadModels({
    contextRecoveryActivity,
    runtimeCleanupFailed: (agentId) => runtimeCleanupFailed(runtimeAuthority(agentId)),
    admissionBlocker: (agent) => {
      const registration = engines.get(agent.activeEngine);
      return registration ? runtimeAdmissionBlocker(agent.activeEngine, registration) : { kind: "provider_unavailable", providerId: agent.activeEngine.slice(0, 128) };
    },
    assetMaintenanceInProgress: agentId => reconcilingAssetAgentIds.has(agentId),
    foregroundReservationOwner: () => coordinationV3.assistantForegroundReservationOwner(),
    schedulerWait: () => {
      if (!coordinationV3Scheduler.isLeasingRuns()) return "deployment_drain";
      if (coordinationV3.activeRunCount() + coordinationV3Scheduler.interpretationSlots() >= coordinationV3Scheduler.effectiveRunCapacity()) {
        return "scheduler_capacity";
      }
    },
    store,
    coordinationV3,
    workspace,
    managementPlans,
    activeRuns,
    scheduledSessionRollovers,
    runtimeStallAfterMs,
    reusableRuntime,
    transitionRun,
    appendWorkspace,
    publish: (agentId, stored) => publish(agentId, stored),
    reconcileCommunicationNotifications: reconcileCommunicationFailureNotifications,
    scheduleCoordinationAttentionNotifications,
    isClosed: () => closed,
  });

  const app = Fastify({
    rewriteUrl:rewriteProductUrl,
    bodyLimit: ASSET_LIMITS.maxRequestBytes,
    // A bounded two-upload lane permits an 80 MiB phone upload without
    // weakening the ordinary JSON/text body limits.
    requestTimeout: 120_000,
    connectionTimeout: 10_000,
    keepAliveTimeout: 72_000,
    maxRequestsPerSocket: 1_000,
    // Startup recovery intentionally completes before the listener accepts work.
    // Large durable datasets can require several minutes to reconcile, so
    // keep the boundary bounded without forcing a restart loop.
    pluginTimeout: 10 * 60_000,
    logger: opts.logger === false ? false : {
      redact: {
        paths: ["req.headers.authorization", "req.headers.x-ponderosa-prompt-access", "req.headers.x-ponderosa-computer-use-dispatch"],
        censor: "[REDACTED]",
      },
    },
  }) as unknown as PonderosaServer;
  registerProductScope(app,store,workspace,request=>{
    const token=request.headers.authorization?.replace(/^Bearer\s+/i,''),capability=token?agentMessageCapabilities.get(token):undefined;
    if(capability?.conversationId){
      if(!coordinationV3.ownsRun(capability.v3SchedulerRunId,capability.v3FencingToken,coordinationV3WorkerId))return capability.conversationId;
      return {conversationId:capability.conversationId,agentId:capability.agentId,runId:capability.v3SchedulerRunId,fencingToken:capability.v3FencingToken};
    }
    if(request.headers['x-ponderosa-v3-dispatch']===v3DispatchKey){
      const id=(request.params as {id?:string})?.id,body=request.body as {v3SchedulerRunId?:string;v3FencingToken?:number}|undefined,conversationId=id?store.getAgent(id)?.conversationId:undefined;
      if(id&&conversationId&&body?.v3SchedulerRunId&&Number.isSafeInteger(body.v3FencingToken)&&coordinationV3.ownsRun(body.v3SchedulerRunId,body.v3FencingToken!,coordinationV3WorkerId)&&store.sqlite.prepare('SELECT 1 FROM scheduler_runs WHERE id=? AND agent_id=?').get(body.v3SchedulerRunId,id))return {conversationId,agentId:id,runId:body.v3SchedulerRunId,fencingToken:body.v3FencingToken!};
    }
    return undefined;
  });
  const guardedBrowserScope = (agentId: string, runId: string, conversationId: string, discovery = false) => {
    const run = activeRuns.get(agentId);
    if (!run || run.runId !== runId || run.conversationId !== conversationId || !ownsActiveRun(agentId, run)) return undefined;
    const owner = chatBrowserOwnerId(conversationId);
    if (discovery) return projectBrowserScope(owner, { agentId, runId });
    const grant = projectBrowserGrants.get(owner);
    if (grant?.agentId !== agentId || grant.runId !== runId) return undefined;
    const runtimeForm = run.runtimeFormBrowserGrant;
    if (runtimeForm) {
      const session = projectBrowserSessions.get(owner);
      if (runtimeForm.grant !== grant || runtimeForm.sessionId !== session?.id ||
          runtimeForm.controlEpoch !== session.controlEpoch || session.controlOwner !== "agent") return undefined;
    }
    return projectBrowserScope(owner, grant);
  };
  registerGuardedFormRoute(app, opts.dataDir, projectBrowserSessions, guardedBrowserScope,
    (owner, packet, packetHash) => verifyRuntimeFormApproval(store, workspace, owner, packet, packetHash),
    async (scope, session) => {
      const agentId = scope.actorAgentId!, runId = scope.actorRunId!;
      const key = chatBrowserOwnerId(scope.conversationId!);
      const previous = projectBrowserGrants.get(key);
      const run = activeRuns.get(agentId);
      if (!run || run.runId !== runId || run.finalSubmissionGrant || !ownsActiveRun(agentId, run) ||
          (previous && (previous.agentId !== agentId || previous.runId !== runId)) ||
          projectBrowserGrants.get("saved-browser")?.agentId === agentId) {
        throw new BrowserSessionError("The active Run cannot claim the guarded Chat browser.", 409);
      }
      const grant = { agentId, runId };
      projectBrowserGrants.set(key, grant);
      // Keep the Run pinned even if claiming or later revoking the Chat browser
      // fails. Its tool route must not fall back to an ordinary browser.
      run.runtimeFormBrowserGrant = { sessionId: session.id, controlEpoch: -1, grant };
      try {
        const privateScope = browserScopeForRun(agentId, run);
        if (privateScope) await browserSessions.closeRun(privateScope, "guarded_form_browser_granted");
        if (projectBrowserGrants.get(key) !== grant || !ownsActiveRun(agentId, run) ||
            projectBrowserSessions.get(scope.agentId)?.id !== session.id) {
          throw new BrowserSessionError("The exact Run or guarded session changed.", 409);
        }
        const controlled = await projectBrowserSessions.setControl(projectBrowserScope(key, grant), "agent", session.controlEpoch);
        run.runtimeFormBrowserGrant = { sessionId: session.id, controlEpoch: controlled.controlEpoch, grant };
        return controlled;
      } catch (error) {
        if (projectBrowserGrants.get(key) === grant) {
          if (previous) projectBrowserGrants.set(key, previous);
          else projectBrowserGrants.delete(key);
        }
        throw error;
      }
    });
  registerGuardedFixtureRoute(app, opts.dataDir, projectBrowserSessions, guardedBrowserScope);
  registerGuardedHostedSubmit(app, opts.dataDir, projectBrowserSessions, guardedBrowserScope);
  const serverMetrics = new ServerMetrics(opts.dataDir, store.startupProfile());
  serverMetrics.install(app);
  let browserRecovery: Promise<void> | undefined;
  let browserRecoveryFailed = false;
  let brokerHold: BrowserBrokerHoldDto | undefined;
  let browserBrokerRecheck: ReturnType<typeof setTimeout> | undefined;
  function holdBrowserBroker(phase: BrowserBrokerHoldDto["phase"], code: BrowserBrokerHoldDto["code"], reason: string): void {
    if (!brokerHold || brokerHold.recoveredAt) {
      brokerHold = { failedAt: new Date().toISOString(), phase, code, reason };
      app.log.warn(brokerHold, "Managed browser broker unavailable");
      scheduleBrowserBrokerRecheck();
    }
  }
  function recoverBrowserBroker(): void {
    if (!brokerHold || brokerHold.recoveredAt) return;
    brokerHold = { ...brokerHold, recoveredAt: new Date().toISOString() };
    app.log.info(brokerHold, "Managed browser broker recovered");
  }
  async function verifyBrowserHoldCustody(hold: BrowserBrokerHoldDto): Promise<boolean> {
    return !closed && brokerHold === hold && !hold.recoveredAt &&
      !projectBrowserSessions.unresolvedRetainedCustody(browserSessions) &&
      await verifyRetainedBrowserCustody() && !closed && brokerHold === hold;
  }
  function pendingDrainBrokerHold(): BrowserBrokerHoldDto | undefined {
    if (!closed && managedBrowserPolicy.mode === "on" && deploymentControl.isDraining() &&
        !browserRecovery && !browserRecoveryFailed && brokerHold?.phase === "lease" && !brokerHold.recoveredAt) {
      return brokerHold;
    }
  }
  function scheduleBrowserBrokerRecheck(delayMs = 0): void {
    if (browserBrokerRecheck || !verifyBrowserBrokerLease || !pendingDrainBrokerHold()) return;
    const verifyLease = verifyBrowserBrokerLease;
    // Keep restart maintenance independent of ordinary admission and readiness reads.
    browserBrokerRecheck = setTimeout(async () => {
      try {
        const hold = pendingDrainBrokerHold();
        if (hold && await verifyLease() && pendingDrainBrokerHold() === hold &&
            await verifyBrowserHoldCustody(hold) && pendingDrainBrokerHold() === hold) {
          recoverBrowserBroker();
        }
      } catch {
        // An unavailable broker or unverified custody still blocks restart.
      } finally {
        browserBrokerRecheck = undefined;
        scheduleBrowserBrokerRecheck(1_000);
      }
    }, delayMs);
    browserBrokerRecheck.unref();
  }
  async function verifyManagedBrowserBroker(): Promise<void> {
    let code: BrowserBrokerHoldDto["code"] = "unknown";
    let reason = "The browser broker verification failed.";
    try {
      if (await verifyBrowserBrokerLease?.()) {
        if (brokerHold && await verifyBrowserHoldCustody(brokerHold)) recoverBrowserBroker();
        return;
      }
      code = "lease_rejected";
      reason = "The current browser broker lease could not be verified.";
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      if (detail === "Browser service did not respond. No replacement was opened.") {
        code = "timeout";
        reason = "The browser broker verification timed out.";
      } else if (detail === "Browser application lease expired.") {
        code = "lease_rejected";
        reason = "The browser broker rejected the current application lease.";
      }
    }
    holdBrowserBroker("lease", code, reason);
    throw new BrowserSessionError(reason, 503, "browser_recovery_required");
  }
  app.addHook("onReady", async () => {
    if (managedBrowserPolicy.mode === "off") return;
    browserRecovery = restoreSharedBrowsers().then(() => {
      if (projectBrowserSessions.unresolvedRetainedCustody(browserSessions)) {
        holdBrowserBroker("startup", "unresolved_custody", "Retained browser custody could not be verified.");
      }
    }).catch(error => {
      browserRecoveryFailed = true;
      holdBrowserBroker("startup", "unknown", "Browser startup recovery is incomplete.");
      app.log.warn({ err: error }, "Retained browser startup recovery is incomplete.");
    }).finally(() => {
      browserRecovery = undefined;
      if (!closed) drainDeploymentIdleAuthorities();
    });
    // Direct installations only reconcile local residue. Broker negotiation
    // and retained adoption are independent of ordinary listener readiness.
    if (!verifyBrowserBrokerLease) await browserRecovery;
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ProjectDeletionInProgressError) {
      return reply.code(409).send({ error: error.message });
    }
    if (!(error instanceof ProviderAdapterBoundaryError)) throw error;
    request.log.error({
      providerError: restrictedProviderExceptionLogDetail(error),
      engineId: error.engineId,
      operation: error.operation,
    }, "provider adapter operation failed at public boundary");
    return reply.code(503).send(error.publicResponse);
  });
  app.log.info(store.startupProfile(), "agent store startup completed");
  for (const { projectId } of store.startupProfile().recoveryIssues) {
    createOperationalNotification({
      dedupeKey: `project:${projectId}:projection-recovery`,
      renewAfterRecovery: true, category: "system", severity: "attention",
      title: "Project Recovery Needs Attention",
      body: `Project ${projectId} could not be loaded. Its retained data is preserved. Check the server startup log for the recovery error.`,
    });
  }
  for (const project of store.listProjects()) {
    resolveOperationalNotification(`project:${project.id}:projection-recovery`, true);
  }

  // Repair operational projections before the listener accepts reads. Further
  // reconciliation is driven by canonical coordination/delivery mutations.
  reconcileCommunicationFailureNotifications();
  reconcileContextRolloverFormatNotifications();
  reconcileOperationalActionClassification();
  app.addHook("onReady", async () => { startCoordinationAttentionNotifications(); });
  const limits = { ...ASSET_LIMITS, maxAttachmentsPerMessage: ASSET_LIMITS.maxAssetsPerMessage };
  const serverContext: ServerContext = { opts, limits, agentDetail, store, tokenUsage };
  const {
    cachedModelOptions,
    prepareEngineModels,
    closeCapabilityDiscoveryAuthority,
    closeCapabilityDiscoveryProcess,
    discoverEngineCapabilities,
    discoverEngineModelCatalog,
    drainEngineCapabilityDiscoveries,
    drainEngineModelCatalogDiscoveries,
    engineCapabilityDiscoveries,
    engineCapabilityDiscoveryAuthorities,
    engineDto,
    engineModelCatalogCache,
    engineModelCatalogDiscoveries,
    engineModelCatalogDiscoveryAuthorities,
    invalidateEngineCapabilities,
    markEngineModelUnavailable,
    providerUsageCenter,
    providerUsageState,
    captureProviderAvailability,
    providerAvailabilityChanged,
    readEngineCapabilities,
    refreshProviderUsageAfterRun,
    reportProviderAccountChanged,
    reportRuntimeCapabilitiesChanged,
    runtimeStatus,
    runtimeAdmissionBlocker,
    validateEngineModel,
  } = createEngineControlPlane({
    resourceAdmission,
    engines,
    store,
    workspace,
    engineAuthStatuses,
    engineAvailability,
    providerUsage,
    providerEnabled,
    activeRuns,
    appendWorkspace,
    applyOperatorModelOptions,
    publishWorkspaceSince,
    app,
    deletingProjectIds,
    isClosed: () => closed,
    providerProcessAuthority,
    activeCodexDiagnosticIds,
  });
app.server.on("upgrade", linkPreviewUpgrade);
  const workingCopies = new AgentWorkingCopyService(opts.dataDir, store);
  const {
    cancelAgentDecisions,
    awaitProjectDeletionBarrier,
    terminateRuntimeHandle,
    processAgentDeletionCleanup,
    commitAgentDeletion,
  } = createAgentDeletionAuthority({
    onDeletionCommitted: projectId => { void scheduleCoordinationAttentionNotifications(projectId); },
    purgeAgentMemory:receipt=>localMemoryFor(app)?.purgeAgents(receipt)??Promise.resolve(),
    opts,
    store,
    coordinationV3,
    workspace,
    runtimeElicitations,
    activeRuns,
    subscribers,
    scheduledSessionRollovers,
    contextRolloverPending,
    deletingAgentIds,
    agentDeliveryLeases,
    agentAttachmentDeletionInProgress: agentId => [...deletingAttachmentKeys]
      .some((key) => key.startsWith(`${agentId}\0`)),
    reconcilingAssetAgentIds,
    contextCursors,
    appendWorkspace,
    publishWorkspaceSince,
    closeLinkPreviewsForAgent,
    detachPersistentRuntime,
    teardownPersistentRuntime,
    drainProviderRuntimeAuthority,
    drainEngineCapabilityDiscoveries,
    drafts,
    notifyScheduler: () => coordinationV3Scheduler.notify(),
    createOperationalNotification,
    resolveOperationalNotification,
    providerProcessAuthority,
    browserProfiles,
    closeAgentBrowsers,
    workingCopies,
    assets,
  });
  let branchScripts:BranchScriptService|undefined;
  let branchSources:BranchTriggerSourceService|undefined;
  let sourceAdmission:boolean|undefined;
  const nextDiagnosticRecheck = new Map<string, number>();
  let reconcileNativeAssistantDeadlines = (_force = false) => 0;
  let assistantMessageIntake: ReturnType<typeof createAssistantMessageIntake> | undefined;
  const coordinationV3Scheduler = createCoordinationScheduler(app, {
    beginAssistantIntake: (signal, activationId) => assistantMessageIntake?.begin(signal, activationId),
    releaseAssistantIntakeReservations: () => assistantMessageIntake?.releaseFinishedReservations(),
    reconcileAssistantDeadlines: () => { reconcileNativeAssistantDeadlines(); },
    workflowOperations:{
      tick:async admit=>{
        reconcileLegacyOperationalActions();
        for (const [id, engine] of engines) {
          const purposes = [`${id} authentication diagnostic`, `${id} availability diagnostic`];
          const cleanup = `${id} diagnostic cleanup`;
          if (closed || Date.now() < (nextDiagnosticRecheck.get(id) ?? 0) ||
              [...diagnosticOperations.values()].some(purpose => purpose === cleanup || purposes.includes(purpose)) ||
              !purposes.some(purpose => providerProcessAuthority.count({ purpose }))) continue;
          const operation = (async () => {
            const authBeforeCleanup = engineAuthStatuses.snapshot(id);
            const [authenticationRetired, availabilityRetired] = await Promise.all(purposes.map(purpose => providerProcessAuthority.recheckDiagnostic(purpose, error => {
              app.log.warn({ engineId: id, purpose, cleanupDetail: restrictedProviderExceptionLogDetail(error) },
                "provider diagnostic exit could not be confirmed");
            })));
            if (!closed && (authenticationRetired || availabilityRetired) && !purposes.some(purpose => providerProcessAuthority.count({ purpose }))) {
              if (authenticationRetired && authBeforeCleanup.diagnosticFailure && authBeforeCleanup.observedAt &&
                  ![...diagnosticOperations.values()].some(purpose => purposes.includes(purpose)) &&
                  engineAuthStatuses.confirmDiagnosticExit(id, authBeforeCleanup.observedAt)) return;
              const auth = engineAuthStatuses.snapshot(id);
              // A valid result can outlive the cleanup hold. Refreshing it here would create another hold.
              if (admit && engine.authStatus && providerEnabled(id) &&
                  (auth.state === "unknown" || auth.diagnosticFailure) &&
                  resourceAdmission?.snapshot(activeRuns.size).state !== "held") {
                await engineAuthStatuses.refresh(id, engine.authStatus);
              } else {
                providerStatusChanged(id);
              }
            }
          })().catch(error => {
            app.log.warn({ engineId: id, cleanupDetail: restrictedProviderExceptionLogDetail(error) }, "provider diagnostic recheck failed");
          }).finally(() => {
            nextDiagnosticRecheck.set(id, Date.now() + AUTH_RETRY_BACKOFF_MS);
          });
          trackDiagnostic(operation, cleanup);
        }
        const codex = engines.get("codex");
        if (admit && codex?.authStatus && providerEnabled("codex") && codex.isInstalled?.() !== false
          && resourceAdmission?.snapshot(activeRuns.size).state !== "held") {
          engineAuthStatuses.refreshBeforeExpiry("codex", () => codex.authStatus!({ proactiveAuthRefresh: true }));
        }
        if(sourceAdmission!==admit){await branchSources?.refresh();sourceAdmission=admit;}
        await branchScripts?.tick(admit);
        // Already committed native changes, including a settled Run releasing a coalesced task wake.
        if (admit) reconcileAssistantTasks();
      },
      requestStop:()=>{branchSources?.requestStop();branchScripts?.requestStop();gmailArrival?.requestStop();},
      stop:async()=>{
        const results=await Promise.allSettled([branchSources?.stop(),branchScripts?.stop(),gmailArrival?.stop()]);
        const failures=results.flatMap(result=>result.status==='rejected'?[result.reason]:[]);
        if(failures.length)throw new AggregateError(failures,'Branch shutdown remains pending');
      },
    },
    resourceAdmission,
    opts,
    store,
    assets,
    coordinationV3,
    workspace,
    activeRuns,
    contextRecoveryRunning,
    contextRecoveryMaintenance,
    runtimeAuthorities,
    deletingAgentIds,
    reconcilingAssetAgentIds,
    observeAssetMaintenance: (agentId, now) => {
      let wait = observedAssetMaintenance.get(agentId);
      if (!wait) {
        wait = {sinceMs:now, reported:false};
        observedAssetMaintenance.set(agentId, wait);
      }
      const durationMs = now - wait.sinceMs;
      if (!wait.reported && durationMs >= 120_000) {
        wait.reported = true;
        app.log.warn({agentId, durationMs, nextCheckMs:opts.communicationV3?.pollMs ?? 250},
          "Attachment cleanup continues to hold Agent dispatch");
      }
    },
    engines,
    engineAuthStatuses,
    createOperationalNotification,
    resolveOperationalNotification,
    cachedModelOptions,
    runtimeStatus,
    runtimeAdmissionBlocker,
    agentMessageCapabilities,
    scheduledSessionRollovers,
    coordinationV3WorkerId,
    coordinationV3LeaseMs,
    v3DispatchKey,
    appendWorkspace,
    closeLinkPreviewsForAgent,
    terminateRuntimeHandle,
    closeRunBrowser,
    persistentRuntimeForTermination,
    clearAgentResumeSession,
    clearRunLeaseTimer,
    clearRunLivenessTimer,
    renewExecutionLease,
    publishCoordinationV3Changed,
    publishMessageDeliveryChanged,
    drainDeploymentIdleAuthorities,
    communicationArtifactAccess,
    projectCommunicationArtifact,
    providerProcessAuthority,
  });
  wakeProviderScheduler = () => coordinationV3Scheduler.notify();
  let deploymentControl!: ReturnType<typeof createDeploymentControl>;
  function drainDeploymentIdleAuthorities(): void {
    deploymentControl.drainIdleAuthorities();
    scheduleBrowserBrokerRecheck();
  }
  deploymentControl = createDeploymentControl(app, {
    dataDir: opts.dataDir,
    startDrained: opts.startDrained,
    browserBrokerHold: () => brokerHold,
    browserRecoveryIncomplete: () => Boolean(browserRecovery || browserRecoveryFailed),
    desktopStatus: () => desktopSessions.authorityStatus(),
    closeDesktop: () => desktopSessions.shutdown(),
    workflowStatus:()=>{
      const scripts=branchScripts?.authorityStatus();
      if(!scripts)return undefined;
      if(!closed&&!deploymentControl.isDraining())return scripts;
      const sources=branchSources?.drainStatus();
      const authorities=sources?.authorities??0,failures=sources?.retainedTeardownFailures??0;
      return {...scripts,authorities:scripts.authorities+authorities,pendingCleanupOperations:scripts.pendingCleanupOperations+authorities,retainedTeardownFailures:scripts.retainedTeardownFailures+failures,
        blockers:[...scripts.blockers,...(authorities?[{kind:'workflow' as const,status:'source_cleanup',reason:`${authorities} Branch filesystem watcher(s) remain active`}]:[])]};
    },
    store,
    coordinationV3,
    activeRuns,
    runtimeAuthorities,
    liveSseClosures,
    projectBrowserGrants,
    browserSessions,
    projectBrowserSessions,
    providerUsage,
    setClosed,
    pendingRuntimeAuthorityCount,
    teardownPersistentRuntimeInBackground,
  });
  const deploymentDrainSnapshot = deploymentControl.snapshot;
  const drainAttachmentUploads = registerBodyParsers(app);

  const {
    reconcileConversationRuntimeCommunicationProjections,
    reconcileRuntimeCommunicationProjections,
  } = createCommunicationProjectionReconciler({
    store,
    coordinationV3,
    assets,
    projectDeletionInProgress: projectId => deletingProjectIds.has(projectId),
    agentDeletionInProgress: agentId => deletingAgentIds.has(agentId),
    conversationDeletionInProgress: conversationId => deletingConversationIds.has(conversationId),
    attachmentDeletionInProgress: (agentId, attachmentId) =>
      deletingAttachmentKeys.has(`${agentId}\0${attachmentId}`),
    assetReconciliationInProgress: agentId => reconcilingAssetAgentIds.has(agentId),
    conversationDeliveryLeases,
    agentDeliveryLeases,
    recordCommunication,
    projectCommunicationArtifact,
    communicationArtifactAccess,
    scheduleCommunicationReconciliation,
    logError: (meta, message) => app.log.error(meta, message),
    logInfo: (meta, message) => app.log.info(meta, message),
    projectCommunicationToAgentAudit: (agentId, event, renderedText, attachments) =>
      projectCommunicationToAgentAudit(agentId, event, renderedText, attachments),
  });
  const { processConversationDeletionCleanup } = createConversationDeletionAuthority({
    onDeletionCommitted: projectId => { void scheduleCoordinationAttentionNotifications(projectId); },
    purgeChatMemory:id=>localMemoryFor(app)?.purgeChat(id)??Promise.resolve(),
    closeChatBrowsers: async conversationId => {
      await browserSessions.closeChat(conversationId, "chat_deleted", [projectBrowserSessions]);
      const key = chatBrowserOwnerId(conversationId);
      projectBrowserGrants.delete(key);
      browserProfiles.deleteChat(key);
    },
    assets,
    store,
    workspace,
    drafts,
    deletingConversationIds,
    agentCreationConversationLeases,
    conversationDeliveryLeases,
    reconcileConversationRuntimeCommunicationProjections,
    commitAgentDeletion,
    purgeCommunicationV4Conversation: conversationId =>
      coordinationV3.purgeCommunicationV4Conversation(conversationId),
    publishWorkspace,
  });

  registerRequestSecurityHooks(app, {
    opts,
    agentMessageCapabilities,
    deletingAgentIds,
    artifactFilesystemError,
    isArtifactDependentWorkIntake,
  });
  const activeAccessRevocation=createActiveAccessRevocation({store,coordinationV3,activeRuns,ownsRun:ownsActiveRun,
    wakeScheduler:()=>coordinationV3Scheduler.notify(),publishPause:publishMessageDeliveryChanged,
    publishVoiceInvalidation:(agentId,reply)=>publish(agentId,store.appendEvent(agentId,{type:"voice_reply",reply})),
    logError:(error,operation)=>app.log.error({err:error,operation},'access revocation notification failed')});
  app.addHook("onReady", async () => {
    if (!closed) startCommunicationReconciliation();
  });
  // Stop new scheduler/resource admissions before the existing memory fence.
  app.addHook("preClose", async () => {
    app.prepareForShutdown();
    clearTimeout(browserBrokerRecheck);
    coordinationV3Scheduler.requestStop();
    await desktopSessions.shutdown();
  });
  registerComputerUseRoutes(app, {
    store, workspace, activeRuns, capabilities: agentMessageCapabilities, sessions: desktopSessions,
    browserProfiles, browserProfileRoot: path.join(opts.dataDir, "browser-profiles"),
    managedBrowserEnabled: managedBrowserPolicy.mode === "on",
    available: desktopAvailable, ownsRun: capabilityOwnsAuthoritativeRun,
    report: (agentId, run, event) => {
      void persistRuntimeEvent(agentId, run, event).catch(() => app.log.warn("Computer Use activity could not be recorded"));
    },
    liveOwner: (projectId, agentId, conversationId) => !closed && !deletingProjectIds.has(projectId) &&
      !deletingAgentIds.has(agentId) && !deletingConversationIds.has(conversationId),
    publishWorkspaceSince,
    notifyScheduler: () => coordinationV3Scheduler.notify(),
  });
  registerLocalMemory(app,{opts,store,capabilities:agentMessageCapabilities,activeRuns,ownsRun:capabilityOwnsAuthoritativeRun,
    isAssistant:(agentId,chatId)=>{const assistant=outputApps.status().app;return assistant?.agentId===agentId&&assistant.chatId===chatId;},
    beforeGlobalMemoryRevocation:activeAccessRevocation.beforeGlobalMemoryRevocation,
    publishInvalidation:(agentId,event)=>publish(agentId,store.appendEvent(agentId,event))});

  const { wakeConversationDeletionCleanup } = registerServerLifecycle(app, {
    appendWorkspace,
    drainAttachmentUploads,
    drainBackgroundImports: () => application.drainBackgroundImports(),
    opts,
    store,
    assets,
    drafts,
    coordinationV3,
    workspace,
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
    attachmentDeletionInProgress: agentId => [...deletingAttachmentKeys]
      .some((key) => key.startsWith(`${agentId}\0`)),
    reconcilingAssetAgentIds,
    onAssetMaintenanceRelease: ownerId => {
      const observed = observedAssetMaintenance.delete(ownerId);
      const wait = assetMaintenanceDispatchWaits.get(ownerId);
      assetMaintenanceDispatchWaits.delete(ownerId);
      if (closed) return;
      if (wait) coordinationV3.releaseAssetMaintenanceWaits(wait.projectId, ownerId, wait.activationIds);
      if (wait || observed) coordinationV3Scheduler.notify();
    },
    projectBrowserGrants,
    browserProfiles,
    browserSessions,
    projectBrowserSessions,
    awaitBrowserStartupRecovery: () => browserRecovery,
    providerUsage,
    webPushDelivery,
    coordinationV3Scheduler,
    processAgentDeletionCleanup,
    processConversationDeletionCleanup,
    reconcileAssistantChatDeletions: () => reconcileAssistantChatDeletions(),
    reconcileRuntimeCommunicationProjections,
    retireCompletedContextRolloverSession,
    clearRunLeaseTimer,
    clearRunLivenessTimer,
    isClosed: () => closed,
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
    ensureDecisionResponseActivation,
    applyResolvedSavedBrowserApproval,
    refreshCommunicationReconciliation,
    stopCoordinationAttentionNotifications,
    closeRunBrowser: closeRunBrowserAfterRun,
    providerProcessAuthority,
  });

  const pocketVoice = new PocketVoice();
  const {
    notifyManagerOfChildFailure,
    projectBroadcastToAgentAudits,
    projectCommunicationToAgentAudit,
    publish,
    subscribe,
    agentCanReadRuntimeArtifact,
    authoritativeCommunicationDocument,
    managedProjectArtifactAgreesWithRuntime,
  } = registerAgentSurface(app, {
    assistantTaskStore: () => assistantTasks,
    pocketVoice,
    liveSseClosures,
    providerEnabled,
    opts,
    store,
    coordinationV3,
    subscribers,
    recordCommunication,
    scheduleCommunicationReconciliation,
    refreshProviderUsageAfterRun,
    appendWorkspace,
    publishCoordinationV3Changed,
    workspace,
    agentMessageCapabilities,
    activeRuns,
    capabilityOwnsAuthoritativeRun,
    publishWorkspaceSince,
    engines,
    managementPlans,
    deletingAgentIds,
    deletingProjectIds,
    deletingConversationIds,
    conversationDeliveryLeases,
    agentDeliveryLeases,
    cachedModelOptions,
    publicManagementOperations,
    commitAgentDeletion,
    assets,
    browserSessions,
    projectBrowserSessions,
    browserProfiles,
    projectBrowserGrants,
    projectBrowserScope,
    teamDirectory,
    runAuthorization,
    capabilityMatchesCleanupRun,
    projectCommunicationArtifact,
    requestArtifactAccess,
    runtimeArtifactMetadata,
    stageCommunicationArtifact,
    communicationArtifactAccess,
    reconcileRuntimeCommunicationProjections,
    resolveOperationalNotification,
    notifyScheduler: () => coordinationV3Scheduler.notify(),
    isClosed: () => closed,
  });

  registerServerControlRoutes(app, {
    opts,
    serverContext,
    store,
    coordinationV3,
    engines,
    activeRuns,
    networkSecurity,
    artifactFilesystem,
    processContainment,
    artifactFilesystemError,
    communicationReconciliation,
    coordinationV3Scheduler,
    isClosed: () => closed,
    setDeploymentDraining: deploymentControl.setDraining,
    deploymentDrainSnapshot,
    managedBrowserStatus: () => ({
      ...managedBrowserPolicy,
      availability: managedBrowserPolicy.mode === "off" ? "disabled" : browserRecovery ? "recovering"
        : brokerHold && !brokerHold.recoveredAt ? "unavailable" : "configured",
    }),
    drainDeploymentIdleAuthorities,
    runtimeStatus,
    serverMetrics,
  });

  const assignmentProviderAvailable = (id: string): boolean => {
    const provider = engines.get(id);
    return Boolean(provider && providerEnabled(id) && provider.isInstalled?.() !== false &&
      (!provider.authStatus || engineAuthStatuses.snapshot(id).authenticated !== false));
  };
  const assistantAssignmentWait = (id: string, agentId: string): "capacity" | "provider" | "access" | undefined => {
    const denied = assistantCheckPolicies.resolveForAgent(agentId).restrictedCapabilityIds;
    if ([CAPABILITY_IDS.workspaceRead, CAPABILITY_IDS.managedAgentCreate, CAPABILITY_IDS.workspaceStartWork]
      .some(capability => denied.includes(capability))) return "access";
    if (!assignmentProviderAvailable(id)) return "provider";
    if (!coordinationV3Scheduler.isLeasingRuns() || coordinationV3.activeRunCount() >= coordinationV3Scheduler.getMaxConcurrentRuns()) return "capacity";
  };

  const application=registerApplicationRoutes(app, {
    reconcileChatDeletionReviewActions,
    isNotificationPushCurrent: notice => reconcileNotificationPushEligibility(notice) === true,
    pocketVoice,
    assistantTaskStore: () => assistantTasks,
    assistantAssignmentWait,
    isAssistantChatAgent:(agentId, conversationId)=>{
      const assistant = outputApps.status().app;
      return assistant?.agentId === agentId && assistant.chatId === conversationId;
    },
    custodyOwner:()=>branches.custodyLifecycle,
    // Conservative live-host barrier also covers opening/closing native sessions without SQL rows.
    destinationRuntimeIdle:()=>activeRuns.size===0&&providerProcessAuthority.count()===0&&[...runtimeAuthorities.values()].every(authority=>pendingRuntimeAuthorityCount(authority)===0&&!authority.retryTimer&&!authority.retryInProgress&&authority.retryAttempt===0),
    assertLifecycleEffectsSettled:()=>{localMemoryFor(app)?.assertCheckpointSourceSettled();},
    opts,
    store,
    assets,
    coordinationV3,
    communicationArtifactAccess,
    prepareUserCommunicationText,
    projectCommunicationArtifact,
    runtimeArtifactMetadata,
    coordinationV3WorkerId,
    workspace,
    runtimeElicitations,
    providerProcessAuthority,
    workspaceSubscribers,
    liveSseClosures,
    appendWorkspace,
    reconcileCommittedProjectDeletion,
    publishWorkspaceSince,
    vapid,
    webPushConfiguration,
    webPushConfigurationDetail,
    webPushConfigured,
    engines,
    applyOperatorModelOptions,
    activeRuns,
    activeContextRecoveries,
    contextRecoveryMaintenance,
    closeLinkPreviewsForAgent,
    registerLinkPreviewRoutes,
    runtimeAuthorities,
    runtimeAuthority,
    pruneRuntimeAuthority,
    reusableRuntime,
    openingRuntime,
    closingRuntime,
    oneShotRuntime,
    organizationEnvelopeStates,
    engineAuthStatuses,
    engineAvailability,
    providerEnabled,
    resourceAdmissionHeld: async () => (await resourceAdmission.observe()).state === "held",
    moderatorDispatchBlocked: (moderatorId,respondentId)=>moderatorProviderBlocked(moderatorId,respondentId,new Set()),
    agentWorkProjection,
    createOperationalNotification,
    reconcileProjectWorkspace,
    resolveOperationalNotification,
    cancelAgentDecisions,
    awaitProjectDeletionBarrier,
    commitAgentDeletion,
    processAgentDeletionCleanup,
    processConversationDeletionCleanup,
    wakeConversationDeletionCleanup,
    contextCursors,
    browserScopeForRun,
    browserProfiles,
    onSavedBrowserAccessRevoked: () => desktopSessions.invalidateIfRestricted(),
    browserSessions,
    closeRunBrowser: closeRunBrowserAfterRun,
    projectBrowserDto,
    projectBrowserGrants,
    projectBrowserScope,
    projectBrowserSessions,
    managedWorkspacesRoot,
    projectFolderPathBoundary,
    drafts,
    agentMessageCapabilities,
    scheduledSessionRollovers,
    contextRolloverPending,
    clearAgentResumeSession,
    v3DispatchKey,
    subscribers,
    deletingProjectIds,
    deletingAgentIds,
    deletingConversationIds,
    agentCreationConversationLeases,
    conversationDeliveryLeases,
    agentDeliveryLeases,
    deletingAttachmentKeys,
    reconcilingAssetAgentIds,
    onAssetMaintenanceWait: (agentId, projectId, activationIds) => {
      const waiting = assetMaintenanceDispatchWaits.get(agentId);
      const exact = waiting?.projectId === projectId ? waiting.activationIds : new Set<string>();
      for (const id of activationIds) exact.add(id);
      assetMaintenanceDispatchWaits.set(agentId, {projectId, activationIds:exact});
    },
    agentAttachmentDeletionInProgress: agentId => [...deletingAttachmentKeys]
      .some((key) => key.startsWith(`${agentId}\0`)),
    projectDeletionInFlightIds,
    communicationReconciliation,
    dirtyCommunicationProjects,
    generateConversationTitle,
    recordCommunication,
    refreshCommunicationReconciliation,
    leaseExpiry,
    cancelRuntimeIdleClose,
    capabilityOwnsAuthoritativeRun,
    drainProviderRuntimeAuthority,
    ownsActiveRun,
    ownsActiveRunForAuditDrain,
    persistentRootExited,
    persistentRuntimeForTermination,
    reconcileAgentRuntimeAuthority,
    retireCompletedContextRolloverSession,
    scheduleRuntimeIdleClose,
    teardownOneShotRuntime,
    teardownOpeningRuntime,
    teardownPersistentRuntime,
    teardownPersistentRuntimeInBackground,
    claimActiveRun,
    clearRunLeaseTimer,
    clearRunLivenessTimer,
    persistRuntimeEvent,
    receiveRuntimeEvent,
    releaseActiveRun,
    renewExecutionLease,
    scheduleRuntimeLivenessHeartbeat,
    agentHealth,
    observeRuntimeStalls,
    agentMessages,
    canonicalConversationContext,
    collaborationViewDetail,
    conversationDetail,
    withMessagePresentation,
    deliveryReceiptsForCommunications,
    ensureDecisionResponseActivation,
    applyResolvedSavedBrowserApproval,
    publishCoordinationV3Changed,
    publishMessageDeliveryChanged,
    teamDirectory,
    serverContext,
    cachedModelOptions,
    prepareEngineModels,
    closeCapabilityDiscoveryAuthority,
    closeCapabilityDiscoveryProcess,
    discoverEngineCapabilities,
    discoverEngineModelCatalog,
    drainEngineCapabilityDiscoveries,
    drainEngineModelCatalogDiscoveries,
    engineCapabilityDiscoveryAuthorities,
    engineDto,
    engineModelCatalogCache,
    engineModelCatalogDiscoveryAuthorities,
    invalidateEngineCapabilities,
    markEngineModelUnavailable,
    providerUsageCenter,
    providerUsageState,
    captureProviderAvailability,
    providerAvailabilityChanged: (id,enabled)=>{
      providerAvailabilityChanged(id,enabled);
      if (enabled) queueMicrotask(()=>dispatchSettledModeratorFollowups({engineId:id},true));
    },
    readEngineCapabilities,
    refreshProviderUsageAfterRun,
    reportProviderAccountChanged,
    reportRuntimeCapabilitiesChanged,
    validateEngineModel,
    reconcileRuntimeCommunicationProjections,
    notifyManagerOfChildFailure,
    projectBroadcastToAgentAudits,
    projectCommunicationToAgentAudit,
    publish,
    subscribe,
    agentCanReadRuntimeArtifact,
    authoritativeCommunicationDocument,
    managedProjectArtifactAgreesWithRuntime,
    drainDeploymentIdleAuthorities,
    isClosed: () => closed,
    isDeploymentDraining: deploymentControl.isDraining,
    notifyScheduler: () => coordinationV3Scheduler.notify(),
    setMaxConcurrentRuns: (value) => {
      const previous = coordinationV3Scheduler.getMaxConcurrentRuns();
      coordinationV3Scheduler.setMaxConcurrentRuns(value);
      return value > previous;
    },
    workingCopies,
    serverMetrics,
  });

  const branches=new BranchStore(store.sqlite,coordinationV3,(projectId,eventId)=>store.getCommunicationEvent(projectId,eventId));
  const deleteBranchAgents=async(ids:string[],requireCurrentOwner?:()=>void)=>{
    requireCurrentOwner?.();
    const selected=new Set(ids);
    for(const receipt of store.listPendingAgentDeletionReceipts()){
      if(receipt.deletedAgentIds.some(id=>selected.has(id))){
        if(isMemoryCleanupHold(receipt.lastError))throw new Error(receipt.lastError);
        if(!await processAgentDeletionCleanup(receipt)){const current=store.getAgentDeletionReceiptByPreviewHash(receipt.previewHash);throw new Error(isMemoryCleanupHold(current?.lastError)?current!.lastError!:'Branch Agent cleanup remains pending');}
      }
    }
    requireCurrentOwner?.();
    const roots=ids.filter(id=>store.getAgent(id));if(!roots.length)return;
    const owner=store.getConversation(store.getAgent(roots[0]!)!.conversationId??'');
    if(!owner?.branchId)throw new Error('Branch Agent owner is unavailable');
    const preview=store.previewAgentDeletion(roots);
    for(const agent of preview.affectedAgents){
      const chat=store.getConversation(store.getAgent(agent.id)?.conversationId??'');
      if(chat?.branchId!==owner.branchId||chat.executionId!==owner.executionId)throw new Error('Branch cleanup would affect an unrelated Agent');
      if(!owner.executionId&&!store.sqlite.prepare("SELECT 1 FROM branch_installation_resources WHERE branch_id=? AND local_id=? AND state IN ('staging','retiring')").get(owner.branchId,agent.id))throw new Error('Branch cleanup would affect an active or unowned installed Agent');
    }
    const result=await commitAgentDeletion(roots,preview.previewHash,undefined,undefined,requireCurrentOwner);
    if(!result.deleted||result.cleanupPending){const receipt=store.getAgentDeletionReceiptByPreviewHash(preview.previewHash);throw new Error(isMemoryCleanupHold(receipt?.lastError)?receipt!.lastError!:'Branch Agent cleanup remains pending');}
  };
  const deleteBranchChat=async(id:string,expectedAgentIds?:string[])=>{
    try{const result=await application.deleteConversation(id,expectedAgentIds);if(!result.deleted||result.cleanupPending){const receipt=store.getConversationDeletionReceipt(id);throw new Error(isMemoryCleanupHold(receipt?.lastError)?receipt!.lastError!:'Branch Chat cleanup remains pending');}}
    catch(error){if((error as {statusCode?:number}).statusCode!==404)throw error;}
  };
  const branchResources=new BranchResourceService(branches,store,deleteBranchAgents,application.createChat,id=>deleteBranchChat(id,[]));
  branchResources.setGenerationExitDrain(async agentIds=>{
    const selected=new Set(agentIds),reason='Branch precleanup generation evidence capture';
    await providerStarts.drain(agentIds);
    await drainProviderRuntimeAuthority(reason,selected);
    await providerProcessAuthority.terminateAgents(selected,reason);
    for(const agentId of agentIds){
      const authority=runtimeAuthorities.get(agentId);
      if(activeRuns.has(agentId)||providerProcessAuthority.count({agentId})||authority&&(pendingRuntimeAuthorityCount(authority)>0||authority.retryTimer||authority.retryInProgress||authority.retryAttempt!==0))throw Error('Original generation runtime exit remains unconfirmed');
      const agent=store.getAgent(agentId);if(!agent?.conversationId)throw Error('Original generation identity unavailable before cleanup');
    }
    sealProviderNeverStarted(store.sqlite,coordinationV3WorkerId,agentIds);
    const first=store.getAgent(agentIds[0]!);if(!first?.conversationId)throw Error('Original generation Chat unavailable');
    const participants=agentIds.map(agentId=>({agentId,runIds:(store.sqlite.prepare('SELECT id FROM scheduler_runs WHERE agent_id=? ORDER BY id').all(agentId) as {id:string}[]).map(r=>r.id)}));
    providerProcessAuthority.readExitEvidence({projectId:first.projectId,conversationId:first.conversationId,participants});
  });

  const branchInstallations=new BranchInstallationService(store,branches,deleteBranchChat,id=>deleteBranchAgents([id]),application.createChat,branchId=>{
    const cursor=workspace.cursor();workspace.forEachNotification(notification=>{
      if(notification.branchId===branchId&&(notification.status??'open')==='open')workspace.setNotificationStatus(notification.id,'resolved');
    });publishWorkspaceSince(cursor);
  },workspace);
  branchInstallations.setEngine(application.packageEngine);
  branchResources.setPackageEngine(application.packageEngine);
  localMemoryFor(app)?.setExpertFinalCustodyVerifier((chatId,projectId)=>branchResources.verifyExpertFinalCustody(chatId,projectId));
  branchResources.setImporter(async(input,hooks,signal)=>{
    await application.packageEngine.importAgent(input.projectId,input.chatId,input.template,input.engineMapping,input.creationKey,{branchHooks:hooks,signal,accessSettingsResolution:input.accessSettingsResolution});
  });
  let nextScheduleHoldCheck = 0;
  const reconcileScheduleHolds = () => {
    const now = Date.now();
    if (now < nextScheduleHoldCheck) return;
    nextScheduleHoldCheck = now + 5_000;
    const holds = store.sqlite.prepare(`
      SELECT execution.id, branch.id AS branchId, branch.name
      FROM trigger_definitions source
      JOIN branches branch ON branch.trigger_id=source.id
      JOIN branch_executions execution ON execution.branch_id=branch.id
      WHERE source.source_kind='schedule' AND source.enabled=1 AND branch.enabled=1
        AND branch.deleting=0 AND execution.state IN ('running','waiting')
        AND EXISTS (
          SELECT 1 FROM branch_step_executions step
          JOIN branch_attempts attempt ON attempt.step_execution_id=step.id
          JOIN coordination_requests request ON request.id=attempt.request_id
          WHERE step.execution_id=execution.id AND attempt.state='waiting' AND request.state='outcome_unknown'
        )
    `).all() as Array<{id:string;branchId:string;name:string}>;
    const prefix = 'branch:schedule-held:';
    const open = new Set<string>();
    for (const hold of holds) {
      const dedupeKey = prefix + hold.id;
      open.add(dedupeKey);
      createOperationalNotification({
        dedupeKey, renewAfterRecovery:true, category:'coordination', severity:'attention',
        branchId:hold.branchId, branchExecutionId:hold.id,
        title:`${hold.name} schedule held`,
        body:'A running workflow is waiting for an Agent Request whose outcome is unknown. Review the Run and resolve the Request before starting more scheduled work.',
        action:{kind:'open_branch',targetId:hold.branchId},
      });
    }
    workspace.forEachOpenOperationalNotification(prefix, notice => {
      if (notice.dedupeKey && !open.has(notice.dedupeKey)) resolveOperationalNotification(notice.dedupeKey, true);
    });
  };
  branchScripts=new BranchScriptService(branches,store,coordinationV3WorkerId,{...opts.branches,resources:branchResources,installations:branchInstallations,appendAudit:appendWorkspace,
    canAdmit:()=>coordinationV3Scheduler.isLeasingRuns(),
    reconcileScheduleHolds: () => {
      try { reconcileScheduleHolds(); }
      catch (error) { app.log.error(freshFailureDiagnostic(error, "Schedule hold notices could not be refreshed")); }
    },
    notifyAction:input=>createOperationalNotification({dedupeKey:input.dedupeKey,branchId:input.branchId,branchExecutionId:input.branchExecutionId,projectId:input.projectId,conversationId:input.chatId,category:'system',severity:'info',push:true,title:input.title,body:input.body,action:{kind:'open_branch',targetId:input.branchId}}).id,
    notifyGate:input=>{createOperationalNotification({dedupeKey:input.dedupeKey,branchId:input.branchId,branchExecutionId:input.branchExecutionId,category:'decision',severity:'attention',push:true,title:input.title,body:input.body,action:{kind:'open_branch',targetId:input.branchId}});},
    resolveGateNotification:resolveOperationalNotification,
  });
  let scheduleDiagnosticCursor: {createdAt:string;id:string}|undefined;
  const assistantCheckPolicies=new CapabilityPolicyStore(store.sqlite);
  branchSources=new BranchTriggerSourceService({store,triggers:branches.triggers,
    sourceAvailable:()=>!closed&&coordinationV3Scheduler.isLeasingRuns(),
    logDiagnosticFailure:()=>app.log.error({code:'branch_source_diagnostic_write_failed'},'Branch source diagnostic could not be persisted'),
    notify:()=>coordinationV3Scheduler.notify(),
    assistantSchedule:trigger=>{
      if (outputApps.status().app?.branchId === trigger.branchId) reconcileAssistantTasks(undefined,true);
      const assistant=outputApps.defaultScheduledCheck(trigger.branchId);
      if(!assistant)return;
      try{
        if(assistantCheckPolicies.resolveForAgent(assistant.agentId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead))return {outcome:"restricted"};
        const scan=scanAssistantReport(store,assistant.agentId,assistant.everyMs??600000,assistantCheckPolicies);
        return scan?.fresh.length?{outcome:"work"}:{outcome:"quiet",advance:scan?.advance};
      }catch(error){
        app.log.warn(freshFailureDiagnostic(error,"Assistant scheduled source check failed"));
        return {outcome:"failed"};
      }
    },
    onAssistantCheck:(trigger,outcome)=>{
      const key=`assistant-check:${trigger.id}`;
      if(outcome!=="failed"){resolveOperationalNotification(key);return;}
      const recent=store.sqlite.prepare(`SELECT json_extract(provenance_json,'$.assistantCheck') outcome
        FROM trigger_occurrences WHERE trigger_id=? ORDER BY created_at DESC,rowid DESC LIMIT 3`).all(trigger.id) as {outcome:string|null}[];
      if(recent.length===3&&recent.every(row=>row.outcome==="failed"))createOperationalNotification({
        dedupeKey:key,renewAfterRecovery:true,branchId:trigger.branchId,category:"system",severity:"attention",
        title:"Assistant Check Needs Attention",body:"Assistant could not read updates on its last three scheduled checks. Review the Trigger Events and server logs.",
        action:{kind:"open_branch",targetId:trigger.branchId},
      });
    },
    onSourceFailure:({trigger,kind,error,episode,cause})=>{
      const prefix = `branch-source:${trigger?.id ?? 'poller'}:${kind}`;
      // A new poller failure after confirmed recovery gets a new episode;
      // repeated failures and persistent dismissals reuse the same notice.
      const key = episode ? `${prefix}:${episode}` : prefix;
      createOperationalNotification({dedupeKey:key,renewAfterRecovery:kind==='schedule_polling',...(trigger?.branchId?{branchId:trigger.branchId}:{}),
        informational:kind==='schedule'||kind==='schedule_polling',...(kind==='schedule'||kind==='schedule_polling'?{push:false}:{}),category:'system',severity:kind==='schedule'||kind==='schedule_polling'?'info':'attention',
        title:kind==='schedule'||kind==='schedule_polling'?'Schedule Check Delayed':'Branch Discovery Needs Attention',body:cause===undefined?error:freshFailureDiagnostic(cause,error),
        ...(trigger?.branchId?{action:{kind:'open_branch' as const,targetId:trigger.branchId}}:{})});
    },
    onSourceRecovered:(id,kind,episode)=>{
      const key=`branch-source:${id||'poller'}:${kind}${episode?':'+episode:''}`;
      if (kind === 'schedule' && !episode) {
        const page = workspace.listNotificationPage({limit:100,before:scheduleDiagnosticCursor,
          include:item=>/^branch-source:[^:]+:schedule:/u.test(item.dedupeKey??'')});
        scheduleDiagnosticCursor = page.nextCursor;
        for (const item of page.items) {
          const match = /^branch-source:([^:]+):schedule:(.+)$/u.exec(item.dedupeKey!);
          if (!match) continue;
          const trigger = branches.triggers.getTriggerDefinition(match[1]!);
          const branch = trigger?.branchId ? branches.getBranch(trigger.branchId) : undefined;
          if (!trigger?.enabled || !branch?.enabled || trigger.sourceKind !== 'schedule' || trigger.nextFireAt !== match[2]) {
            resolveOperationalNotification(item.dedupeKey!);
          }
        }
        return;
      }
      if (kind === 'schedule_polling') {
        const current = workspace.getNotificationByDedupeKey(key);
        if (current?.status === 'dismissed') {
          const cursor = workspace.cursor();
          workspace.setNotificationStatus(current.id, 'resolved', true);
          publishWorkspaceSince(cursor);
        } else resolveOperationalNotification(key);
      } else resolveOperationalNotification(key);
    },
  });
  registerCapabilityRoutes(app,{store,workspace,publishWorkspaceSince,branches,engines,dataDir:opts.dataDir,localMemoryEnabled:Boolean(opts.localMemory),managedBrowserOff:managedBrowserPolicy.mode === "off",providerEnabled,discoverCapabilities:discoverEngineCapabilities,computerUseAvailable: desktopAvailable, policyChange: apply => {
    const result = activeAccessRevocation.policyChange(apply);
    desktopSessions.invalidateIfRestricted();
    return result;
  }});
  const outputApps=new OutputAgentApps(store,branches,workspace,application.createChat,application.packageEngine,async preferred=>{
    for(const [id,registration] of engines){
      if((preferred&&id!==preferred)||!providerEnabled(id))continue;
      const status=await engineDto(registration);
      if(!status.intakeReady)continue;
      const configured=workspace.getPreferences().engineDefaults?.[id]?.model;
      const model=configured?status.models.find(option=>option.id===configured&&option.availability!=='unavailable')?.id
        :status.models.find(option=>option.id===status.defaultModel&&option.availability!=='unavailable')?.id
          ??status.models.find(option=>option.id&&option.availability!=='unavailable')?.id;
      if(model)return {engine:id,model};
    }
    return undefined;
  },publishWorkspaceSince);
  const assistantWorkspaceRead = (agentId: string) =>
    !assistantCheckPolicies.resolveForAgent(agentId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead);
  const assistantMayReadBranch = (owner: {agentId:string},branchId: string) => Boolean(branches.getBranch(branchId)) &&
    assistantWorkspaceRead(owner.agentId) &&
    !assistantCheckPolicies.resolveForBranch(branchId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead);
  store.setAssistantWorkerManagement(ownerId => outputApps.status().app?.agentId === ownerId &&
    !assistantCheckPolicies.resolveForAgent(ownerId).restrictedCapabilityIds.includes(CAPABILITY_IDS.managedAgentCreate));
  const isAssistant = (owner: import("@ponderosa/core").AssistantTaskOwner) => {
    const speaker = outputApps.status().app;
    return speaker?.agentId === owner.agentId && speaker.projectId === owner.projectId &&
      speaker.chatId === owner.conversationId;
  };
  if (!opts.assistantGmailArrival && process.env.PONDEROSA_ASSISTANT_HOST_CONFIG) {
    gmailArrival = createAssistantGmailArrival(store, owner => !closed && isAssistant(owner) && assistantWorkspaceRead(owner.agentId),
      message => app.log.warn(message));
  }
  assistantTasks = new AssistantTaskStore(store,coordinationV3,workspace,{
    gmailArrival: opts.assistantGmailArrival ?? gmailArrival,
    isAssistant,
    canFollowTask: owner => assistantWorkspaceRead(owner.agentId),
    canManageDelegation: (owner,target) => {
      const capability = CAPABILITY_IDS.workspaceStartWork;
      return !assistantCheckPolicies.resolveForAgent(owner.agentId).restrictedCapabilityIds.includes(capability) &&
        !assistantCheckPolicies.resolveForChat(target.conversationId).restrictedCapabilityIds.includes(capability) &&
        !assistantCheckPolicies.resolveForAgent(target.agentId).restrictedCapabilityIds.includes(capability);
    },
    canReadDelegation: (_owner,target) => {
      const agent = store.getAgent(target.agentId);
      const chat = store.getConversation(target.conversationId);
      return agent?.projectId === target.projectId && agent.conversationId === target.conversationId &&
        chat?.projectId === target.projectId && !chat.executionId && Boolean(activeChatResourceOwner(store,"agent",target.agentId)) &&
        assistantWorkspaceRead(agent.id);
    },
    canReadBranch: assistantMayReadBranch,
    canReadExecution: (owner,target) => assistantMayReadBranch(owner,target.branchId),
    nextExternalCron: (recurrence,after) => normalizeTriggerSourceConfig("schedule",{scheduleKind:"cron",...recurrence},new Date(after)).nextFireAt,
    canCheckExternal: (owner,target) => assistantWorkspaceRead(owner.agentId) && assistantExternalTargetGranted(owner.agentId,target.id),
  });
  assistantMessageIntake = createAssistantMessageIntake({
    store, coordination:coordinationV3, workerId:coordinationV3WorkerId, tasks:() => assistantTasks,
    owner:() => {
      const speaker = outputApps.status().app;
      return speaker && {agentId:speaker.agentId, projectId:speaker.projectId, conversationId:speaker.chatId};
    },
    permitted: owner => !closed && !deletingAgentIds.has(owner.agentId) &&
      !deletingProjectIds.has(owner.projectId) && !deletingConversationIds.has(owner.conversationId) &&
      !assistantCheckPolicies.resolveForAgent(owner.agentId).restrictedCapabilityIds.some(
        id => id === CAPABILITY_IDS.workspaceRead || id === CAPABILITY_IDS.managedAgentCreate || id === CAPABILITY_IDS.workspaceStartWork),
    hasBlockingDecision: (owner, runId) => workspace.listDecisions({...owner,status:"pending"})
      .some(decision => decision.blocking && (!runId || decision.coordinationRunId === runId)),
    permitsIdleIntake: owner => coordinationV3Scheduler.isLeasingRuns() &&
      !contextRecoveryRunning(owner.agentId) && !chatArchiveBlocksChat(store.sqlite, owner.conversationId) &&
      !unfinishedAssistantMemoryRetirement(store, owner.agentId, owner.projectId),
    interpret: async (engineId, input) => {
      if (!assignmentProviderAvailable(engineId) || (await resourceAdmission.observe()).state === "held" ||
          closed || !coordinationV3Scheduler.isLeasingRuns()) return;
      const refused = new Error("Assistant intake provider is unavailable");
      const assertCurrent = () => {
        input.assertCurrent();
        if (engineAvailability.denial(engineId)) throw refused;
      };
      try {
        // The adapter may await setup before ProviderStartAuthority invokes this guard at spawn.
        assertCurrent();
        return await engines.get(engineId)?.adapter.interpretAssistantIntake?.({...input, assertCurrent, onRuntimeSpawned:() => {}});
      } catch (error) {
        if (error !== refused) throw error;
      }
    },
    changed: agentId => {
      publishMessageDeliveryChanged(agentId);
      publishCoordinationV3Changed(agentId);
      reconcileAssistantTasks();
      coordinationV3Scheduler.notify();
    },
  });
  coordinationV3.setAssistantForegroundPreference(assistantMessageIntake.preferQuestion);
  coordinationV3.setAssistantForegroundCapacity(() => ({
    owner: () => {
      const speaker = outputApps.status().app;
      return speaker && {agentId:speaker.agentId, scopeKey:`conversation:${speaker.chatId}`};
    },
    limit:coordinationV3Scheduler.effectiveRunCapacity(),
    interpretationSlots:coordinationV3Scheduler.interpretationSlots(),
  }));
  let dispatchAssistantAssignment: (() => boolean) | undefined;
  let nextNativeAssistantReconciliation = 0;
  reconcileNativeAssistantDeadlines = (force = false) => {
    const now = Date.now();
    if (closed || (!force && now < nextNativeAssistantReconciliation)) return 0;
    nextNativeAssistantReconciliation = now + 1000;
    try { return assistantTasks?.reconcileNativeCheckpoints(new Date(now).toISOString()) ?? 0; }
    catch (error) {
      app.log.warn(freshFailureDiagnostic(error,"Native Assistant checkpoint reconciliation failed"));
      return 0;
    }
  };
  dispatchSettledAssistantEvidence = agentId => {
    if (closed) return;
    try {
      const speaker = outputApps.status().app;
      if (!speaker) return;
      const due = reconcileNativeAssistantDeadlines();
      if (agentId && agentId !== speaker.agentId) {
        if (due) coordinationV3Scheduler.notify();
        return;
      }
      if (assistantTasks?.dispatchPendingEvidence({
        agentId: speaker.agentId, projectId: speaker.projectId, conversationId: speaker.chatId,
      }) || due) coordinationV3Scheduler.notify();
    } catch (error) {
      app.log.warn(freshFailureDiagnostic(error,"Deferred Assistant evidence could not be dispatched"));
    }
  };
  const moderatorFollowups = new ModeratorFollowups(store,coordinationV3);
  const wakeModeratorAtProviderRetry = (engineId: string, nextAttemptAt: string): void => {
    const at = Date.parse(nextAttemptAt);
    const previous = moderatorReadinessTimers.get(engineId);
    if (!Number.isFinite(at) || previous?.at === at) return;
    if (previous) clearTimeout(previous.timer);
    // Use the provider admission deadline for a one-shot readiness wake.
    const timer = setTimeout(()=>{
      moderatorReadinessTimers.delete(engineId);
      dispatchSettledModeratorFollowups({engineId},true);
    }, Math.max(1, at - Date.now()));
    timer.unref();
    moderatorReadinessTimers.set(engineId, {at,timer});
  };
  moderatorProviderBlocked = (moderatorId,respondentId,refreshing) => {
    let held = false;
    for (const agentId of [moderatorId,respondentId]) {
      const engineId = store.getAgent(agentId)?.activeEngine;
      const registration = engineId && engines.get(engineId);
      if (!engineId || !registration) {
        held = true;
        continue;
      }
      const blocker = runtimeAdmissionBlocker(engineId,registration);
      if (blocker?.reason === "provider_refusal" && blocker.nextAttemptAt) {
        wakeModeratorAtProviderRetry(engineId,blocker.nextAttemptAt);
      }
      if (refreshing && blocker?.kind === "authentication_unknown" && !refreshing.has(engineId)) {
        refreshing.add(engineId);
        // Startup and the refusal deadline may have no runnable delivery to refresh auth.
        void runtimeStatus(engineId,registration).then(status=>{
          if (status.intakeReady || status.admissionBlocker?.reason === "provider_refusal") {
            dispatchSettledModeratorFollowups({engineId});
          }
        }).catch(error=>app.log.warn(freshFailureDiagnostic(error,"Moderator provider readiness check failed")));
      }
      if (blocker?.kind === "host_resource_pressure") moderatorHostHolds.add(engineId);
      held ||= Boolean(blocker);
    }
    return held;
  };
  dispatchSettledModeratorFollowups = (scope = {}, refreshReadiness = false) => {
    if (closed) return;
    try {
      const refreshing = refreshReadiness ? new Set<string>() : undefined;
      const published = moderatorFollowups.reconcile(scope,plan=>
        moderatorFollowups.decisionPending(plan,workspace) ||
        moderatorProviderBlocked(plan.moderator_id,plan.respondent_id,refreshing),(plan,unanswered)=>{
        createOperationalNotification({dedupeKey:`moderator-unresolved:${plan.id}`,informational:true,
          projectId:plan.project_id,conversationId:plan.conversation_id,agentId:plan.moderator_id,
          communicationEventId:plan.assignment_id,category:"coordination",severity:"info",
          title:"Moderator follow-up remains unresolved",
          body:`No resolution was recorded after one reminder for ${unanswered.join(", ")}. The assignment remains open.`,
          action:{kind:"open_conversation",targetId:plan.conversation_id}});
      });
      for (const scope of published) void reconcileRuntimeCommunicationProjections(scope).catch(error=>
        app.log.warn(freshFailureDiagnostic(error,"Moderator follow-up projection failed")));
      if (published.length) coordinationV3Scheduler.notify();
    } catch (error) {
      app.log.warn(freshFailureDiagnostic(error,"Moderator follow-up reconciliation failed"));
    }
  };
  app.addHook("onReady",async ()=>{ dispatchSettledModeratorFollowups({},true); });
  let nextAssistantReconciliation = 0;
  reconcileAssistantTasks = (event,includeDue=false) => {
    const now = Date.now();
    if (event && event.type !== "branch_checkpoint" && event.type !== "coordination_changed" &&
        !(event.type === "notification_changed" && event.decisionId)) return;
    if (!event && !includeDue) {
      try { dispatchAssistantAssignment?.(); }
      catch (error) { app.log.warn(freshFailureDiagnostic(error,"Assistant assignments could not be dispatched")); }
      if (now < nextAssistantReconciliation) return;
      nextAssistantReconciliation = now + 5000;
    }
    const target = event?.type === "branch_checkpoint" ? {kind:"execution" as const,id:event.executionId}
      : event?.type === "notification_changed" && event.decisionId ? {kind:"decision" as const,id:event.decisionId} : undefined;
    try {
      if (!event && includeDue) dispatchAssistantAssignment?.();
      const due = !event && reconcileNativeAssistantDeadlines(includeDue);
      if (assistantTasks?.reconcile({target,includeDue,includeArrivals: !event && !includeDue}) || due) coordinationV3Scheduler.notify();
      if (!event && !includeDue && gmailArrival) {
        const speaker = outputApps.status().app;
        gmailArrival.tick(speaker && {agentId:speaker.agentId,projectId:speaker.projectId,conversationId:speaker.chatId});
      }
    } catch (error) {
      app.log.warn(freshFailureDiagnostic(error,"Assistant task watches could not be reconciled"));
    }
  };
  application.packageEngine.setOutputApps(outputApps);
  branchInstallations.setOutputApps(outputApps);
  const assistantChatDeletion = createAssistantChatDeletion({
    store, workspace, outputApps, batches: application.chatDeletionBatches, publishWorkspaceSince,
    report: err => app.log.warn({ err }, "Approved Assistant Chat deletion is queued for retry"),
  });
  reconcileAssistantChatDeletions = assistantChatDeletion.reconcile;
  observeAssistantChatDeletion = id => {
    if (assistantChatDeletion.observe(id)) wakeConversationDeletionCleanup();
  };
  registerAgentWorkspaceActions(app,{store,tasks:assistantTasks,coordinationV3,workspace,outputApps,assistantChatDeletion,commitAgentDeletion,publishWorkspaceSince,createChat:application.createChat,capabilities:agentMessageCapabilities,activeRuns,ownsRun:capabilityOwnsAuthoritativeRun,recordCommunication,reconcile:reconcileRuntimeCommunicationProjections,notify:()=>coordinationV3Scheduler.notify(),providerEnabled:id=>engines.has(id)&&providerEnabled(id),agentHealth});
  dispatchAssistantAssignment = registerAssistantTaskRoutes(app,{store,assets,tasks:assistantTasks,coordination:coordinationV3,outputApps,
    availableCapacity:()=>coordinationV3Scheduler.isLeasingRuns() && coordinationV3.activeRunCount()<coordinationV3Scheduler.getMaxConcurrentRuns(),
    hasPendingWorkerDecision:agentId=>workspace.listDecisions({agentId,status:"pending"}).length>0,
    readyAssignmentEngines:()=>[...engines.keys()].filter(assignmentProviderAvailable),
    assignmentWait:assistantAssignmentWait,
    hasBlockingDecision:(owner,runId)=>workspace.listDecisions({...owner,status:"pending"})
      .some(decision=>decision.blocking&&(!runId||decision.coordinationRunId===runId)),
    reconcile:reconcileRuntimeCommunicationProjections,
    capabilities:agentMessageCapabilities,activeRuns,ownsRun:capabilityOwnsAuthoritativeRun,
    notify:()=>coordinationV3Scheduler.notify()});
  registerAgentBranchesActions(app,{store,branches,workspace,installations:branchInstallations,publishWorkspaceSince,tasks:assistantTasks,coordinationV3,outputApps,sources:branchSources,createChat:application.createChat,
    residentCreated:projectId=>appendWorkspace({type:'project_changed',projectId,action:'updated'}),
    capabilities:agentMessageCapabilities,activeRuns,ownsRun:capabilityOwnsAuthoritativeRun,
    engineAvailable:id=>engines.has(id)&&providerEnabled(id),notify:()=>coordinationV3Scheduler.notify()});
  registerBranchRoutes(app,{dataDir:opts.dataDir,coordination:coordinationV3,outputApps,assistantTasks,branches,store,workspace,resources:branchResources,installations:branchInstallations,sources:branchSources,createChat:application.createChat,refreshAppApproval:application.refreshAppApproval,
    preferences:()=>workspace.getPreferences(),engineAvailable:id=>engines.has(id)&&providerEnabled(id),
    deploymentAdmission:()=>({ paused:!coordinationV3Scheduler.isLeasingRuns() }),
    providerStatus:async id=>{const registration=engines.get(id);return registration?{...await runtimeStatus(id,registration),enabled:providerEnabled(id)}:{authentication:'error',intakeReady:false,availabilityDetail:'Provider is not configured'};},
notify:()=>coordinationV3Scheduler.notify(),
  });
  app.addHook('onReady',async()=>{
    reconcileAssistantTasks();
    await branchSources!.start();
    wakeAssistantSetup=()=>{
      const status=outputApps.status();
      if(!status.waitingForProvider||closed)return;
      void outputApps.initialize(status.initialized).then(result=>result.enabled&&!closed?branchSources!.refresh():undefined)
        .catch(error=>app.log.error({err:error},'Assistant setup failed; see Assistant settings'));
    };
    wakeAssistantSetup();
  });

  return app;
  } catch (error) {
    const errors: unknown[] = [error];
    for (const dispose of startupDisposers.reverse()) {
      try { dispose(); } catch (disposeError) { errors.push(disposeError); }
    }
    if (errors.length > 1) throw new AggregateError(errors, "server construction failed; admission disposal was incomplete");
    throw error;
  }
}
