import {registerVoiceReplyRoutes} from "./voice-replies.js";
import {registerRuntimeCapabilityPolicy} from "../runtime-capability-policy.js";
import type { FastifyInstance } from "fastify";
import type { CreateServerOptions } from "../app-contracts.js";
import type { AssetStore } from "../assets.js";
import { createAgentEventService } from "../agent-event-service.js";
import { createCommunicationDocumentAuthority } from "../communication-document-authority.js";
import { registerAgentCommunicationRoutes } from "./agent-communications.js";
import { registerAgentCoordinationRoutes } from "./agent-coordination.js";
import { registerAgentDecisionRoutes } from "./agent-decisions.js";
import { registerAgentDirectoryRoutes } from "./agent-directory.js";
import { registerAgentManagementRoutes } from "./agent-management.js";
import { registerAgentRequestCommandRoutes } from "./agent-request-commands.js";
import { registerAgentRuntimeToolRoutes } from "./agent-runtime-tools.js";

type AgentEventsInput = Parameters<typeof createAgentEventService>[0];
type DecisionRoutes = Parameters<typeof registerAgentDecisionRoutes>[1];
type ManagementRoutes = Parameters<typeof registerAgentManagementRoutes>[1];
type RuntimeToolRoutes = Parameters<typeof registerAgentRuntimeToolRoutes>[1];
type DirectoryRoutes = Parameters<typeof registerAgentDirectoryRoutes>[1];
type CoordinationRoutes = Parameters<typeof registerAgentCoordinationRoutes>[1];
type RequestRoutes = Parameters<typeof registerAgentRequestCommandRoutes>[1];
type CommunicationRoutes = Parameters<typeof registerAgentCommunicationRoutes>[1];

interface AgentSurfaceContext {
  assistantTaskStore: CommunicationRoutes["assistantTaskStore"];
  opts: CreateServerOptions;
  liveSseClosures: Set<() => void>;
  pocketVoice: Parameters<typeof registerVoiceReplyRoutes>[1]["pocketVoice"];
  store: AgentEventsInput["store"];
  coordinationV3: AgentEventsInput["coordinationV3"];
  subscribers: AgentEventsInput["subscribers"];
  recordCommunication: AgentEventsInput["recordCommunication"];
  scheduleCommunicationReconciliation: RequestRoutes["scheduleCommunicationReconciliation"];
  refreshProviderUsageAfterRun: AgentEventsInput["refreshProviderUsageAfterRun"];
  appendWorkspace: AgentEventsInput["appendWorkspace"];
  publishCoordinationV3Changed: AgentEventsInput["publishCoordinationV3Changed"];
  workspace: DecisionRoutes["workspace"];
  agentMessageCapabilities: DecisionRoutes["agentMessageCapabilities"];
  activeRuns: DecisionRoutes["activeRuns"];
  capabilityOwnsAuthoritativeRun: DecisionRoutes["capabilityOwnsAuthoritativeRun"];
  publishWorkspaceSince: DecisionRoutes["publishWorkspaceSince"];
  engines: ManagementRoutes["engines"];
  providerEnabled(engineId: string): boolean;
  managementPlans: ManagementRoutes["managementPlans"];
  deletingAgentIds: ManagementRoutes["deletingAgentIds"];
  deletingProjectIds: ReadonlySet<string>;
  deletingConversationIds: ReadonlySet<string>;
  conversationDeliveryLeases: Map<string, number>;
  agentDeliveryLeases: Map<string, number>;
  cachedModelOptions: ManagementRoutes["cachedModelOptions"];
  publicManagementOperations: ManagementRoutes["publicManagementOperations"];
  commitAgentDeletion: ManagementRoutes["commitAgentDeletion"];
  assets: AssetStore;
  browserSessions: RuntimeToolRoutes["browserSessions"];
  projectBrowserSessions: RuntimeToolRoutes["projectBrowserSessions"];
  browserProfiles: RuntimeToolRoutes["browserProfiles"];
  projectBrowserGrants: RuntimeToolRoutes["projectBrowserGrants"];
  projectBrowserScope: RuntimeToolRoutes["projectBrowserScope"];
  teamDirectory: DirectoryRoutes["teamDirectory"];
  runAuthorization: CoordinationRoutes["runAuthorization"];
  capabilityMatchesCleanupRun: RequestRoutes["capabilityMatchesCleanupRun"];
  projectCommunicationArtifact: RequestRoutes["projectCommunicationArtifact"];
  requestArtifactAccess: RequestRoutes["requestArtifactAccess"];
  runtimeArtifactMetadata: RequestRoutes["runtimeArtifactMetadata"];
  stageCommunicationArtifact: RequestRoutes["stageCommunicationArtifact"];
  communicationArtifactAccess: CommunicationRoutes["communicationArtifactAccess"];
  reconcileRuntimeCommunicationProjections: CommunicationRoutes["reconcileRuntimeCommunicationProjections"];
  resolveOperationalNotification: CommunicationRoutes["resolveOperationalNotification"];
  notifyScheduler(): void;
  isClosed(): boolean;
}

