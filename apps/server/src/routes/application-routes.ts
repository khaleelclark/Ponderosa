import { registerResourceNavigation } from "./resource-navigation.js";
import { registerChatArchiveRoutes } from "./chat-archives.js";
import {activeAgentProductSql} from '@ponderosa/agents';
import {decisionInProduct,requestProduct} from '../product-scope.js';
import {appApprovalOwner,appApprovalOption,isAppApproval,isAppApprovalRevision,readAppApproval} from '../app-approval.js';
import { decisionAnswersError, chatBrowserOwnerId } from "@ponderosa/core";
import { createReadStream, promises as fs } from "@ponderosa/native-host/fs";
import os from "node:os";
import path from "node:path";
import { constants as zlibConstants, createBrotliCompress, createGzip } from "node:zlib";
import type {
  DecisionDto,
  AssetDto,
  ResolveDecisionRequest,
  GlobalChatSearchResponseDto,
  UpdateWorkspacePreferencesRequest,
} from "@ponderosa/core";
import type { FastifyInstance } from "fastify";
import {
  BrowserSessionError,
  type BrowserScope,
} from "../browser-session-manager.js";
import { managedBrowserDisabled } from "../browser-security.js";
import { BrowserProfileError } from "../browser-profile-authority.js";
import { decisionPayloadError } from "../decision-payload.js";
import { withDecisionAttachments } from "../decision-attachments.js";
import { AssetError } from "../assets.js";
import { RUNTIME_UUID } from "../asset-contracts.js";
import { publicationOwnerIsCurrent } from "../file-publication.js";
import {
  type ActiveRun,
  type AgentMessageCapability,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_SSE_SUBSCRIBERS_PER_STREAM,
  type PonderosaServer,
} from "../app-contracts.js";
import {
  cacheControlForStatic,
  contentTypeForStatic,
} from "../static-content.js";
import {
  pathExists,
  safeRelativePath,
} from "../project-files.js";
import { runtimeSelectionError } from "../runtime-selection.js";
import { displayProjectPath } from "../project-path-display.js";
import type { ServerContext } from "../server-context.js";
import type { RuntimeElicitationBroker } from "../runtime-elicitation-broker.js";
import { registerAgentAuditRoutes } from "./agent-audit.js";
import { registerAgentCreationRoutes } from "./agent-creation.js";
import { registerAgentMaintenanceRoutes } from "./agent-maintenance.js";
import { registerAgentOrganizationRoutes } from "./agent-organization.js";
import { registerAgentMessageRunRoute } from "./agent-message-run.js";
import { registerAgentPackageRoutes } from "./agent-packages.js";
import { registerAgentPresetRoutes } from "./agent-presets.js";
import { applyCollectionPageHeaders, collectionGenerationKey, sendCollectionPageError, sqliteCollectionPage, type CollectionQuery } from "../collection-page.js";
import { registerAgentUsageRoute, registerUsageRoutes } from "./usage.js";
import { registerAgentWorkRoutes } from "./agent-work.js";
import { registerArtifactRoutes } from "./artifacts.js";
import { attachmentDeletionKey, registerAttachmentRoutes } from "./attachments.js";
import { registerBrowserRoutes } from "./browsers.js";
import { registerCollaborationRoutes } from "./collaboration.js";
import { registerCommunicationDocumentRoutes } from "./communication-documents.js";
import { registerConversationDeliveryRoutes } from "./conversation-deliveries.js";
import { registerConversationRoutes } from "./conversations.js";
import { registerDraftRoutes } from "./drafts.js";
import { registerEngineRoutes } from "./engines.js";
import { registerAgentWorkspaceRoutes, registerFilesRoute } from "./workspace-files.js";
import { registerLimitsRoutes } from "./limits.js";
import {
  registerNotificationListRoute,
  registerNotificationMutationRoutes,
  registerPushRoutes,
} from "./notifications.js";
import { registerProjectDeletionRoutes } from "../project-deletion-coordinator.js";
import { ProjectFileAuthority, registerProjectFileRoutes } from "./project-files.js";
import { registerProjectRoutes } from "./projects.js";
import { registerProviderCommandRoutes } from "./provider-commands.js";
import { registerQueuedMessageRoutes } from "./queued-messages.js";
import { registerReviewedSteeringDrain } from "./reviewed-steering-drain.js";
import { registerSearchRoutes } from "./search.js";
import { registerStreamRoutes } from "./streams.js";
import { registerWorkspaceDirectoryRoutes } from "./workspace-directory.js";
import { registerWorkspacePreferenceRoutes } from "./workspace-preferences.js";
import { pendingAgentQuarantine } from "./pending-agent-quarantine.js";

