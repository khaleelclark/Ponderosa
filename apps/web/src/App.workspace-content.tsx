import {WorkspaceQueryError,WorkspaceQueryErrors} from "./components/WorkspaceQueryError";
import type {WorkspaceReadIssue} from "./workspaceAvailability";
import {useInitializeAssistant} from './components/AssistantEntry';
import {AssistantSurface} from './AssistantSurface';
import {useConversation} from './hooks/queries';
import {ApiRequestError} from './api/types';
import { useEffect } from "react";
import { loadProjectShell } from "./projectShellLoader";
import { Alert, Box, Button } from "@mui/material";
import { LoadingState } from "./components/LoadingState";
import { MobileNavigationButton } from "./components/MobileNavigationContext";
import type {
  EngineDto,
  ProjectDto,
  WorkspaceNotificationDto,
  WorkspaceNotificationPageDto,
  WorkspacePreferencesDto,
} from "@ponderosa/core";
import type { ProjectBrowserRequest } from "./components/ProjectBrowserContext";
import { RecoverableLazyRoute } from "./components/RecoverableLazyRoute";
import { routeReturnLabel, routeReturnTarget, type Route } from "./routing";
import {
  assertNeverRoute,
  isProjectRoute,
  routeWaitsForWorkspacePreferences,
} from "./routeRegistry";
import type { ColorMode } from "./theme";

type RemovableWorkspaceResourceRoute = Extract<
  Route,
  { kind: "agent" | "conversation" }
>;

const loadInboxView = () => import("./components/InboxView").then(module => ({ default: module.InboxView }));
const loadManageChatsWorkspace = () => import("./components/ManageChatsWorkspace").then(module => ({ default: module.ManageChatsWorkspace }));
const loadManageAgentsWorkspace = () => import("./components/WorkspaceResourceViews").then(module => ({ default: module.AllAgentsWorkspace }));
const loadHomeView = () => import("./components/HomeView").then(module => ({ default: module.HomeView }));
const loadCreateWorkspace = () => import("./components/CreateWorkspace").then(module => ({ default: module.CreateWorkspace }));
const workspaceSettingsViews = () => import("./components/WorkspaceSettingsView");
const loadWorkspaceSettingsView = () => workspaceSettingsViews().then(module => ({ default: module.WorkspaceSettingsView }));

interface WorkspaceRouteOutletProps {
  route: Route;
  selectedProjectId?: string;
  projectResolution?: "loading" | "missing" | "unavailable";
  onRetryProject(): void;
  projects: ProjectDto[];
  projectsLoaded: boolean;
  engines: EngineDto[];
  enginesLoaded: boolean;
  notifications: WorkspaceNotificationDto[];
  notificationCounts?: Pick<WorkspaceNotificationPageDto, "openActionCount">;
  notificationsLoadFailed?: boolean;
  preferences: WorkspacePreferencesDto;
  preferencesLoaded: boolean;
  colorMode: ColorMode;
  projectBrowserRequest?: ProjectBrowserRequest;
  workspaceReads?:WorkspaceReadIssue[];
  loadError: boolean;
  loadErrorDetails?: string;
  refreshError: boolean;
  refreshErrorDetails?: string;
  onRetryLoad(): void;
  onNavigate(route: Route, options?: {replace?: boolean}): boolean | void;
  onPreferences(patch: Partial<WorkspacePreferencesDto>): void;
  onSavePreferences(
    patch: Partial<WorkspacePreferencesDto>,
  ): Promise<WorkspacePreferencesDto>;
  onCreate(
    kind: "chat" | "agent",
    context?: {
      projectId?: string;
      conversationId?: string;
      managerAgentId?: string;
    },
  ): void;
  onCancelCreate(): void;
  onOpenInbox(): void;
  onBrowserRequestHandled(requestId: number): void;
  onResourceDeleted(route: RemovableWorkspaceResourceRoute): void;
  onToggleColorMode(): void;
  onOpenAssistantNavigation(): void;
}