export function registerAgentSurface(
  app: FastifyInstance,
  context: AgentSurfaceContext,
) {
  const {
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
    notifyScheduler,
    isClosed,
  } = context;

const {
  appendBlockedMentionWarnings,
  appendCollaborationSystemNotice,
  notifyManagerOfChildFailure,
  projectBroadcastToAgentAudit,
  projectBroadcastToAgentAudits,
  projectCommunicationToAgentAudit,
  publish,
  resolveExplicitCollaborationIntents,
  subscribe,
} = createAgentEventService({
  store,
  coordinationV3,
  subscribers,
  recordCommunication,
  refreshProviderUsageAfterRun,
  appendWorkspace,
  notifyScheduler: notifyScheduler,
  isClosed: isClosed,
  publishCoordinationV3Changed,
});

registerRuntimeCapabilityPolicy(app,store,agentMessageCapabilities);

registerAgentDecisionRoutes(app, {
  store,
  coordinationV3,
  workspace,
  agentMessageCapabilities,
  activeRuns,
  capabilityOwnsAuthoritativeRun,
  publishWorkspaceSince,
});

registerAgentManagementRoutes(app, {
  store,
  coordinationV3,
  workspace,
  engines,
  managementPlans,
  activeRuns,
  agentMessageCapabilities,
  deletingAgentIds,
  cachedModelOptions,
  capabilityOwnsAuthoritativeRun,
  publicManagementOperations,
  commitAgentDeletion,
  appendWorkspace,
  publishWorkspaceSince,
  notifyScheduler: notifyScheduler,
});

registerAgentRuntimeToolRoutes(app, {
  store,
  coordinationV3,
  dataDir: opts.dataDir,
  allowedImportRoots: opts.allowedImportRoots,
  assets,
  publish,
  agentMessageCapabilities,
  activeRuns,
  browserSessions,
  projectBrowserSessions,
  browserProfiles,
  workspace,
  publishWorkspaceSince,
  projectBrowserGrants,
  deletingProjectIds,
  deletingAgentIds,
  deletingConversationIds,
  projectBrowserScope,
  capabilityOwnsAuthoritativeRun,
});

registerAgentDirectoryRoutes(app, {
  store,
  agentMessageCapabilities,
  activeRuns,
  capabilityOwnsAuthoritativeRun,
  teamDirectory,
});

registerAgentCoordinationRoutes(app, {
  store,
  appendWorkspace,
  coordinationV3,
  engines,
  providerEnabled: context.providerEnabled,
  deletingAgentIds,
  deletingProjectIds,
  deletingConversationIds,
  conversationDeliveryLeases,
  agentDeliveryLeases,
  agentMessageCapabilities,
  activeRuns,
  cachedModelOptions,
  capabilityOwnsAuthoritativeRun,
  recordCommunication,
  projectCommunicationToAgentAudit,
  publishCoordinationV3Changed,
  notifyScheduler: notifyScheduler,
  runAuthorization,
  resolveExplicitCollaborationIntents,
  logWarn: (meta, message) => app.log.warn(meta, message),
  reconcileRuntimeCommunicationProjections,
});

registerAgentRequestCommandRoutes(app, {
  store,
  assistantSpeaker: () => workspace.getPreferences().outputApps?.speakerAgentId,
  coordinationV3,
  agentMessageCapabilities,
  activeRuns,
  projectDeletionInProgress: projectId => deletingProjectIds.has(projectId),
  conversationDeletionInProgress: conversationId => deletingConversationIds.has(conversationId),
  agentDeletionInProgress: agentId => deletingAgentIds.has(agentId),
  conversationDeliveryLeases,
  agentDeliveryLeases,
  capabilityMatchesCleanupRun,
  runAuthorization,
  projectCommunicationArtifact,
  requestArtifactAccess,
  runtimeArtifactMetadata,
  stageCommunicationArtifact,
  removeRuntimeArtifactReservation: (projectId, artifactId) =>
    assets.removeRuntimeArtifactReservation(projectId, artifactId),
  recordCommunication,
  scheduleCommunicationReconciliation,
  projectCommunicationToAgentAudit,
  publishCoordinationV3Changed,
  notifyScheduler: notifyScheduler,
});

registerVoiceReplyRoutes(app, {liveSseClosures: context.liveSseClosures, pocketVoice: context.pocketVoice, store, coordinationV3, activeRuns, agentMessageCapabilities, capabilityOwnsAuthoritativeRun, publish,
  memoryPorts: {store, opts, unavailable: (projectId, agentId, conversationId) => deletingProjectIds.has(projectId) ||
    !!agentId && deletingAgentIds.has(agentId) || !!conversationId && deletingConversationIds.has(conversationId)},
});
registerAgentCommunicationRoutes(app, {
  assistantTaskStore: context.assistantTaskStore,
  store,
  coordinationV3,
  workspace,
  agentMessageCapabilities,
  activeRuns,
  projectDeletionInProgress: projectId => deletingProjectIds.has(projectId),
  conversationDeletionInProgress: conversationId => deletingConversationIds.has(conversationId),
  agentDeletionInProgress: agentId => deletingAgentIds.has(agentId),
  conversationDeliveryLeases,
  agentDeliveryLeases,
  capabilityOwnsAuthoritativeRun,
  runAuthorization,
  recordCommunication,
  projectBroadcastToAgentAudits,
  projectCommunicationToAgentAudit,
  resolveExplicitCollaborationIntents,
  appendBlockedMentionWarnings,
  communicationArtifactAccess,
  projectCommunicationArtifact,
  runtimeArtifactMetadata,
  stageCommunicationArtifact,
  removeRuntimeArtifactReservation: (projectId, artifactId) =>
    assets.removeRuntimeArtifactReservation(projectId, artifactId),
  publishCoordinationV3Changed,
  publishWorkspaceSince,
  notifyScheduler: notifyScheduler,
  reconcileRuntimeCommunicationProjections,
  resolveOperationalNotification,
  publish,
});

const {
  agentCanReadDocument,
  agentCanReadRuntimeArtifact,
  authoritativeCommunicationDocument,
  managedProjectArtifactAgreesWithRuntime,
} = createCommunicationDocumentAuthority(app, {
  store,
  coordinationV3,
  assets,
  communicationArtifactAccess,
  agentMessageCapabilities,
  activeRuns,
  capabilityOwnsAuthoritativeRun,
});
  return {
    appendBlockedMentionWarnings,
    appendCollaborationSystemNotice,
    notifyManagerOfChildFailure,
    projectBroadcastToAgentAudit,
    projectBroadcastToAgentAudits,
    projectCommunicationToAgentAudit,
    publish,
    resolveExplicitCollaborationIntents,
    subscribe,
    agentCanReadDocument,
    agentCanReadRuntimeArtifact,
    authoritativeCommunicationDocument,
    managedProjectArtifactAgreesWithRuntime,
  };
}