type ApplicationRoutesContext =
  Parameters<typeof registerProjectRoutes>[1] &
  Omit<Parameters<typeof registerProjectDeletionRoutes>[1], "logError"> &
  Omit<Parameters<typeof registerConversationRoutes>[1],
    "hasActiveRun" | "projectDeletionInProgress"> &
  Omit<Parameters<typeof registerConversationDeliveryRoutes>[1],
    "projectDeletionInProgress" | "agentDeletionInProgress" | "attachmentDeletionInProgress" |
    "assetReconciliationInProgress" | "assetMetadata"> &
  Omit<Parameters<typeof registerQueuedMessageRoutes>[1], "prepareDeliveryContextRetry" |
    "projectDeletionInProgress" | "conversationDeletionInProgress" |
    "agentDeletionInProgress" | "removeRuntimeArtifactReservation"> &
  Omit<Parameters<typeof registerCollaborationRoutes>[1],
    "projectDeletionInProgress" | "agentDeletionInProgress" | "attachmentDeletionInProgress" |
    "assetReconciliationInProgress" | "assetMetadata"> &
  Omit<Parameters<typeof registerAttachmentRoutes>[1], "agentDeletionInProgress" | "conversationDeletionInProgress"> &
  Omit<Parameters<typeof registerAgentCreationRoutes>[1], "dataDir"> &
  Omit<Parameters<typeof registerAgentPackageRoutes>[1], "dataDir" | "coordination"> &
  Omit<Parameters<typeof registerAgentMaintenanceRoutes>[1], "workingCopies"> &
  Omit<Parameters<typeof registerAgentMessageRunRoute>[1],
    "attachmentDeletionInProgress" | "conversationDeletionInProgress" |
    "deploymentDraining" | "assetMetadata" |
    "assetReconciliationInProgress" | "workingCopies"> &
  Omit<Parameters<typeof registerWorkspacePreferenceRoutes>[1], "updateWorkspacePreferences" | "managedBrowserEnabled"> &
  Parameters<typeof registerNotificationListRoute>[1] &
  Omit<Parameters<typeof registerPushRoutes>[1], "configuration"> &
  Omit<Parameters<typeof registerStreamRoutes>[1],
    "serverClosed" | "maxSubscribersPerStream" | "agentSubscriberCount" | "managedBrowserEnabled"> &
  Omit<Parameters<typeof registerBrowserRoutes>[1],
    "projectExists" | "agentExists" | "projectDeletionInProgress" | "agentDeletionInProgress" | "operatorBrowserScope" | "browserOwnerForAgent" |
    "getProjectBrowserGrant" | "setProjectBrowserGrant" |
    "deleteProjectBrowserGrant" | "activeProjectBrowserController"> &
  Omit<Parameters<typeof registerProviderCommandRoutes>[1], "workingCopies"> &
  Omit<Parameters<typeof registerArtifactRoutes>[1],
    "dataDir" | "projectFileAuthority"> &
  Omit<Parameters<typeof registerEngineRoutes>[1],
    "authStatuses" | "availability" | "projectDeletionInProgress" |
    "discoverModelCatalog" | "validateModel" | "discoverCapabilities" |
    "readCapabilities" | "updateWorkspacePreferences" | "managedBrowserEnabled"> & {
    serverContext: ServerContext;
    registerLinkPreviewRoutes(app: FastifyInstance): void;
    agentWorkProjection: Parameters<typeof registerAgentWorkRoutes>[1]["projection"];
    agentMessages: Parameters<typeof registerAgentPackageRoutes>[1]["agentMessages"];
    authoritativeCommunicationDocument: Parameters<typeof registerCommunicationDocumentRoutes>[1];
    projectCommunicationToAgentAudit: Parameters<typeof registerCollaborationRoutes>[1]["projectCommunicationToAgentAudit"];
    reconcileChatDeletionReviewActions(projectId: string, conversationId: string): void;
    ensureDecisionResponseActivation(decision: DecisionDto): string | undefined;
    applyResolvedSavedBrowserApproval(decision: DecisionDto): boolean;
    vapid: {
      publicKey?: string;
      privateKey?: string;
      subject: string;
    };
    webPushConfiguration: "active" | "missing" | "invalid";
    webPushConfigurationDetail: string;
    webPushConfigured: boolean;
    engineAuthStatuses: Parameters<typeof registerEngineRoutes>[1]["authStatuses"];
    browserScopeForRun(agentId: string, run: ActiveRun): BrowserScope | undefined;
    capabilityOwnsAuthoritativeRun(
      capability: AgentMessageCapability,
      run: ActiveRun | undefined,
    ): boolean;
    readEngineCapabilities: Parameters<
      typeof registerEngineRoutes
    >[1]["readCapabilities"];
    validateEngineModel: Parameters<typeof registerEngineRoutes>[1]["validateModel"];
    drainDeploymentIdleAuthorities(): void;
    isClosed(): boolean;
    isDeploymentDraining(): boolean;
    notifyScheduler(): void;
    runtimeElicitations: RuntimeElicitationBroker;
    setMaxConcurrentRuns(maxConcurrentRuns: number): boolean;
    providerAvailabilityChanged(id: string, enabled: boolean): void;
    pocketVoice: Parameters<typeof registerWorkspacePreferenceRoutes>[1]["pocketVoice"];
  };