export function WorkspaceRouteOutlet({
  route,
  selectedProjectId,
  projectResolution,
  onRetryProject,
  projects,
  projectsLoaded,
  engines,
  enginesLoaded,
  notifications,
  notificationCounts,
  notificationsLoadFailed,
  preferences,
  preferencesLoaded,
  colorMode,
  projectBrowserRequest,
  workspaceReads=[],
  loadError,
  loadErrorDetails,
  onRetryLoad,
  onNavigate,
  onPreferences,
  onSavePreferences,
  onCreate,
  onOpenInbox,
  onCancelCreate,
  onBrowserRequestHandled,
  onResourceDeleted,
  onToggleColorMode,
  onOpenAssistantNavigation,
}: WorkspaceRouteOutletProps): JSX.Element {
  useInitializeAssistant();
  const openingChat=useConversation(route.kind==="conversation"?route.conversationId:undefined,100,false);
  const chatRetrying=!openingChat.data&&openingChat.isFetching&&openingChat.failureReason instanceof ApiRequestError&&openingChat.failureReason.status===429;
  // Fetch the existing route chunk while its Project metadata resolves. The
  // route boundary still owns its loading, failure and explicit retry states.
  const projectRoute = isProjectRoute(route);
  useEffect(() => {
    if (projectRoute) void loadProjectShell().catch(() => {});
  }, [projectRoute]);
  return (
    <Box
      sx={{
        height: "100%",
        maxHeight: "100%",
        minHeight: 0,
        minWidth: 0,
        display: "flex", flexDirection:"column",
      }}
    >
      <WorkspaceQueryErrors reads={workspaceReads} reportOnly={loadError&&route.kind!=="assistant"}/>
      {chatRetrying&&<Alert severity="info" role="status">Chat loading is temporarily limited. Retrying shortly.</Alert>}
      <Box sx={{ flex:1,minHeight: 0, minWidth: 0, display: "flex", flexDirection:"column" }}>
      <Box sx={{flex:1,minHeight:0,display:"grid"}}>
      {loadError && route.kind!=="assistant" ? (
        <Box sx={{ p: 2 }}>
          <MobileNavigationButton />
          {workspaceReads.some(read=>read.error)?<WorkspaceQueryError initial read={workspaceReads.find(read=>read.error)!}/>:<Alert severity="error" action={<Button onClick={onRetryLoad}>Retry</Button>}>Ponderosa could not load its workspace data. {loadErrorDetails}</Alert>}

        </Box>
      ) : routeWaitsForWorkspacePreferences(route, preferencesLoaded) ? (
        <LoadingState resource="settings" variant="route" />
      ) : route.kind === "create" ? (
        <RecoverableLazyRoute
          key={[
            "create",
            route.resource,
            route.projectId ?? "",
            route.conversationId ?? "",
            route.managerAgentId ?? "",
            route.creationKey ?? "",
          ].join(":")}
          load={loadCreateWorkspace}
          componentProps={{ route, projects, projectsLoaded, engines, enginesLoaded, preferences, onCancel: onCancelCreate, onNavigate }}
        />
      ) : route.kind === "home" ? (
        <RecoverableLazyRoute key="home" load={loadHomeView} componentProps={{ projects, projectsLoaded, engines, enginesLoaded, notifications, notificationCounts, notificationsLoadFailed, onNavigate, onCreateProject: () => onCreate("chat"), onOpenInbox }} />
      ) : route.kind === "inbox" ? (
        <RecoverableLazyRoute
          key="inbox"
          load={loadInboxView}
          componentProps={{ onNavigate, notifications }}
        />
      ) : route.kind === "manageChats" ? (
        <RecoverableLazyRoute
          key="manage-chats"
          load={loadManageChatsWorkspace}
          componentProps={{ onNavigate }}
        />
      ) : route.kind === "assistant" ? (
        <AssistantSurface colorMode={colorMode} returnTo={route.returnTo} onOpenNavigation={onOpenAssistantNavigation} onToggleColorMode={onToggleColorMode} onOpenProviderSettings={() => onNavigate({kind:"settings",section:"providers"})}/>
      ) : route.kind === "manageAgents" ? (
        <RecoverableLazyRoute
          key="manage-agents"
          load={loadManageAgentsWorkspace}
          componentProps={{
            projects,
            engines,
            preferences,
            onPreferences,
            onNavigate,
            managementMode: true,
            onCreate: (
              projectId?: string,
              managerAgentId?: string,
              conversationId?: string,
            ) => onCreate("agent", { projectId, managerAgentId, conversationId }),
            onAgentsDeleted: () => undefined,
          }}
        />
      ) : route.kind === "settings" ? (
        <RecoverableLazyRoute
          key="settings"
          load={loadWorkspaceSettingsView}
          componentProps={{
            preferences,
            engines,
            projects,
            colorMode,
            onToggleColorMode,
            onPreferences,
            onSavePreferences,
            section: route.section,
            onReturn: () => onNavigate(routeReturnTarget(route.returnTo, { kind: "home" })),
            returnLabel: routeReturnLabel(routeReturnTarget(route.returnTo, { kind: "home" })),
          }}
        />
      ) : route.kind === "usage" ? (
        <RecoverableLazyRoute
          key="usage"
          load={loadWorkspaceSettingsView}
          componentProps={{
            preferences,
            engines,
            projects,
            colorMode,
            onToggleColorMode,
            onPreferences,
            onSavePreferences,
            section: "activity",
            activityProjectId: route.projectId,
          }}
        />
      ) : isProjectRoute(route) ? (
        selectedProjectId ? (
          <RecoverableLazyRoute
            key={`project:${selectedProjectId}`}
            load={loadProjectShell}
            componentProps={{
              projectId: selectedProjectId,
              project: projects.find(project => project.id === selectedProjectId)!,
              route,
              engines,
              preferences,
              onPreferences,
              decisionReviewAction: <Button variant="text" color="inherit" size="small" onClick={onOpenInbox}>View Decision</Button>,
              navigate: onNavigate,
              browserRequest: projectBrowserRequest,
              onBrowserRequestHandled,
              onResourceDeleted,
              onCreate: (kind, context) => onCreate(kind, context),
            }}
          />
        ) : projectResolution === "loading" ? (
          <LoadingState resource="Chat workspace" variant="route" />
        ) : projectResolution === "missing" ? (
          <Box sx={{ p: 3 }}>
            <Alert
              severity="warning"
              action={
                <Button color="inherit" variant="text" onClick={() => onNavigate({ kind: "home" })}>
                  Go Home
                </Button>
              }
            >
              This Chat workspace could not be found. It may have been deleted.
            </Alert>
          </Box>
        ) : (
          <Box sx={{ p: 3 }}>
            <Alert
              severity="error"
              action={<Button onClick={onRetryProject}>Retry</Button>}
            >
              This Chat workspace is temporarily unavailable. Your URL has been
              preserved.
            </Alert>
          </Box>
        )
      ) : (
        assertNeverRoute(route)
      )}
      </Box>
      </Box>
    </Box>
  );
}
