import { loadAgentWorkInspector, loadProjectBrowserDialog, loadAgentBrowserDialog, loadWorkspaceReviewPane, loadWorkspaceFileView } from "../projectShellLoader";
import {isOutputAppPath} from '../api/productScope';
import { useEngineModelCatalogs } from "../hooks/useEngineModelCatalogs";
import { Alert, Box, Button, LinearProgress, useMediaQuery } from "@mui/material";
import { useTheme } from "@mui/material/styles";
import { useEventCallback } from "@mui/material/utils";
import type {
  AgentHealthDto,
  EngineDto,
  ProjectDto,
  ProjectEngineCapabilitiesDto,
  ResponseFileActivityDto,
  WorkspacePreferencesDto,
} from "@ponderosa/core";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { api } from "../api";
import { ApiRequestError } from "../api/types";
import { mergeAgentStatuses } from "../agents";
import { useAgent, useAgentHealth, useConversation, useConversations, useAgents, useRoutedAgent } from "../hooks/queries";
import { queryKeys } from "../queryKeys";
import { retainedDataFailure } from "../retainedData";
import { workspaceFileReturnFallback } from "../workspaceFileReturn";
import { enginesWithModelCatalog } from "../conversationEngine";
import { assertNeverRoute, nestedProjectRouteResources, routeToPath, type ProjectRoute } from "../routeRegistry";
import { routeReturnTarget, routeReturnLabel, type Route } from "../routing";
import { RecoverableLazyRoute } from "./RecoverableLazyRoute";
import { ConversationView } from "./ConversationView";
import type { ConversationHistorySnapshot } from "./useConversationHistory";
import { useProjectBrowser, type ProjectBrowserRequest } from "./ProjectBrowserContext";
import { WorkspaceErrorBoundary } from "./WorkspaceErrorBoundary";
import { useReportWorkspaceRead } from "./WorkspaceRefreshContext";
import {WorkspaceQueryError,WorkspaceQueryErrors} from "./WorkspaceQueryError";
import { resourceUnavailable, retryableWorkspaceReadFailure, workspaceRead } from "../workspaceAvailability";

const loadAgentDetail = () => import("./AgentDetail").then(module => ({ default: module.AgentDetail }));

type RemovableWorkspaceResourceRoute = Extract<
  Route,
  { kind: "agent" | "conversation" }
>;