export function registerApplicationRoutes(
  app: PonderosaServer,
  context: ApplicationRoutesContext,
): {createChat: ReturnType<typeof registerProjectRoutes>["createChat"];packageEngine: ReturnType<typeof registerAgentPackageRoutes>["packageEngine"];drainBackgroundImports():Promise<void>;deleteConversation:ReturnType<typeof registerConversationRoutes>["deleteConversation"];chatDeletionBatches: ReturnType<typeof registerConversationRoutes>["chatDeletionBatches"];refreshAppApproval(decision: DecisionDto): Promise<DecisionDto>} {
  const {
    opts,
    store,
    assets,
    coordinationV3,
    communicationArtifactAccess,
    prepareUserCommunicationText,
    projectCommunicationArtifact,
    runtimeArtifactMetadata,
    coordinationV3WorkerId,
    providerProcessAuthority,
    workspace,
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
    resourceAdmissionHeld,
    moderatorDispatchBlocked,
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
    browserSessions,
    closeRunBrowser,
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
    agentAttachmentDeletionInProgress,
    projectDeletionInFlightIds,
    communicationReconciliation,
    dirtyCommunicationProjects,
    generateConversationTitle,
    recordCommunication,
    refreshCommunicationReconciliation,
    leaseExpiry,
    cancelRuntimeIdleClose,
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
    runtimeElicitations,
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
    providerAvailabilityChanged,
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
    isClosed,
    isDeploymentDraining,
    notifyScheduler,
    setMaxConcurrentRuns,
    drainDeploymentIdleAuthorities,
    workingCopies,
    serverMetrics,
  } = context;

app.addHook("preHandler", pendingAgentQuarantine(store));
registerLinkPreviewRoutes(app);

const managedProjectFolders = registerProjectRoutes(app, {
  store,
  workspace,
  engines,
  managedWorkspacesRoot,
  projectFolderPathBoundary,
  activeRuns,
  scheduledSessionRollovers,
  organizationEnvelopeStates,
  cachedModelOptions,
  prepareEngineModels,
  appendWorkspace,
  refreshCommunicationReconciliation,
  clearAgentResumeSession,
  persistentRuntimeForTermination,
  teardownPersistentRuntime,
});

registerProjectDeletionRoutes(app, {
  store,
  reconcileManagedProjectFolders: managedProjectFolders.reconcileManagedProjectFolders,
  coordinationV3,
  engines,
  activeRuns,
  runtimeAuthorities,
  engineCapabilityDiscoveryAuthorities,
  engineModelCatalogDiscoveryAuthorities,
  deletingProjectIds,
  deletingAgentIds,
  reconcilingAssetAgentIds,
  agentAttachmentDeletionInProgress,
  agentCreationConversationLeases,
  conversationDeliveryLeases,
  agentDeliveryLeases,
  projectDeletionInFlightIds,
  projectBrowserGrants,
  browserSessions,
  projectBrowserSessions,
  browserProfiles,
  agentMessageCapabilities,
  subscribers,
  scheduledSessionRollovers,
  contextCursors,
  communicationReconciliation,
  dirtyCommunicationProjects,
  clearRunLeaseTimer,
  clearRunLivenessTimer,
  closeLinkPreviewsForAgent,
  drainProviderRuntimeAuthority,
  drainEngineCapabilityDiscoveries,
  drainEngineModelCatalogDiscoveries,
  awaitProjectDeletionBarrier,
  cancelAgentDecisions,
  invalidateEngineCapabilities,
  reconcileCommittedProjectDeletion,
  createOperationalNotification,
  resolveOperationalNotification,
  agentHealth,
  logError: (meta, message) => app.log.error(meta, message),
  providerProcessAuthority,
  workingCopies,
  drafts,
  workspace,
  processConversationDeletionCleanup,
  processAgentDeletionCleanup,
  assets,
});

registerAgentWorkRoutes(app, { store, projection: agentWorkProjection });

registerUsageRoutes(app, serverContext);

const conversations=registerConversationRoutes(app, {
  store,
  workspace,
  engines,
  cachedModelOptions,
  appendWorkspace,
  generateConversationTitle,
  conversationDetail,
  agentHealth,
  teamDirectory,
  hasActiveRun: agentId => activeRuns.has(agentId),
  projectDeletionInProgress: projectId => deletingProjectIds.has(projectId),
  deletingConversationIds,
  agentCreationConversationLeases,
  conversationDeliveryLeases,
  processConversationDeletionCleanup,
  wakeConversationDeletionCleanup,
});

registerConversationDeliveryRoutes(app, {
  withMessagePresentation,
  store,
  coordinationV3,
  assets,
  projectDeletionInProgress: (projectId) => deletingProjectIds.has(projectId),
  agentDeletionInProgress: (agentId) => deletingAgentIds.has(agentId),
  attachmentDeletionInProgress: (agentId, attachmentId) =>
    deletingAttachmentKeys.has(attachmentDeletionKey(agentId, attachmentId)),
  assetReconciliationInProgress: agentId => reconcilingAssetAgentIds.has(agentId),
  conversationDeliveryLeases,
  agentDeliveryLeases,
  assetMetadata,
  prepareUserCommunicationText,
  runtimeArtifactMetadata,
  recordCommunication,
  reconcileRuntimeCommunicationProjections,
  projectCommunicationArtifact,
  communicationArtifactAccess,
  projectBroadcastToAgentAudits,
  projectCommunicationToAgentAudit,
  appendWorkspace,
  publishCoordinationV3Changed,
  notifyScheduler: notifyScheduler,
});

registerQueuedMessageRoutes(app, {
  prepareDeliveryContextRetry: (boundary, activationId) => providerCommands.prepareDeliveryContextRetry(boundary, activationId),
  authoritativeCommunicationDocument,
  deliveryReceiptsForCommunications,
  store,
  coordinationV3,
  workspace,
  projectDeletionInProgress: projectId => deletingProjectIds.has(projectId),
  conversationDeletionInProgress: conversationId => deletingConversationIds.has(conversationId),
  agentDeletionInProgress: agentId => deletingAgentIds.has(agentId),
  conversationDeliveryLeases,
  agentDeliveryLeases,
  prepareUserCommunicationText,
  runtimeArtifactMetadata,
  removeRuntimeArtifactReservation: (projectId, artifactId) =>
    assets.removeRuntimeArtifactReservation(projectId, artifactId),
  appendWorkspace,
  publishWorkspaceSince,
  publishCoordinationV3Changed,
  publishMessageDeliveryChanged,
  notifyScheduler: notifyScheduler,
});
registerReviewedSteeringDrain(app, {
  store, coordinationV3, providerProcessAuthority, activeRuns,
  persistentRuntimeForTermination, teardownPersistentRuntime,
  projectDeletionInProgress: projectId => deletingProjectIds.has(projectId),
  agentDeletionInProgress: agentId => deletingAgentIds.has(agentId),
});
registerCollaborationRoutes(app, {
  store,
  coordinationV3,
  assets,
  projectDeletionInProgress: projectId => deletingProjectIds.has(projectId),
  agentDeletionInProgress: agentId => deletingAgentIds.has(agentId),
  attachmentDeletionInProgress: (agentId, attachmentId) =>
    deletingAttachmentKeys.has(attachmentDeletionKey(agentId, attachmentId)),
  assetReconciliationInProgress: agentId => reconcilingAssetAgentIds.has(agentId),
  conversationDeliveryLeases,
  agentDeliveryLeases,
  collaborationViewDetail,
  assetMetadata,
  prepareUserCommunicationText,
  runtimeArtifactMetadata,
  recordCommunication,
  reconcileRuntimeCommunicationProjections,
  projectCommunicationArtifact,
  communicationArtifactAccess,
  projectCommunicationToAgentAudit,
  appendWorkspace,
  publishCoordinationV3Changed,
  notifyScheduler: notifyScheduler,
});

app.get<{ Params: { id: string }; Querystring: CollectionQuery }>("/api/projects/:id/agents", async (request, reply) => {
  if (!store.getProject(request.params.id)) return reply.code(404).send({ error: "project not found" });
  try {
    const normalizedSearch = request.query.search?.trim().toLocaleLowerCase() ?? "";
    const page = sqliteCollectionPage(store.sqlite, request.query, {
      baseSql: `
        SELECT id, title, updated_at
        FROM agents
        WHERE project_id = ? AND deleted_at IS NULL AND ${activeAgentProductSql('agents',requestProduct(request))}
          AND NOT EXISTS (
            SELECT 1
            FROM agent_creation_operation_members members
            JOIN agent_creation_operations operations ON operations.id = members.operation_id
            WHERE members.agent_id = agents.id
              AND operations.status IN ('preparing', 'canonical_committed', 'rolling_back')
          )
          ${normalizedSearch ? "AND lower(title || ' ' || active_engine || ' ' || COALESCE(model, '')) LIKE ? ESCAPE char(92)" : ""}
      `,
      params: normalizedSearch
        ? [request.params.id, `%${normalizedSearch.replace(/[\\%_]/g, match => `\\${match}`)}%`]
        : [request.params.id],
      order: "updated",
      scope: `project-agents:${request.params.id}:${requestProduct(request)}`,
      generationKeys: [collectionGenerationKey("agents", `project:${request.params.id}`)],
      hydrate: id => store.getAgent(id),
    });
    applyCollectionPageHeaders(reply, page);
    return page.items;
  } catch (error) {
    return sendCollectionPageError(reply, error);
  }
});

registerAgentOrganizationRoutes(app, { store, agentHealth });

registerAgentPresetRoutes(app, {
  store,
  validateRuntimeSelection: (input, projectId) => {
    if (!input.engine) return undefined;
    const configured = engines.get(input.engine);
    if (!configured) return "unknown engine";
    return runtimeSelectionError(
      configured.adapter,
      input.model ?? undefined,
      input.effort ?? undefined,
      cachedModelOptions(configured.adapter, projectId),
    );
  },
});

registerAgentCreationRoutes(app, {
  appendWorkspace,
  dataDir: opts.dataDir,
  store,
  coordinationV3,
  workspace,
  assets,
  drafts,
  engines,
  deletingAgentIds,
  deletingProjectIds,
  deletingConversationIds,
  agentCreationConversationLeases,
  agentDeliveryLeases,
  cachedModelOptions,
  recordCommunication,
  prepareUserCommunicationText,
  runtimeArtifactMetadata,
  projectCommunicationArtifact,
  communicationArtifactAccess,
  reconcileRuntimeCommunicationProjections,
  publish,
  publishMessageDeliveryChanged,
  notifyScheduler: notifyScheduler,
});

registerWorkspaceDirectoryRoutes(app, {
  store,
  workspace,
  agentHealth,
  projectDisplayPath: (hostPath) => displayProjectPath({
    hostPath,
    homePath: os.homedir(),
    managedWorkspacesRoot: path.resolve(opts.dataDir, "workspaces"),
  }),
});

registerAgentAuditRoutes(app, serverContext);

app.get<{ Params: { id: string; seq: string } }>(
  "/api/agents/:id/run-output/:seq/text",
  async (request, reply) => {
    if (!store.getAgentDetail(request.params.id, 1, false)) {
      return reply.code(404).send({ error: "agent not found" });
    }
    const seq = Number(request.params.seq);
    if (!Number.isSafeInteger(seq) || seq < 1) {
      return reply.code(400).send({ error: "invalid run output sequence" });
    }
    try {
      return store.getRunOutputText(request.params.id, seq)
        ?? reply.code(404).send({ error: "run output segment not found" });
    } catch (error) {
      if (error instanceof RangeError) {
        return reply.code(413).send({ error: error.message });
      }
      throw error;
    }
  },
);

const agentPackages=registerAgentPackageRoutes(app, {
  isClosed,
  custodyOwner:context.custodyOwner,
  destinationRuntimeIdle:context.destinationRuntimeIdle,
  assertLifecycleEffectsSettled:context.assertLifecycleEffectsSettled,
  portableBrowserSettings:(agent)=>{
    const ownerId=chatBrowserOwnerId(agent.conversationId);
    const preference=browserProfiles.preference(ownerId,agent.id);
    return {savedBrowserAllowed:browserProfiles.hasSavedBrowserAccess(projectBrowserScope(ownerId).projectId,agent.id),browserMode:preference.mode,...(preference.profileName?{sourceProfileName:preference.profileName}:{})};
  },
  workingCopies,
  dataDir: opts.dataDir,
  store,
  workspace,
  coordination: coordinationV3,
  assets,
  engines,
  deletingProjectIds,
  deletingConversationIds,
  deletingAgentIds,
  agentCreationConversationLeases,
  cachedModelOptions,
  appendWorkspace,
  agentMessages,
  createOperationalNotification,
});

registerAgentUsageRoute(app, serverContext);

registerAgentMaintenanceRoutes(app, {
  opts, store, workspace, engineAuthStatuses, coordinationV3, engines, deletingAgentIds,
  cachedModelOptions, commitAgentDeletion,
  activeRuns, workingCopies, clearAgentResumeSession,
  drainRuntime: async (agentId, projectId) => {
    const runtime = persistentRuntimeForTermination(agentId);
    if (runtime) await teardownPersistentRuntime(agentId, runtime, "working-folder recovery", projectId);
    await providerProcessAuthority.terminateAgents(new Set([agentId]), "working-folder recovery");
    if (providerProcessAuthority.count({agentId})) throw Error("The previous provider process is still active");
  },
  persistentRuntimeForTermination, teardownPersistentRuntime,
  notifyScheduler: notifyScheduler,
  appendWorkspace,
});

const globalChatSearch = (query: {
  q?: string;
  limit?: string | number;
  kind?: string;
  distinct?: string;
  productScope?:'dev'|'branches';
}): GlobalChatSearchResponseDto => {
  const q = String(query.q ?? "").trim();
  if (q.length > 200) throw new Error("search query must be 200 characters or fewer");
  const chatKind = query.kind || undefined;
  if (chatKind !== undefined && chatKind !== "conversation" && chatKind !== "agent") {
    throw new Error("search kind must be conversation or agent");
  }
  const requestedLimit = Number(query.limit ?? 30);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(50, Math.floor(requestedLimit))) : 30;
  return store.searchGlobalChats({
    query: q,
    productScope:query.productScope,
    limit,
    chatKind,
    distinctChats: query.distinct === "chats",
    notificationState: (input) => workspace.notificationSearchState(input),
  });
};


registerSearchRoutes(app, {
  ...serverContext,
  store,
  globalChatSearch,
  workspace,
  deliveryReceiptsForCommunications,
});

async function assetMetadata(agentId: string, id: string) {
  const agent = store.getAgent(agentId);
  const conversation = agent ? undefined : store.getConversation(agentId);
  const projectId = agent?.projectId ?? conversation?.projectId;
  if (!projectId) return undefined;
  const metadata = await assets.read(projectId, agentId, id);
  if (conversation && metadata?.conversationId !== conversation.id) return undefined;
  if (agent && metadata?.conversationId) return undefined;
  return metadata && await assets.content(projectId, agentId, id, false) ? metadata : undefined;
}

registerLimitsRoutes(app, serverContext);

registerAttachmentRoutes(app, {
  dataDir: opts.dataDir,
  workspace,
  agentDeliveryLeases,
  conversationDeliveryLeases,
  conversationDeletionInProgress: conversationId => deletingConversationIds.has(conversationId),
  agentDeletionInProgress: agentId => deletingAgentIds.has(agentId),
  assets,
  deletingAttachmentKeys,
  reconcilingAssetAgentIds,
  store,
});

registerAgentMessageRunRoute(app, {
  opts, store, workspace, coordinationV3, assets, drafts, engines, engineAvailability, engineAuthStatuses,
  isAssistantChatAgent: context.isAssistantChatAgent,
  assistantTaskStore: context.assistantTaskStore,
  assistantAssignmentWait: context.assistantAssignmentWait,
  contextCursors, activeRuns, agentMessageCapabilities, runtimeAuthorities,
  organizationEnvelopeStates, scheduledSessionRollovers, contextRolloverPending,
  engineModelCatalogCache, deletingProjectIds, deletingAgentIds,
  conversationDeletionInProgress: conversationId => deletingConversationIds.has(conversationId),
  attachmentDeletionInProgress: (agentId, attachmentId) =>
    deletingAttachmentKeys.has(attachmentDeletionKey(agentId, attachmentId)),
  conversationDeliveryLeases,
  agentDeliveryLeases,
  onAssetMaintenanceWait: context.onAssetMaintenanceWait,
  assetReconciliationInProgress: agentId => reconcilingAssetAgentIds.has(agentId),
  coordinationV3WorkerId, v3DispatchKey, deploymentDraining: isDeploymentDraining,
  isClosed: isClosed, providerEnabled, resourceAdmissionHeld, moderatorDispatchBlocked, leaseExpiry, reusableRuntime, openingRuntime,
  closingRuntime, oneShotRuntime, runtimeAuthority, pruneRuntimeAuthority, clearAgentResumeSession,
  assetMetadata, recordCommunication, reconcileRuntimeCommunicationProjections,
  notifyManagerOfChildFailure, notifyScheduler: notifyScheduler,
  cachedModelOptions, discoverEngineModelCatalog, markEngineModelUnavailable,
  discoverEngineCapabilities,
  reportRuntimeCapabilitiesChanged, reportProviderAccountChanged, refreshProviderUsageAfterRun, ownsActiveRunForAuditDrain,
  persistentRootExited, scheduleRuntimeIdleClose, teardownOneShotRuntime, teardownOpeningRuntime,
  teardownPersistentRuntime, teardownPersistentRuntimeInBackground, claimActiveRun,
  persistRuntimeEvent, receiveRuntimeEvent, releaseActiveRun, renewExecutionLease,
  communicationArtifactAccess, prepareUserCommunicationText,
  projectCommunicationArtifact, runtimeArtifactMetadata, projectCommunicationToAgentAudit,
  publish, publishCoordinationV3Changed, publishMessageDeliveryChanged, observeRuntimeStalls,
  canonicalConversationContext, agentCanReadRuntimeArtifact, authoritativeCommunicationDocument,
  createOperationalNotification, resolveOperationalNotification, reconcileProjectWorkspace,
  drainDeploymentIdleAuthorities, publishWorkspaceSince, runtimeElicitations,
  ownsActiveRun, cancelRuntimeIdleClose, reconcileAgentRuntimeAuthority,
  retireCompletedContextRolloverSession,
  scheduleRuntimeLivenessHeartbeat,
  providerProcessAuthority,
  workingCopies,
});