export function ProjectShell({
  directConversation=false,
  conversationTitleControl,
  projectId,
  project,
  route,
  engines,
  preferences,
  onPreferences,
  navigate,
  browserRequest,
  browserOverlay,
  browserOverlayHost,
  onCloseBrowserOverlay,
  onBrowserRequestHandled,
  decisionReviewAction,
  onResourceDeleted,
  onCreate,
}: {
  directConversation?: boolean;
  conversationTitleControl?: ReactNode;
  projectId: string;
  project: ProjectDto;
  route: ProjectRoute;
  engines: EngineDto[];
  decisionReviewAction?: ReactNode;
  preferences: WorkspacePreferencesDto;
  onPreferences(patch: Partial<WorkspacePreferencesDto>): void;
  navigate(route: Route, options?: { replace?: boolean }): boolean | void;
  browserRequest?: ProjectBrowserRequest;
  browserOverlayHost?: HTMLElement | null;
  browserOverlay?: Extract<ProjectRoute, { kind: "browser" }>;
  onCloseBrowserOverlay?(): void;
  onBrowserRequestHandled?(requestId: number): void;
  onResourceDeleted?(route: RemovableWorkspaceResourceRoute): void;
  onCreate(
    kind: "chat" | "agent",
    context: {
      projectId: string;
      conversationId?: string;
      managerAgentId?: string;
      agentId?: string;
    },
  ): void;
}): JSX.Element {
  const projectBrowser = useProjectBrowser();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("md"));
  const queryClient = useQueryClient();
  // Keep already-loaded pages available while the Agent route replaces the transcript.
  const historySnapshot = useRef<ConversationHistorySnapshot>();

  const conversationsQuery = useConversations(projectId);
  const agentsQuery = useAgents(projectId);
  const { agentId: routeAgentId, conversationId: routeConversationId } = nestedProjectRouteResources(route);
  const routedAgentQuery = useRoutedAgent(routeAgentId);
  const exactAgent = routedAgentQuery.data?.agent;
  const routedAgent = (!routedAgentQuery.isError || retryableWorkspaceReadFailure(routedAgentQuery.error)) && exactAgent && exactAgent.id === routeAgentId && exactAgent.projectId === projectId &&
    (!routeConversationId || exactAgent.conversationId === routeConversationId) ? exactAgent : undefined;
  const healthQuery = useAgentHealth(projectId);
  const conversations = conversationsQuery.data ?? [];
  const agents = agentsQuery.data ?? [];
  const projectedHealth = healthQuery.data?.agents ?? [];
  const modelCatalogQuery = useEngineModelCatalogs(projectId, engines);
  const projectEngines = useMemo(
    () => enginesWithModelCatalog(engines, modelCatalogQuery.catalogs),
    [engines, modelCatalogQuery.catalogs],
  );
  const routedAgentHasLiveSession = route.kind === "agent" && Boolean(
    projectedHealth.find((agent) => agent.agentId === route.agentId)
      ?.providerSessionLive,
  );
  const capabilityAgent = routedAgentHasLiveSession ? routedAgent : undefined;
  const capabilityQueryKey = useMemo(
    () => route.kind === "agent" && capabilityAgent
      ? queryKeys.engines.capabilitySelection(
        projectId,
        capabilityAgent.id,
        capabilityAgent.activeEngine,
        capabilityAgent.model,
      )
      : queryKeys.engines.capabilities(projectId),
    [capabilityAgent, projectId, route.kind],
  );
  const capabilitiesQuery = useQuery({
    queryKey: capabilityQueryKey,
    queryFn: () => api.getEngineCapabilities(projectId, capabilityAgent ? {
      agentId: capabilityAgent.id,
      engineId: capabilityAgent.activeEngine,
      model: capabilityAgent.model,
    } : undefined),
    enabled: route.kind !== "agent" || Boolean(routedAgent && healthQuery.data),
    staleTime: 60_000,
  });
  // The review surface needs changed-file and Run detail for one Agent. Fetch
  // that Agent only while the route is open instead of hydrating every roster
  // member's full history from the Project shell.
  const reviewAgentQuery = useAgent(
    route.kind === "review" && routedAgent
      ? route.agentId
      : undefined,
  );
  const engineCapabilities = capabilitiesQuery.data ?? [] as ProjectEngineCapabilitiesDto[];
  const refreshCapabilities = useCallback(async (context?: { engineId?: string; model?: string; agentId?: string }) => {
    const discovered = await api.getEngineCapabilities(projectId, { ...context, refresh: true });
    queryClient.setQueryData(capabilityQueryKey, discovered);
    return discovered;
  }, [capabilityQueryKey, projectId, queryClient]);

  const statusByAgentId = useMemo(() => {
    return mergeAgentStatuses(agents, projectedHealth, new Map());
  }, [agents, projectedHealth]);
  const healthByAgentId = useMemo(
    () => new Map<string, AgentHealthDto>(projectedHealth.map((agent) => [agent.agentId, agent])),
    [projectedHealth],
  );

  const openNewSubagent = (managerAgentId: string) => {
    const manager = agents.find((agent) => agent.id === managerAgentId);
    onCreate("agent", {
      projectId,
      ...(manager?.conversationId
        ? { conversationId: manager.conversationId }
        : {}),
      managerAgentId,
    });
  };

  const chatReturn = route.kind === "agent" ? route.chatReturn : undefined;
  const getChatReturn = () => {
    const snapshot = historySnapshot.current;
    return route.kind === "conversation" && snapshot?.conversationId === route.conversationId
      ? { conversationId: snapshot.conversationId, view: snapshot.activeView }
      : chatReturn;
  };

  // Stable handlers let memoized messages survive health/notification refreshes.
  const openAgent = useEventCallback((agentId: string, view?: "technical" | "settings", technicalFocusId?: string) =>
    navigate({ kind: "agent", projectId, agentId, view, technicalFocusId, chatReturn: getChatReturn() }));

  const openVoiceReply = useEventCallback((agentId: string, focusMessageId?: string, voiceDraft?: { id: string; text: string }) =>
    navigate({ kind: "agent", projectId, agentId, view: "chat", focusMessageId, voiceDraft, chatReturn: getChatReturn() }));
  const openAgentReview = useEventCallback((agentId: string, executionId?: string) => {
    navigate({ kind: "review", projectId, agentId, ...(executionId ? { executionId } : {}), returnTo: routeToPath(route) });
  });

  const openAgentFileActivity = useEventCallback((agentId: string, file: ResponseFileActivityDto) => {
    if (file.executionId) {
      navigate({ kind: "review", projectId, agentId, path: file.path, executionId: file.executionId, returnTo: routeToPath(route) });
    } else if (file.artifactId) {
      navigate({ kind: "agent", projectId, agentId, chatReturn: getChatReturn(), focusTelemetry: { stream: "artifacts", id: file.artifactId } });
    } else {
      navigate({ kind: "review", projectId, agentId, path: file.path, executionId: file.executionId, returnTo: routeToPath(route) });
    }
  });

  const openProviderError = useEventCallback((agentId: string, runId: string, activityId?: string) => {
    if (activityId) navigate({ kind: "agent", projectId, agentId, chatReturn: getChatReturn(), focusTelemetry: { stream: "activity", id: activityId } });
    else openAgent(agentId, "technical", runId);
  });

  const openProjectArtifact = (agentId: string, artifactId: string) => {
    navigate({ kind: "agent", projectId, agentId, chatReturn: getChatReturn(), focusTelemetry: { stream: "artifacts", id: artifactId } });
  };

  const loading = conversationsQuery.isLoading || agentsQuery.isLoading;
  const conversationsFailure = retainedDataFailure(
    conversationsQuery.data !== undefined,
    conversationsQuery.isError,
  );
  const agentsFailure = retainedDataFailure(
    agentsQuery.data !== undefined,
    agentsQuery.isError,
  );
  const chatOutsideList = Boolean(routeConversationId && conversationsQuery.isSuccess &&
    !conversations.some(conversation => conversation.id === routeConversationId));
  // Active lists omit archives. Resolve direct Chat links with the same bounded
  // detail query the transcript uses, while preserving Project ownership.
  const archivedChatQuery = useConversation(route.kind === "conversation" && chatOutsideList ? route.conversationId : undefined, 100, false);
  const archivedChat = archivedChatQuery.data?.conversation;
  const canOpenArchivedChat = archivedChat?.projectId === projectId &&
    archivedChat.id === routeConversationId && Boolean(archivedChat.archivedAt);
  const routeResourceLoading =
    (Boolean(routeAgentId) && routedAgentQuery.isPending) ||
    (Boolean(routeConversationId) && conversationsQuery.isLoading) || archivedChatQuery.isLoading;
  const routeResourceError =
    Boolean(routeConversationId) && conversationsFailure === "initial";
  const routeResourceUnavailable =
    (Boolean(routeAgentId) && (resourceUnavailable(routedAgentQuery.error) || routedAgentQuery.isSuccess && !routedAgent)) ||
    (chatOutsideList && !canOpenArchivedChat);

  useReportWorkspaceRead(workspaceRead(`project:${project.id}`,"Chats",conversationsQuery));
  useReportWorkspaceRead(workspaceRead(`project:${project.id}`,"Agents",agentsQuery));


  if (routeResourceLoading) return <LinearProgress aria-label="Loading Requested Resource" />;
  if (routeAgentId && !routedAgent && routedAgentQuery.isError && !resourceUnavailable(routedAgentQuery.error)) {
    return <WorkspaceQueryError initial read={workspaceRead(`agent:${routeAgentId}`, "Agent", routedAgentQuery, false)} />;
  }
  if (routeResourceError) {
    return <WorkspaceQueryError initial read={workspaceRead(`project:${project.id}`, "Chats", conversationsQuery)} />;
  }
  if (archivedChatQuery.isError && !archivedChat &&
    !(archivedChatQuery.error instanceof ApiRequestError && archivedChatQuery.error.status === 404)) {
    return <WorkspaceQueryError initial read={workspaceRead(`chat:${routeConversationId}`, "Chat", archivedChatQuery)} />;
  }
  if (routeResourceUnavailable) {
    return <Box sx={{ p: 2 }}><Alert severity="warning" action={<Button onClick={() => navigate({ kind: "home" })}>Go Home</Button>}>This resource is unavailable in this Project.</Alert></Box>;
  }

  if (!routeAgentId && (conversationsFailure === "initial" || agentsFailure === "initial")) {
    return <WorkspaceQueryError initial read={workspaceRead(`project:${project.id}`,conversationsQuery.error?"Chats":"Agents",conversationsQuery.error?conversationsQuery:agentsQuery)}/>;
  }

  const renderBrowser = (browserRoute: Extract<ProjectRoute, { kind: "browser" }>, assistant = false) => {
    const browserAgent = browserRoute.agentId ? agents.find(agent => agent.id === browserRoute.agentId) : undefined;
    const backLabel = assistant ? "Back to Assistant chat" : browserRoute.conversationId ? "Back To Chat" : "Back To Agent";
    const onClose = assistant ? onCloseBrowserOverlay! : () => navigate(browserRoute.conversationId
      ? { kind: "conversation", projectId, conversationId: browserRoute.conversationId }
      : browserRoute.agentId ? { kind: "agent", projectId, agentId: browserRoute.agentId } : { kind: "home" });
    if (projectBrowser.managedBrowserOff) return <Box sx={{ p: 2 }}>
      <Alert severity="info" action={<Button onClick={onClose}>{backLabel}</Button>}>
        {projectBrowser.managedBrowserChecking ? "Checking Browser availability…" : "Ponderosa Browser is unavailable on this Engine."}
      </Alert>
    </Box>;
    return browserRoute.agentId && browserRoute.runId ? (
      <RecoverableLazyRoute key={`agent-browser:${browserRoute.agentId}:${browserRoute.runId}`} load={loadAgentBrowserDialog}
        componentProps={{ projectId, conversationId: browserRoute.conversationId ?? browserAgent?.conversationId,
          agentId: browserRoute.agentId, runId: browserRoute.runId, agentTitle: browserAgent?.title ?? "Agent",
          backLabel, assistant, onClose }} />
    ) : (
      <RecoverableLazyRoute key="project-browser" load={loadProjectBrowserDialog}
        componentProps={{ projectId, conversationId: browserRoute.conversationId ?? browserAgent?.conversationId,
          open: true, embedded: true, request: browserRequest, onRequestHandled: onBrowserRequestHandled,
          backLabel: assistant ? backLabel : "Back To Chats", assistant, onClose }} />
    );
  };

  let main: JSX.Element;
  if (route.kind === "conversation") {
    main = (
      <ConversationView
        titleControl={conversationTitleControl}
        key={route.conversationId}
        historySnapshot={historySnapshot}
        conversationId={route.conversationId}
        focusMessageId={route.focusMessageId}
        initialAction={route.initialAction}
        onInitialActionHandled={() => {
          const { initialAction, ...rest } = route;
          navigate(rest, { replace: true });
        }}
        initialView={route.urlDriven
          ? (route.view ?? route.channel ?? "main")
          : (route.view ?? route.channel)}
        onViewChange={view => navigate({
          kind: "conversation",
          projectId,
          conversationId: route.conversationId,
          ...(view === "main" ? {} : { view }),
        })}
        onClearMessageFocus={() => navigate({
          kind: "conversation",
          projectId,
          conversationId: route.conversationId,
          view: route.view ?? route.channel,
        }, { replace: true })}
        engines={projectEngines}
        engineCapabilities={engineCapabilities}
        onRefreshCapabilities={refreshCapabilities}
        statusByAgentId={statusByAgentId}
        healthByAgentId={healthByAgentId}
        projectAgents={agents}
        onOpenProject={() => navigate({ kind: "home" })}
        onOpenProjectBrowser={projectBrowser.managedBrowserOff ? undefined : () => projectBrowser.open()}
        onOpenAgent={openAgent}
        onOpenVoiceReply={openVoiceReply}
        onOpenProviderError={openProviderError}
        onAgentsDeleted={(agentIds) =>
          agentIds.forEach(agentId =>
            onResourceDeleted?.({ kind: "agent", projectId, agentId }),
          )}
        onOpenReview={openAgentReview}
        onOpenBrowser={projectBrowser.managedBrowserOff ? undefined : projectBrowser.openAgent}
        onOpenFileActivity={openAgentFileActivity}
        onNewAgent={(master, managerAgentId) => onCreate("agent", {
          projectId,
          conversationId: master.id,
          ...(managerAgentId ? { managerAgentId } : {}),
        })}
        preferences={preferences}
        onPreferences={onPreferences}
        onDeleted={() => {
          onResourceDeleted?.({ kind: "conversation", projectId, conversationId: route.conversationId });
        }}
      />
    );
  } else if (route.kind === "agent") {
    main = (
      <RecoverableLazyRoute
        key={route.agentId}
        load={loadAgentDetail}
        componentProps={{
          standalone: directConversation || isOutputAppPath(window.location.pathname),
          decisionReviewAction: decisionReviewAction,
          agentId: route.agentId,
          projectId: projectId,
          focusMessageId: route.focusMessageId,
          focusTelemetry: route.focusTelemetry,
          technicalFocusId: route.technicalFocusId,
          initialView: route.view ?? (route.urlDriven ? "chat" : undefined),
          onViewChange: (view) => navigate({ kind: "agent", projectId, agentId: route.agentId, view, chatReturn }, { replace: true }),
          onOpenTechnicalDetails: (technicalFocusId) => navigate({
          kind: "agent", projectId, agentId: route.agentId, view: "technical", chatReturn,
          ...(technicalFocusId ? { technicalFocusId } : {}),
        }),
          engines: projectEngines,
          modelCatalogLoading: modelCatalogQuery.isLoading,
          engineCapabilities: engineCapabilities,
          onRefreshCapabilities: refreshCapabilities,
          projectedStatus: statusByAgentId.get(route.agentId),
          projectedHealth: healthByAgentId.get(route.agentId),
          healthConfirmedAt: healthQuery.data?.generatedAt,
          statusLoading: healthQuery.data === undefined,
          statusByAgentId: statusByAgentId,
          healthByAgentId: healthByAgentId,
          agents: agents,
          conversations: conversations,
          onOpenProject: () => navigate({ kind: "home" }),
          onOpenAgent: openAgent,
          onOpenVoiceReply: openVoiceReply,
          voiceDraft: route.voiceDraft,
          onOpenAgentSettings: (agentId) =>
          openAgent(agentId, "settings"),
          onOpenCommunicationSource: (conversationId, communicationEventId, channel) => navigate({
          kind: "conversation",
          projectId,
          conversationId,
          focusMessageId: communicationEventId,
          ...(channel === "collaboration" ? { channel } : {}),
        }),
          onOpenMaster: (conversationId) => {
            if (chatReturn?.conversationId === conversationId) {
              navigate({ kind: "conversation", projectId, ...chatReturn }, { replace: true });
            } else {
              navigate({ kind: "conversation", projectId, conversationId });
            }
          },
          onOpenArtifact: (artifactId) => openProjectArtifact(route.agentId, artifactId),
          onOpenReview: (path, executionId) => navigate({ kind: "review", projectId, agentId: route.agentId, ...(path ? { path } : {}), ...(executionId ? { executionId } : {}), returnTo: routeToPath(route) }),
          onOpenBrowser: projectBrowser.managedBrowserOff ? undefined : (runId) => projectBrowser.openAgent?.(route.agentId, runId),
          onNewSubagent: openNewSubagent,
          onDeleted: (deletedAgentIds) =>
          deletedAgentIds.forEach(agentId =>
            onResourceDeleted?.({ kind: "agent", projectId, agentId }),
          ),
          onAgentsDeleted: (deletedAgentIds) =>
          deletedAgentIds.forEach(agentId =>
            onResourceDeleted?.({ kind: "agent", projectId, agentId }),
          )
        }}
      />
    );
} else if (route.kind === "browser") {
    main = renderBrowser(route);
  } else if (route.kind === "review") {
    const detail = reviewAgentQuery.data;
    const running = Boolean(detail?.runs?.some((run) => run.status === "running" || run.status === "compacting"));
    main = <RecoverableLazyRoute key="review" load={loadWorkspaceReviewPane} componentProps={{projectRoot: project.hostPath,
agentId: route.agentId,
files: detail?.changedFiles ?? [],
running: running,
initialPath: route.path,
executionId: route.executionId,
backLabel: routeReturnLabel(routeReturnTarget(route.returnTo, { kind: "agent", projectId, agentId: route.agentId })),
onBack: () => navigate(routeReturnTarget(route.returnTo, { kind: "agent", projectId, agentId: route.agentId }))}} />;
  } else if (route.kind === "workspaceFile") {
    const fallback = workspaceFileReturnFallback(route, agents, conversations);
    const returnTarget = routeReturnTarget(route.returnTo, fallback);
    main = <RecoverableLazyRoute key="workspace-file" load={loadWorkspaceFileView} componentProps={{projectId: projectId,
path: route.path,
agentId: route.agentId,
conversationId: route.conversationId,
backLabel: routeReturnLabel(returnTarget),
onBack: () => navigate(returnTarget)}} />;
  } else if (route.kind === "projectWork") {
    main = <RecoverableLazyRoute key={"work-inspector:" + (`${projectId}:${route.conversationId ?? ""}:${route.focusId ?? ""}`)} load={loadAgentWorkInspector} componentProps={{open: true,
projectId: projectId,
conversationId: route.conversationId,
focus: route.focusId ? { id: route.focusId } : undefined,
backLabel: route.conversationId ? "Back To Chat" : "Back To Chats",
onClose: () => navigate(route.conversationId ? { kind: "conversation", projectId, conversationId: route.conversationId } : { kind: "home" })}} />;
  } else {
    main = assertNeverRoute(route);
  }


  const view = (
    <Box sx={{position: "relative", height: "100%", minHeight: 0, minWidth: 0}}>
      <Box aria-hidden={browserOverlay ? true : undefined} sx={{height: "100%", minHeight: 0, visibility: browserOverlay ? "hidden" : "visible"}}>
        <WorkspaceErrorBoundary resetKey={routeToPath(route)} title="This Project view could not be displayed.">{main}</WorkspaceErrorBoundary>
      </Box>
      {browserOverlay && browserOverlayHost && createPortal(renderBrowser(browserOverlay, true), browserOverlayHost)}
    </Box>
  );

  // Workspace navigation is owned by App on every viewport. Mobile opens the
  // same project hierarchy in an AppBar drawer, so the former per-project list
  // and its title/engine chat-creation form must never become a second flow.
  if (isMobile) {
    return (
      <Box sx={{ width: "100%", maxWidth: "100%", height: "100%", maxHeight: "100%", minHeight: 0, minWidth: 0, overflow: "hidden", display: "grid", gridTemplateRows: "auto auto minmax(0, 1fr)" }}>
        {loading ? <LinearProgress /> : <Box />}
        <Box><WorkspaceQueryErrors reads={[workspaceRead(`project:${project.id}`,"Chats",conversationsQuery),workspaceRead(`project:${project.id}`,"Agents",agentsQuery)]}/></Box>
        <Box sx={{ height: "100%", minHeight: 0, minWidth: 0, display: "grid", gridTemplateRows: "minmax(0, 1fr)" }}>{view}</Box>
      </Box>
    );
  }

  return (
    <Box sx={{ width: "100%", maxWidth: "100%", height: "100%", maxHeight: "100%", minHeight: 0, minWidth: 0, overflow: "hidden", display: "grid", gridTemplateRows: "auto minmax(0, 1fr)" }}>
      <Box><WorkspaceQueryErrors reads={[workspaceRead(`project:${project.id}`,"Chats",conversationsQuery),workspaceRead(`project:${project.id}`,"Agents",agentsQuery)]}/></Box>
      <Box component="section" aria-label="Project Workspace" sx={{ height: "100%", minHeight: 0, minWidth: 0, display: "grid", gridTemplateRows: "minmax(0, 1fr)", bgcolor: "background.default" }}>{view}</Box>
    </Box>
  );
}