const updateWorkspacePreferences = (patch: UpdateWorkspacePreferencesRequest) => {
  const previous = workspace.getPreferences();
  const cursor = workspace.cursor();
  const updated = workspace.updatePreferences(patch);
  // Publish the saved preferences before a derived credit cutoff advances the stream.
  publishWorkspaceSince(cursor);
  let providerReenabled = false;
  if (patch.providerAvailability !== undefined) {
    for (const id of engines.keys()) {
      const enabled = updated.providerAvailability[id] !== false;
      if (enabled === (previous.providerAvailability[id] !== false)) continue;
      providerAvailabilityChanged(id, enabled);
      providerReenabled ||= enabled;
    }
  }
  const capacityWokeScheduler = updated.maxConcurrentAgentRuns !== previous.maxConcurrentAgentRuns &&
    setMaxConcurrentRuns(updated.maxConcurrentAgentRuns);
  if (providerReenabled && !capacityWokeScheduler) notifyScheduler();
  return updated;
};

const managedBrowserEnabled = opts.managedBrowserPolicy?.mode === "on";
registerWorkspacePreferenceRoutes(app, {
  managedBrowserEnabled,
  pocketVoice: context.pocketVoice,
  opts, store, coordinationV3, workspace, engines, activeRuns, scheduledSessionRollovers,
  organizationEnvelopeStates, engineModelCatalogCache, cachedModelOptions,
  applyOperatorModelOptions, publishWorkspaceSince,
  updateWorkspacePreferences,
  clearAgentResumeSession, persistentRuntimeForTermination, teardownPersistentRuntime,
});

registerDraftRoutes(
  app,
  drafts,
  workspace,
  MAX_ATTACHMENTS_PER_MESSAGE,
  publishWorkspaceSince,
  ownerId => reconcilingAssetAgentIds.has(ownerId),
);

const appApprovals = {
  store, workspace, publishWorkspaceSince,
  ownerDeleting: (decision: DecisionDto) => deletingProjectIds.has(decision.projectId) ||
    deletingAgentIds.has(decision.agentId) ||
    deletingConversationIds.has(decision.conversationId ?? store.getAgent(decision.agentId)?.conversationId ?? ""),
  wake: (decision: DecisionDto) => {
    ensureDecisionResponseActivation(decision);
    publishMessageDeliveryChanged(decision.agentId);
    notifyScheduler();
  },
};
const notificationRoutesOptions = {
  isNotificationPushCurrent: context.isNotificationPushCurrent,
  workspace,
  store,
  publishWorkspaceSince,
};
registerNotificationListRoute(app, notificationRoutesOptions);
app.get<{ Querystring: { id?: string; projectId?: string; conversationId?: string; agentId?: string; status?: string } }>("/api/decisions", async (request, reply) => {
  const status = request.query.status;
  if (status && !["pending", "resolved", "cancelled"].includes(status)) return reply.code(400).send({ error: "invalid Decision status" });
  if (request.query.id) {
    const {id,projectId,conversationId,agentId}=request.query;
    const decision=workspace.getDecision(id);
    if(!decision||!decisionInProduct(store,decision,requestProduct(request))||projectId&&decision.projectId!==projectId||agentId&&decision.agentId!==agentId)return [];
    const owner=decision.conversationId??(conversationId?store.getAgent(decision.agentId)?.conversationId:undefined);
    if (conversationId && owner !== conversationId) return [];
    const result = await readAppApproval(appApprovals, decision);
    reply.header("cache-control", "no-store");
    return !status || result.status === status ? [result] : [];
  }
  return workspace.listDecisions({
    projectId: request.query.projectId,
    conversationId: request.query.conversationId,
    agentId: request.query.agentId,
    status: status as "pending" | "resolved" | "cancelled" | undefined,
  });
});
app.get<{ Params: { id: string } }>("/api/decisions/:id/action", async (request, reply) => {
  const current = workspace.getDecision(request.params.id);
  if (!current || !current.runtimeAction) return reply.code(404).send({ error: "Connection request not found" });
  if (current.status !== "pending") return reply.code(409).send({ error: "Connection request is no longer pending" });
  const action = runtimeElicitations.action(current.id);
  if (!action) return reply.code(410).send({ error: "Connection request expired. Ask the Agent to try connecting again." });
  return reply.header("cache-control", "no-store").send(action);
});
app.post<{ Params: { id: string }; Body: ResolveDecisionRequest }>("/api/decisions/:id/respond", async (request, reply) => {
  const current = workspace.getDecision(request.params.id);
  if (!current) return reply.code(404).send({ error: "Decision not found" });
  const body = request.body;
  if (isAppApproval(store, current)) {
    if (!decisionInProduct(store, current, requestProduct(request))) return reply.code(404).send({ error: "Decision not found" });
    if (!appApprovalOwner(store, current) || appApprovals.ownerDeleting(current)) {
      return reply.code(409).send({ error: "The app approval owner is unavailable." });
    }
    const optionId = appApprovalOption(current);
    if (current.appApproval?.state === "superseded" || current.status === "cancelled" ||
        !optionId || !body || body.optionId !== optionId || Object.keys(body).length !== 2 ||
        !isAppApprovalRevision(body.appRevision) ||
        (current.appApproval?.state === "resolved" &&
          (current.appApproval.revision !== body.appRevision.revision || current.appApproval.reviewHash !== body.appRevision.reviewHash))) {
      return reply.code(409).send({ error: "Review the current Job Radar packet before approving." });
    }
    if (current.status === "resolved" && (current.response?.optionId !== optionId ||
        current.appApproval?.state !== "resolved")) {
      return reply.code(409).send({ error: "This Decision was closed without a verified app receipt." });
    }
    const saved = await readAppApproval(appApprovals, current, body.appRevision);
    if (saved.appApproval?.state === "resolved" &&
        saved.appApproval.revision === body.appRevision.revision &&
        saved.appApproval.reviewHash === body.appRevision.reviewHash) return saved;
    if (saved.appApproval?.state === "superseded" || saved.appApproval?.state === "current") {
      return reply.code(409).send({ error: "This Job Radar approval changed. Review the current Decision." });
    }
    return reply.code(503).send({ error: "Job Radar could not verify the approval. Check the Decision for a receipt before trying again." });
  }
  if (current.approvalScope?.kind === "assistant_chat_deletion" || current.approvalScope?.kind === "assistant_branch_lifecycle") {
    if (!decisionInProduct(store, current, requestProduct(request))) return reply.code(404).send({ error: "Decision not found" });
    if (!body || (body.skip !== true && body.optionId !== "approve" && body.optionId !== "decline") ||
        Object.keys(body).some(key => key !== "skip" && key !== "optionId")) {
      return reply.code(400).send({ error: "Approve or decline the exact reviewed plan." });
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["skip", "text", "optionId", "content", "attachmentIds", "answers"].includes(key)) ||
      (body.text !== undefined && typeof body.text !== "string") ||
      (body.optionId !== undefined && typeof body.optionId !== "string")) return reply.code(400).send({ error: "Invalid Decision response fields" });
  let answers = body.answers;
  if (answers !== undefined) {
    if (!current.questions || current.runtimeAction || current.approvalScope || [body.skip, body.text, body.optionId, body.content, body.attachmentIds].some(value => value !== undefined)) return reply.code(400).send({ error: "Submit structured answers only for this question set" });
    const error = decisionAnswersError(current.questions, answers);
    if (error) return reply.code(400).send({ error });
    answers = answers.map(answer => ({ ...answer, ...(answer.text !== undefined ? { text: answer.text.trim() } : {}) }));
  } else if (current.questions && current.status === "pending") return reply.code(400).send({ error: "Answer or explicitly skip each question, then submit the set" });
  const attachmentIds = answers ? answers.flatMap(answer => answer.attachmentIds ?? []) : body.attachmentIds === undefined ? [] : body.attachmentIds;
  if (!Array.isArray(attachmentIds) || attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE ||
      attachmentIds.some(id => typeof id !== "string" || !RUNTIME_UUID.test(id)) || new Set(attachmentIds).size !== attachmentIds.length)
    return reply.code(400).send({ error: "Decision attachments require unique staged file IDs within the message limit" });
  if (deletingProjectIds.has(current.projectId)) return reply.code(409).send({ error: "Project deletion is in progress" });
  if (request.body?.skip !== undefined && (request.body.skip !== true ||
      request.body.optionId !== undefined || request.body.text !== undefined || request.body.content !== undefined || request.body.attachmentIds !== undefined)) {
    return reply.code(400).send({ error: "Skip question cannot include an answer, approval or submitted fields" });
  }
  if (request.body?.skip && current.status === "resolved") {
    return reply.code(409).send({ error: "This question has already been answered" });
  }
  const optionId = body.optionId?.trim();
  if (browserSessions.managedBrowserEnabled === false && current.approvalScope?.kind === "saved_browser" &&
      (current.status === "pending" ? optionId === "approve" : current.response?.optionId === "approve")) {
    return reply.code(503).send(managedBrowserDisabled);
  }
  if (current.status !== "pending") {
    if (current.status === "resolved" || (current.status === "cancelled" && current.response?.skipped)) {
      if (current.approvalScope?.kind === "saved_browser" && current.response?.optionId === "approve") {
        try {
          if (!applyResolvedSavedBrowserApproval(current)) {
            return reply.code(409).send({ error: "This saved-browser approval is no longer valid. No access was granted." });
          }
        } catch (error) {
          return reply.code(error instanceof BrowserProfileError ? error.statusCode : 503)
            .send({ error: "Saved-browser approval is recorded, but access is not ready. Retry this Decision response." });
        }
      }
      ensureDecisionResponseActivation(current);
      notifyScheduler();
    }
    return current;
  }
  const text = request.body?.text?.trim();
  if (request.body?.skip !== undefined) {
    if (deletingAgentIds.has(current.agentId) ||
        (current.conversationId && deletingConversationIds.has(current.conversationId))) {
      return reply.code(409).send({ error: "The Decision owner is being deleted" });
    }
    const at = new Date().toISOString();
    if (current.approvalScope?.kind === "agent_management" &&
        !store.resolveAgentManagementApproval(current.id, false, at)) {
      return reply.code(409).send({ error: "The scoped management approval record is unavailable" });
    }
    const cursor = workspace.cursor();
    const decision = workspace.cancelDecision(current.id, at, true)!;
    publishWorkspaceSince(cursor);
    if (current.runtimeAction && runtimeElicitations.action(current.id)) {
      runtimeElicitations.respond(current.id, { action: "decline" });
    }
    ensureDecisionResponseActivation(decision);
    publishMessageDeliveryChanged(decision.agentId);
    notifyScheduler();
    return decision;
  }
  if (optionId && text) return reply.code(400).send({ error: "choose an option or enter another response, not both" });
  if (optionId && !current.options.some((option) => option.id === optionId)) return reply.code(400).send({ error: "unknown Decision option" });
  if (attachmentIds.length && (optionId || current.runtimeAction || body.content !== undefined)) return reply.code(400).send({ error: "Attach evidence to an answer, not an approval option or provider form" });
  if (!answers && !optionId && !text && !attachmentIds.length) return reply.code(400).send({ error: "choose an option or enter a response" });
  if (!optionId && !current.runtimeAction && current.mode !== "text" && !current.allowOther) return reply.code(400).send({ error: "this Decision does not accept another response" });
  const liveRuntimeAction = current.runtimeAction
    ? runtimeElicitations.action(current.id)
    : undefined;
  if (current.runtimeAction) {
    if (!liveRuntimeAction) {
      return reply.code(410).send({ error: "Connection request expired. Ask the Agent to try connecting again." });
    }
    if (!text) {
      if (current.runtimeAction.mode === "url" && optionId !== "accept" && optionId !== "decline") {
        return reply.code(400).send({ error: "Confirm the connection, choose Not Now, or send another response to the Agent" });
      }
      if (current.runtimeAction.mode !== "url" &&
          optionId !== "submit" && optionId !== "allow_run" && optionId !== "allow_chat_browsing" && optionId !== "decline") {
        return reply.code(400).send({ error: "Submit the requested information, choose Not Now, or send another response to the Agent" });
      }
      if (optionId === "submit" && request.body?.content === undefined) {
        return reply.code(400).send({ error: "The requested form is incomplete" });
      }
      if (optionId === "allow_chat_browsing" && (!current.conversationId || text ||
          !current.options.some(option => option.id === optionId) ||
          current.conversationId !== store.getAgent(current.agentId)?.conversationId ||
          !runtimeElicitations.canApproveBrowsing(liveRuntimeAction))) {
        return reply.code(400).send({ error: "Browsing approval requires a live Playwright confirmation for this Chat." });
      }
      if (optionId === "allow_run" && !runtimeElicitations.canRememberForRun(liveRuntimeAction)) {
        return reply.code(400).send({ error: "Only confirmation requests can be allowed for the rest of this run" });
      }
    }
  }
  const payloadError = !current.runtimeAction || text
    ? decisionPayloadError(current, { ...(answers ? { answers } : {}), ...(text ? { text } : {}), ...(optionId ? { optionId } : {}) }) : undefined;
  if (payloadError) return reply.code(413).send({ error: payloadError });
  const respondedAt = new Date().toISOString();
  if (current.approvalScope?.kind === "artifact_publication" && optionId === "approve") {
    if (!publicationOwnerIsCurrent(store, current) || deletingAgentIds.has(current.agentId) ||
        deletingConversationIds.has(current.approvalScope.conversationId)) {
      return reply.code(409).send({ code: "publication_cancelled", error: "The publication owner changed or is being deleted. Nothing was published." });
    }
    if (Date.parse(current.approvalScope.expiresAt) <= Date.now()) {
      return reply.code(410).send({ code: "publication_expired", error: "This single-file publication request expired. Nothing was published." });
    }
  }
  if (current.approvalScope?.kind === "agent_management") {
    try {
      if (!store.resolveAgentManagementApproval(current.id, optionId === "approve", respondedAt)) {
        return reply.code(409).send({ error: "the scoped management approval record is unavailable" });
      }
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "management approval could not be resolved" });
    }
  }
  const savedBrowserRequest = current.approvalScope?.kind === "saved_browser" ? current.approvalScope : undefined;
  if (savedBrowserRequest && optionId === "approve") {
    const saved = browserProfiles.savedBrowser();
    const agent = store.getAgent(savedBrowserRequest.agentId);
    if (!saved || saved.profileId !== savedBrowserRequest.profileId ||
        current.projectId !== savedBrowserRequest.projectId || current.agentId !== savedBrowserRequest.agentId ||
        agent?.projectId !== savedBrowserRequest.projectId || deletingAgentIds.has(savedBrowserRequest.agentId)) {
      return reply.code(409).send({ error: "This saved-browser request is no longer valid. No access was granted." });
    }
    try {
      browserProfiles.prepareSavedBrowserApproval(
        current.id, savedBrowserRequest.profileId, savedBrowserRequest.projectId, savedBrowserRequest.agentId,
      );
    } catch (error) {
      return reply.code(error instanceof BrowserProfileError ? error.statusCode : 503)
        .send({ error: error instanceof Error ? error.message : "Saved-browser approval could not be prepared." });
    }
  }
  const complete = async (attachments: AssetDto[]) => {
    if (optionId === "allow_chat_browsing" && (!current.runtimeAction || !runtimeElicitations.action(current.id))) {
      return reply.code(410).send({ error: "This browser request expired." });
    }
    const latest = workspace.getDecision(current.id);
    if (!latest) throw new AssetError(404, "Decision no longer exists");
    if (latest.status !== "pending") { ensureDecisionResponseActivation(latest); notifyScheduler(); return latest; }
    const cursor = workspace.cursor();
    let decision: DecisionDto;
    try {
      decision = workspace.resolveDecision(current.id, { ...(answers ? { answers: answers.map(answer => ({ ...answer,
        ...(answer.attachmentIds?.length ? { attachmentIds: answer.attachmentIds.map(id => attachments[attachmentIds.indexOf(id)]!.id) } : {}) })) } : {}),
        ...(optionId ? { optionId } : {}), ...(text ? { text } : {}), ...(attachments.length ? { attachments } : {}), respondedAt })!;
    } catch (error) {
      if (current.approvalScope?.kind === "artifact_publication") {
        return reply.code(503).send({ code: "publication_approval_storage_failure", error: "Publication approval was not recorded. Nothing was published. Retry this Decision response." });
      }
      throw error;
    }
    if (savedBrowserRequest && optionId === "approve") {
      try {
        if (!applyResolvedSavedBrowserApproval(decision)) {
          return reply.code(409).send({ error: "This saved-browser approval was revoked or changed. No access was granted." });
        }
      } catch (error) {
        return reply.code(error instanceof BrowserProfileError ? error.statusCode : 503)
          .send({ error: "The Decision was recorded, but saved-browser access is not ready. Retry this Decision response." });
      }
    }
    publishWorkspaceSince(cursor);
    if (current.runtimeAction) {
      if (text) {
        // Free-form answers are for the Agent, not fabricated provider form
        // fields. Decline the live provider request, then resume the Agent with
        // the canonical Decision response.
        runtimeElicitations.respond(current.id, { action: "decline" });
        ensureDecisionResponseActivation(decision);
        notifyScheduler();
      } else if (optionId === "allow_chat_browsing") {
        const approvalCursor = workspace.cursor();
        workspace.setPlaywrightBrowsing(current.conversationId!, true);
        publishWorkspaceSince(approvalCursor);
        runtimeElicitations.respond(current.id, { action: "accept", content: {} });
      } else if (optionId === "allow_run") {
        runtimeElicitations.rememberForRun(current.runId, liveRuntimeAction!);
        runtimeElicitations.respond(current.id, { action: "accept", content: {} });
      } else {
        runtimeElicitations.respond(current.id, optionId === "decline"
          ? { action: "decline" }
          : optionId === "submit"
            ? { action: "accept", content: request.body.content }
            : { action: "accept" });
      }
    } else {
      ensureDecisionResponseActivation(decision);
    }
    publishMessageDeliveryChanged(decision.agentId);
    notifyScheduler();
    return decision;
  };
  if (!attachmentIds.length) return complete([]);
  try {
    return await withDecisionAttachments({ store, workspace, coordinationV3, drafts, assets,
      deletingAgentIds, deletingConversationIds, reconcilingAssetAgentIds, agentDeliveryLeases, conversationDeliveryLeases },
      current, attachmentIds, complete);
  } catch (error) {
    if (error instanceof AssetError) return reply.code(error.statusCode).send({ error: error.message });
    throw error;
  }
});
registerNotificationMutationRoutes(app, notificationRoutesOptions);
registerPushRoutes(app, {
  workspace,
  publishWorkspaceSince,
  configuration: {
    configured: webPushConfigured,
    state: webPushConfiguration,
    detail: webPushConfigurationDetail,
    ...(webPushConfigured ? { publicKey: vapid.publicKey } : {}),
  },
});

registerStreamRoutes(app, {
  managedBrowserEnabled,
  shareWorkspaceActivity: opts.shareWorkspaceActivity,
  store,
  workspace,
  serverClosed: isClosed,
  maxSubscribersPerStream: MAX_SSE_SUBSCRIBERS_PER_STREAM,
  workspaceSubscribers,
  agentSubscriberCount: (agentId) => subscribers.get(agentId)?.size ?? 0,
  subscribe,
  liveSseClosures,
  serverMetrics,
});

registerBrowserRoutes(app, {
  onSavedBrowserAccessRevoked: context.onSavedBrowserAccessRevoked,
  browserOwnerForAgent: (projectId, agentId) => {
    const agent = store.getAgent(agentId);
    if (!agent || agent.projectId !== projectId) throw new BrowserSessionError("Browser Agent owner is unavailable.", 404);
    return chatBrowserOwnerId(agent.conversationId);
  },
  browserProfiles,
  browserSessions,
  projectBrowserSessions,
  liveSseClosures,
  projectExists: (id) => {
    try { const scope = projectBrowserScope(id); return Boolean(scope.owner && (scope.owner.kind === "saved" || store.getConversation(scope.conversationId!))); }
    catch { return false; }
  },
  agentExists: (id, agentId) => {
    const agent = store.getAgent(agentId);
    try { const scope = projectBrowserScope(id); return Boolean(agent && scope.owner?.kind === "chat" && agent.projectId === scope.projectId && agent.conversationId === scope.conversationId); }
    catch { return false; }
  },
  projectDeletionInProgress: (id) => {
    try { const scope = projectBrowserScope(id); return deletingProjectIds.has(scope.projectId) || Boolean(scope.conversationId && deletingConversationIds.has(scope.conversationId)); }
    catch { return true; }
  },
  agentDeletionInProgress: (agentId) => deletingAgentIds.has(agentId),
  operatorBrowserScope: (params) => {
    const agent = store.getAgent(params.id);
    if (!agent || agent.projectId !== params.projectId) {
      throw new BrowserSessionError("agent not found", 404);
    }
    if (deletingProjectIds.has(agent.projectId) || deletingAgentIds.has(agent.id)) {
      throw new BrowserSessionError("Project deletion is in progress", 409);
    }
    const run = activeRuns.get(agent.id);
    if (!run || run.runId !== params.runId || !ownsActiveRun(agent.id, run)) {
      throw new BrowserSessionError("browser access requires the exact active run", 404);
    }
    const scope = browserScopeForRun(agent.id, run);
    if (!scope) throw new BrowserSessionError("Exact live Agent/Run Chat ownership is required.", 403, "browser_owner_mismatch");
    return scope;
  },
  projectBrowserScope,
  projectBrowserDto,
  getProjectBrowserGrant: (projectId) => projectBrowserGrants.get(projectId),
  setProjectBrowserGrant: (projectId, grant) => projectBrowserGrants.set(projectId, grant),
  deleteProjectBrowserGrant: (projectId) => {
    projectBrowserGrants.delete(projectId);
  },
  activeProjectBrowserController: (ownerId, agentId) => {
    let scope: BrowserScope;
    try { scope = projectBrowserScope(ownerId); } catch { return undefined; }
    const projectId = scope.projectId;
    const agent = agentId ? store.getAgent(agentId) : undefined;
    const run = agent ? activeRuns.get(agent.id) : undefined;
    if (!agent || agent.projectId !== projectId || agent.conversationId !== scope.conversationId || deletingProjectIds.has(projectId) ||
        deletingConversationIds.has(agent.conversationId) || deletingAgentIds.has(agent.id) || !run || run.finalSubmissionGrant || run.conversationId !== agent.conversationId || !ownsActiveRun(agent.id, run)) return undefined;
    return {
      grant: { agentId: agent.id, runId: run.runId },
      privateScope: () => browserScopeForRun(agent.id, run),
      sealBrowserGrant: grant => { run.finalSubmissionGrant = grant; },
    };
  },
});

const providerCommands = registerProviderCommandRoutes(app, {
  opts, engineAuthStatuses,
  store,
  coordinationV3,
  workspace,
  engines,
  activeRuns,
  activeContextRecoveries,
  contextRecoveryMaintenance,
  scheduledSessionRollovers,
  deletingProjectIds,
  deletingAgentIds,
  engineCapabilityDiscoveryAuthorities,
  serverContext,
  isClosed: isClosed,
  notifyScheduler: notifyScheduler,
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
  reportProviderAccountChanged,
  reportRuntimeCapabilitiesChanged,
  providerProcessAuthority,
  workingCopies,
});

registerChatArchiveRoutes(app, {
  store,
  hasLocalRun: agentId => activeRuns.has(agentId),
  hasProviderOperation: providerCommands.hasActiveOperation,
  stopRun: (agentId, runId, key) => {
    const result = providerCommands.stopRun(agentId, runId, key);
    if (result.status !== 200 && "currentRunId" in result.body && result.body.currentRunId) throw new Error(result.body.error);
  },
  drainProviders: async agentIds => {
    if (!agentIds.size) return;
    await drainProviderRuntimeAuthority("Chat archive", agentIds);
    await providerProcessAuthority.terminateAgents(agentIds, "Chat archive");
    if ([...agentIds].some(agentId => providerProcessAuthority.count({ agentId }) > 0)) {
      throw new Error("Provider cleanup is still pending");
    }
  },
  hasIntake: id => deletingConversationIds.has(id) || (agentCreationConversationLeases.get(id) ?? 0) > 0 ||
    (conversationDeliveryLeases.get(id) ?? 0) > 0,
  notifyScheduler,
  publishChanged: (projectId, conversationId) => {
    appendWorkspace({ type: "conversation_changed", action: "updated", projectId, conversationId });
    context.reconcileChatDeletionReviewActions(projectId, conversationId);
  },
});

registerCommunicationDocumentRoutes(app, authoritativeCommunicationDocument);
const projectFileAuthority = new ProjectFileAuthority(store, workingCopies);
registerArtifactRoutes(app, {
  store,
  assets,
  dataDir: opts.dataDir,
  projectFileAuthority,
  publish,
  managedProjectArtifactAgreesWithRuntime,
});

registerFilesRoute(app, serverContext);

registerProjectFileRoutes(app, projectFileAuthority, store);

registerAgentWorkspaceRoutes(app, serverContext, workingCopies);

registerEngineRoutes(app, {
  engines,
  store,
  workspace,
  engineDto,
  resourceAdmissionHeld,
  providerUsageCenter,
  providerUsageState,
  captureProviderAvailability,
  updateWorkspacePreferences,
  notifyScheduler: notifyScheduler,
  authStatuses: engineAuthStatuses,
  availability: engineAvailability,
  createOperationalNotification,
  resolveOperationalNotification,
  projectDeletionInProgress: (projectId) => deletingProjectIds.has(projectId),
  discoverModelCatalog: discoverEngineModelCatalog,
  validateModel: validateEngineModel,
  discoverCapabilities: discoverEngineCapabilities,
  readCapabilities: readEngineCapabilities,
});

registerResourceNavigation(app, store);

if (opts.webDist) {
  app.get("/*", async (request, reply) => {
    try {
      const rawPath = request.url.split("?")[0] ?? "/";
      if (rawPath === "/api" || rawPath.startsWith("/api/")) return reply.code(404).send();
      const rel = rawPath === "/" ? "index.html" : safeRelativePath(decodeURIComponent(rawPath.slice(1)));
      const target = path.resolve(opts.webDist!, rel);
      const root = path.resolve(opts.webDist!);
      if (target !== root && !target.startsWith(root + path.sep)) return reply.code(404).send();
      const targetExists = await pathExists(target);
      // An absent asset must never be returned or cached as the application shell.
      if (!targetExists && (/^(?:static|icons|notices)(?:\/|$)/u.test(rel) || path.extname(rel))) {
        return reply.code(404).header("Cache-Control", "no-store").send();
      }
      const file = targetExists ? target : path.join(root, "index.html");
      if (!targetExists && !(await pathExists(file))) return reply.code(404).send();
      const [rootReal, fileReal] = await Promise.all([fs.realpath(root), fs.realpath(file)]);
      if (fileReal !== rootReal && !fileReal.startsWith(rootReal + path.sep)) return reply.code(404).send();
      const contentType = contentTypeForStatic(file);
      const accepts = String(request.headers["accept-encoding"] ?? "");
      const compressible = /^(?:text\/|application\/(?:javascript|json|manifest\+json))/u.test(contentType);
      const encoding = compressible && /(?:^|,)\s*br\s*(?:,|$)/iu.test(accepts)
        ? "br"
        : compressible && /(?:^|,)\s*gzip\s*(?:,|$)/iu.test(accepts)
          ? "gzip"
          : undefined;
      // These streams encode each response; avoid Brotli's maximum-quality default.
      const body = encoding === "br"
        ? createReadStream(file).pipe(createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }))
        : encoding === "gzip"
          ? createReadStream(file).pipe(createGzip())
          : createReadStream(file);
      if (encoding) reply.header("Content-Encoding", encoding).header("Vary", "Accept-Encoding");
      return reply
        .header("Cache-Control", cacheControlForStatic(file))
        .type(contentType)
        .send(body);
    } catch {
      return reply.code(404).send();
    }
  });
}
  return { refreshAppApproval: decision => readAppApproval(appApprovals, decision),createChat:managedProjectFolders.createChat,packageEngine:agentPackages.packageEngine,drainBackgroundImports:agentPackages.drainBackgroundImports,deleteConversation:conversations.deleteConversation,chatDeletionBatches:conversations.chatDeletionBatches};
}
