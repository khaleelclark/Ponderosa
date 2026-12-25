import {availabilityFailure,distinctDiagnostics,workspaceRead} from "./workspaceAvailability";
import { restoreOverlayFocus } from "./overlayFocus";
import { PreferenceSaveFeedback, preferenceSaveReporter } from "./preferenceSaveFeedback";
import {useWorkspaceFont} from "./hooks/useWorkspaceFont";
import {isBranchesPath,productApiPath} from "./api/productScope.js";
import { stopSpeech } from "./components/speech/speechCoordinator";
import {
  Box,
  useMediaQuery,
  useTheme,
} from "@mui/material";
import type { ConversationDto } from "@ponderosa/core";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { createClientId } from "./clientId";
import { ApiRequestError } from "./api/types";
import {useWorkspaceSidebarNavigation} from "./components/useWorkspaceSidebarState";
import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { WorkspaceErrorBoundary } from "./components/WorkspaceErrorBoundary";
import { WorkspaceConnectionNotice } from "./components/WorkspaceConnectionNotice";
import { WorkspaceRefreshProvider } from "./components/WorkspaceRefreshContext";
import { WorkspaceConnectionProvider } from "./components/WorkspaceConnectionContext";
import {
  GlobalChatSearch,
  isGlobalSearchShortcut,
  routeForGlobalSearchSelection,
} from "./components/GlobalChatSearch";
import { NotificationPanel } from "./components/NotificationPanel";
import {
  ContextualCreateDialog,
  type CreationRequest,
} from "./components/CreateWorkspace";
import {
  SidebarConversationDialogs,
  type SidebarConversationAction,
} from "./components/WorkspaceDialogs";
import {
  useEngines,
  useAgent,
  useNotifications,
  useProjects,
  useRoutedProject,
  useWorkspacePreferences,
} from "./hooks/queries";
import { reconcileDeletedProjectClientState, useWorkspaceStream } from "./hooks/useWorkspaceStream";
import {
  parseRoute,
  routeProjectId,
  useRoute,
  type Route,
} from "./routing";
import { isProjectRoute, routeToPath } from "./routeRegistry";
import type { ColorMode } from "./theme";
import {
  reconcileDisplayedPushNotifications,
  inspectWebPush,
  subscribeWebPushChanges,
  syncWebPush,
} from "./pushNotifications";
import {
  consumeProjectBrowserRequest,
  ProjectBrowserContext,
  useManagedBrowserOff,
  type ProjectBrowserRequest,
} from "./components/ProjectBrowserContext";
import { BrowserWorkspaceHost } from "./components/browser/BrowserWorkspaceHost";
import { recheckProvider } from "./providerAuthRefresh";
import { changedWorkspaceDirectoryKinds } from "./resourcePreferences";
import {
  WORKSPACE_SIDEBAR_STORAGE_KEY,
  restoreWorkspaceSidebarState,
  serializeWorkspaceSidebarState,
} from "./workspaceSidebarState";
import { queryKeys } from "./queryKeys";
import { prefetchConversationWorkspace } from "./conversationWorkspacePrefetch";
import { MobileWorkspaceDrawer } from "./App.mobile";
import { WorkspaceRouteOutlet } from "./App.workspace-content";
import {
  markWorkspaceResourceUsed,
  workspaceResourceFromRoute,
} from "./workspaceRecency";
import { MobileNavigationProvider } from "./components/MobileNavigationContext";
import {
  notificationsForAvailableProjects,
} from "./attention";
import { useAppViewport } from "./hooks/useAppViewport";
import {
  activeNotificationViewForRoute,
} from "./notificationActiveView";
import { ChatCreationRecovery } from "./components/ChatCreationRecovery";
import { PrimaryHeaderActionsProvider } from "./components/PrimaryHeaderActions";
import { useMutationNotification } from "./components/MutationNotifications";
import { WorkspacePreferencesWriter } from "./workspacePreferencesWriter";
import { retainedDataFailure } from "./retainedData";
import { useReloadBlocker } from "./reloadSafety";

const PUSH_CLEANUP_RETRY_INITIAL_MS = 1_000;
const PUSH_CLEANUP_RETRY_MAX_MS = 30_000;

function routeDocumentTitle(route: Route): string {
  switch (route.kind) {
    case "home": return "Home";
    case "create": return route.resource === "chat" ? "New Chat" : "New Agent";
    case "inbox": return "Inbox";
    case "assistant": return "Assistant";
    case "manageChats": return "Manage Chats";
    case "manageAgents": return "Manage Agents";
    case "settings": return "Settings";
    case "usage": return "Provider Activity";
    case "workspaceFile": return "File";
    case "projectWork": return "Agent Work";
    case "browser": return "Browser";
    case "conversation": return "chat";
    case "agent": return "Agent";
    case "review": return "Review";
  }
}

export default function App({
  colorMode,
  onToggleColorMode,
}: {
  colorMode: ColorMode;
  onToggleColorMode(): void;
}): JSX.Element {
  useAppViewport();
  const activeMutations = useIsMutating();
  useReloadBlocker("canonical-mutation", activeMutations > 0);
  const queryClient = useQueryClient();
  const notify = useMutationNotification();
  const preferencesWriter = useRef<WorkspacePreferencesWriter>();
  preferencesWriter.current ??= new WorkspacePreferencesWriter({
    read: () => queryClient.getQueryData(queryKeys.workspacePreferences.all),
    publish: value => queryClient.setQueryData(queryKeys.workspacePreferences.all, value),
    write: patch => api.updateWorkspacePreferences(patch),
    refresh: () => api.getWorkspacePreferences(),
    onSuccess: (previous, value, patch) => {
      for (const kind of changedWorkspaceDirectoryKinds(previous, value)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceDirectory.kind(kind) });
      }
      if (patch.starredResourceIds !== undefined || patch.starredProjectIds !== undefined) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceResourceRecency.all });
      }
      if (patch.claudeModelOptions !== undefined) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.engines.all });
        void queryClient.invalidateQueries({ queryKey: ["engine-models"] });
      }
    },
  });
  const { route, navigate } = useRoute();
  const sidebarNavigation=useWorkspaceSidebarNavigation(route,true);
  const routedConversationId = route.kind === "conversation" ? route.conversationId : undefined;
  const routedProjectId = routeProjectId(route);
  // Overlap the existing Chat and membership reads with Project metadata.
  // ProjectShell still owns its membership, unavailable and error gates.
  useEffect(() => {
    if (routedConversationId) void prefetchConversationWorkspace(queryClient, routedConversationId, routedProjectId);
  }, [queryClient, routedConversationId, routedProjectId]);
  const [pageVisible, setPageVisible] = useState(
    () => document.visibilityState === "visible",
  );
  const activeNotificationView = useMemo(
    () => activeNotificationViewForRoute(route, pageVisible),
    [route, pageVisible],
  );

  useEffect(() => {
    const updateVisibility = () => setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  useEffect(() => {
    const publish = () => navigator.serviceWorker?.controller?.postMessage({
      type: "ponderosa:active-notification-view",
      view: activeNotificationView ?? null,
    });
    publish();
    navigator.serviceWorker?.addEventListener("controllerchange", publish);
    return () => navigator.serviceWorker?.removeEventListener("controllerchange", publish);
  }, [activeNotificationView]);
  const routeRef = useRef(route);
  routeRef.current = route;
  const [creationRequest, setCreationRequest] = useState<CreationRequest>();
  const reconcileDeletedProject = (
    projectId: string,
    at = new Date().toISOString(),
  ) => {
    reconcileDeletedProjectClientState(queryClient, projectId, at);
    if (routeProjectId(routeRef.current) === projectId) {
      setCreationRequest(current => current?.projectId === projectId ? undefined : current);
      navigate({ kind: "home" }, { replace: true });
    }
  };
  const assistantRoute = route.kind === "assistant";
  const workspaceConnection = useWorkspaceStream({
    // The embedded Assistant owns the live Branches feed while this route is open.
    paused: assistantRoute,
    onProjectDeleted: reconcileDeletedProject,
    onConversationDeleted: (projectId, conversationId) => {
      const current = routeRef.current;
      if (current.kind === "conversation" && current.projectId === projectId && current.conversationId === conversationId) {
        navigate({ kind: "home" }, { replace: true });
      }
    },
    projectPreferences: value => preferencesWriter.current!.projectCanonical(value),
  });
  const [sidebarPresentation, setSidebarPresentation] = useState(() => {
    try {
      return restoreWorkspaceSidebarState(
        window.localStorage.getItem(WORKSPACE_SIDEBAR_STORAGE_KEY),
      );
    } catch {
      return restoreWorkspaceSidebarState(null);
    }
  });
  const projectsQuery = useProjects();
  const routedAgentQuery = useAgent(route.kind === "agent" ? route.agentId : undefined);
  const projectPage = projectsQuery.data ?? [];
  const routedProjectQuery = useRoutedProject(routedProjectId, {
    enabled: !projectPage.some(project => project.id === routedProjectId),
    retry: false,
  });
  const enginesQuery = useEngines();
  const preferencesQuery = useWorkspacePreferences(preferencesWriter.current);
  const managedBrowserChecking = !preferencesQuery.data && !preferencesQuery.isError;
  const policyOff = useManagedBrowserOff(preferencesQuery.data?.managedBrowserEnabled);
  const managedBrowserOff = !preferencesQuery.data || policyOff;
  const notificationsQuery = useNotifications(assistantRoute ? 15_000 : false);
  const triggerPushCleanup = useRef<() => void>(() => undefined);
  const projectOrder = preferencesQuery.data?.projectOrder ?? [];
  const projects = [
    ...projectPage,
    ...(routedProjectQuery.data &&
    !projectPage.some(project => project.id === routedProjectQuery.data.id)
      ? [routedProjectQuery.data]
      : []),
  ].sort((a, b) => {
    if (preferencesQuery.data?.projectSort === "alphabetical")
      return a.label.localeCompare(b.label);
    if (preferencesQuery.data?.projectSort === "custom") {
      const ai = projectOrder.indexOf(a.id);
      const bi = projectOrder.indexOf(b.id);
      if (ai >= 0 || bi >= 0)
        return (
          (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) -
          (bi < 0 ? Number.MAX_SAFE_INTEGER : bi)
        );
    }
    return (
      (b.lastUsedAt ?? b.createdAt).localeCompare(
        a.lastUsedAt ?? a.createdAt,
      ) || a.id.localeCompare(b.id)
    );
  });
  useEffect(() => {
    // Conversation and Agent views own their resolved entity titles. Skipping
    // them here prevents a later Project-list refresh from restoring a generic
    // "chat" or "Agent" title over the resolved title.
    if (route.kind === "conversation" || route.kind === "agent" || route.kind === "assistant") return;
    document.title = `${routeDocumentTitle(route)} · Ponderosa`;
  }, [route]);
  useEffect(() => {
    // New Chat suppresses composer autofocus on narrow/coarse devices to avoid
    // opening the software keyboard. Give that route a real focus destination.
    // Desktop creation views continue to focus their editable field themselves.
    if (route.kind === "create" &&
        (route.resource !== "chat" ||
          !window.matchMedia("(pointer: coarse), (max-width: 899.95px)").matches)) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById("main-content")?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [route]);
  const presentedNotifications = useMemo(
    () => projectsQuery.isSuccess
      ? notificationsForAvailableProjects(
          notificationsQuery.data?.items ?? [],
          new Set((projectsQuery.data ?? []).map(project => project.id)),
        )
      : notificationsQuery.data?.items ?? [],
    [notificationsQuery.data, projectsQuery.data, projectsQuery.isSuccess],
  );
  const engines = enginesQuery.data ?? [];
  const providerEngines = useRef(engines);
  providerEngines.current = engines;
  const providerRecheckAt = useRef(new Map<string, number>());
  const providerRecheckInFlight = useRef(new Set<string>());
  const theme = useTheme();
  const mobileWorkspace = useMediaQuery(theme.breakpoints.down("md"));
  const [desktopNavigationMounted, setDesktopNavigationMounted] = useState(!mobileWorkspace);
  useEffect(() => {
    if (!mobileWorkspace) setDesktopNavigationMounted(true);
  }, [mobileWorkspace]);

  const [notificationPanelOpen, setNotificationPanelOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [globalSearchInitial, setGlobalSearchInitial] = useState<{ query: string; scope: "chats" }>();
  const overlayReturnFocus = useRef<HTMLElement>();
  const mobileNavReturnFocus = useRef<HTMLElement>();
  const [sidebarConversationAction, setSidebarConversationAction] =
    useState<SidebarConversationAction>();
  const [projectBrowserRequest, setProjectBrowserRequest] =
    useState<ProjectBrowserRequest>();
  const projectBrowserRequestId = useRef(0);
  const [browserPanelProjectId, setBrowserPanelProjectId] = useState<string>();
  const [browserPanelConversationId, setBrowserPanelConversationId] = useState<string>();
  const [browserDockWidth, setBrowserDockWidth] = useState(0);
  const [browserPanelAgent, setBrowserPanelAgent] = useState<{ id: string; runId: string }>();
  const rememberOverlayTrigger = () => {
    overlayReturnFocus.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : undefined;
  };
  const restoreOverlayTrigger = () => {
    const previous = overlayReturnFocus.current;
    overlayReturnFocus.current = undefined;
    restoreOverlayFocus(previous);
  };
  const openGlobalSearch = (initial?: { query: string; scope: "chats" }) => {
    rememberOverlayTrigger();
    setGlobalSearchInitial(initial);
    setGlobalSearchOpen(true);
  };
  const closeGlobalSearch = () => {
    setGlobalSearchOpen(false);
  };
  const openNotifications = () => {
    rememberOverlayTrigger();
    setNotificationPanelOpen(true);
  };
  const closeNotifications = () => {
    setNotificationPanelOpen(false);
    restoreOverlayTrigger();
  };
  const setMobileNavigationOpen = (open: boolean, opener?: HTMLElement) => {
    if (open) mobileNavReturnFocus.current = opener;
    setMobileNavOpen(open);
  };
  const restoreMobileNavigationTrigger = () => {
    const opener = mobileNavReturnFocus.current;
    mobileNavReturnFocus.current = undefined;
    restoreOverlayFocus(opener);
  };
  useEffect(() => {
    if (mobileWorkspace || !mobileNavOpen) return;
    setMobileNavOpen(false);
  }, [mobileWorkspace]);
  useEffect(() => {
    let stopped = false;

    const recheckUnavailableProviders = () => {
      if (stopped || document.visibilityState !== "visible") return;
      const now = Date.now();
      for (const engine of providerEngines.current) {
        if (
          engine.enabled === false || engine.installed === false ||
          (engine.authentication === "authenticated" && engine.intakeReady && engine.reachability === "reachable") ||
          providerRecheckInFlight.current.has(engine.id) ||
          now - (providerRecheckAt.current.get(engine.id) ?? 0) < 4_000
        ) {
          continue;
        }
        providerRecheckAt.current.set(engine.id, now);
        providerRecheckInFlight.current.add(engine.id);
        void recheckProvider(queryClient, engine.id)
          .catch(() => {
            // Provider settings keep the explicit retry and error surface.
          })
          .finally(() => {
            providerRecheckInFlight.current.delete(engine.id);
          });
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") recheckUnavailableProviders();
    };

    window.addEventListener("focus", recheckUnavailableProviders);
    document.addEventListener("visibilitychange", onVisible);
    recheckUnavailableProviders();
    return () => {
      stopped = true;
      window.removeEventListener("focus", recheckUnavailableProviders);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [engines, queryClient]);
  useEffect(() => {
    try {
      window.localStorage.setItem(
        WORKSPACE_SIDEBAR_STORAGE_KEY,
        serializeWorkspaceSidebarState(sidebarPresentation),
      );
    } catch {
      /* Device-local presentation can remain in memory when storage is unavailable. */
    }
  }, [sidebarPresentation]);


  useEffect(() => {
    let stopped = false;
    let reconciliationInFlight = false;
    let reconciliationRequested = false;
    let retryTimer: number | undefined;
    let retryDelay = PUSH_CLEANUP_RETRY_INITIAL_MS;
    const reconcile = () => {
      if (stopped) return;
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      if (reconciliationInFlight) {
        reconciliationRequested = true;
        return;
      }
      reconciliationInFlight = true;
      reconciliationRequested = false;
      void reconcileDisplayedPushNotifications()
        .catch(() => false)
        .then((succeeded) => {
          reconciliationInFlight = false;
          if (stopped) return;
          if (succeeded) {
            retryDelay = PUSH_CLEANUP_RETRY_INITIAL_MS;
            if (reconciliationRequested) queueMicrotask(reconcile);
            return;
          }
          const delay = retryDelay;
          retryDelay = Math.min(retryDelay * 2, PUSH_CLEANUP_RETRY_MAX_MS);
          retryTimer = window.setTimeout(() => {
            retryTimer = undefined;
            reconcile();
          }, delay);
        });
    };
    triggerPushCleanup.current = reconcile;
    const refresh = () => {
      void inspectWebPush();
      reconcile();
    };
    if (
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      void syncWebPush(false).finally(() => {
        reconcile();
      });
    } else refresh();
    const unsubscribe = subscribeWebPushChanges(refresh);
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    navigator.serviceWorker?.addEventListener("controllerchange", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      if (triggerPushCleanup.current === reconcile) {
        triggerPushCleanup.current = () => undefined;
      }
      unsubscribe();
      navigator.serviceWorker?.removeEventListener("controllerchange", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  useEffect(() => {
    if (workspaceConnection.status === "live") triggerPushCleanup.current();
  }, [workspaceConnection.status]);

  useEffect(() => {
    if (notificationsQuery.data) triggerPushCleanup.current();
  }, [notificationsQuery.data]);

  const selectedProjectId =
    routedProjectId && projects.some(project => project.id === routedProjectId)
      ? routedProjectId
      : undefined;

  const projectResolution = !isProjectRoute(route) || selectedProjectId
    ? undefined
    : routedProjectQuery.isPending || projectsQuery.isPending
      ? "loading"
      : routedProjectQuery.error instanceof ApiRequestError &&
          routedProjectQuery.error.status === 404
        ? "missing"
        : "unavailable";


  const openSidebarConversationAction = (
    kind: "rename" | "delete",
    conversation: ConversationDto,
  ) => {
    setSidebarConversationAction({ kind, conversation });
  };

  const preferences = preferencesQuery.data ?? { revision: 0, projectSort: "last_used" as const, projectOrder: [], homeSort: "last_used" as const, homeOrder: [], chatSort: "last_used" as const, chatOrder: [], agentSort: "last_used" as const, agentOrder: [], starredResourceIds: [], starredProjectIds: [], sidebarCollapsed: false, sidebarWidth: 288, notifications: { directResponses: false, broadcasts: false }, fontFamily: "inter" as const, providerAvailability: {}, defaultUsageProvider: undefined as string | undefined, engineDefaults: {}, claudeModelOptions: [], globalInstructions: "", maxConcurrentAgentRuns: 8, contextRolloverEnabled: true, contextRolloverTokens: 150_000, contextRolloverWindowFraction: 0.7, onboardingCompletedAt: null, profile: { displayName: preferencesQuery.isError ? "Profile unavailable" : "Loading profile…", handle: "operator", avatarId: "default-user" }, updatedAt: new Date(0).toISOString() };
  const defaultUsageProvider = engines.some(engine =>
    engine.id === preferences.defaultUsageProvider &&
    engine.enabled !== false &&
    Boolean(engine.providerUsageCommand)
  )
    ? preferences.defaultUsageProvider
    : engines.find(engine =>
        engine.enabled !== false && Boolean(engine.providerUsageCommand)
      )?.id;
  const preferenceFeedback = useRef(new PreferenceSaveFeedback());
  const reportPreferenceSave = () => preferenceSaveReporter({notify,namespace:productApiPath("/api/workspace/preferences"),incident:createClientId("preference-feedback-")});
  const savePreferences = (patch: Partial<typeof preferences>) => {
    void preferenceFeedback.current.track(patch,
      preferencesWriter.current!.enqueueAndWait(patch), reportPreferenceSave(), true, preferences).catch(() => {});
  };
  const savePreferencesAndWait = (patch: Partial<typeof preferences>) =>
    preferenceFeedback.current.track(patch,
      preferencesWriter.current!.enqueueAndWait(patch), reportPreferenceSave(), false, preferences);
  useWorkspaceFont(preferences.fontFamily);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isGlobalSearchShortcut(event)) return;
      event.preventDefault();
      openGlobalSearch();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const recordWorkspaceRouteUse = (next: Route) => {
    const resource = workspaceResourceFromRoute(next);
    if (resource) {
      markWorkspaceResourceUsed(
        queryClient,
        resource.kind,
        resource.resourceId,
      );
    }
  };
  const navigateWorkspace = (next: Route, options?: {replace?: boolean}) => {
    if (!navigate(next, {replace: options?.replace ?? (route.kind === "create" && route.resource === "chat" && next.kind === "conversation")})) return false;
    stopSpeech();
    recordWorkspaceRouteUse(next);
    return true;
  };
  useEffect(() => {
    if (route.kind === "create" && route.resource === "chat" && !route.creationKey) {
      // Bind direct /create/chat entries to one durable intent before creation.
      navigate({ ...route, creationKey: createClientId("chat-") }, { replace: true });
    }
  }, [route, navigate]);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState !== "visible") stopSpeech(); };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [navigate]);
  const openCreationForm = (
    kind: "chat" | "agent",
    context?: {
      projectId?: string;
      conversationId?: string;
      managerAgentId?: string;
    },
  ) => {
    if (kind === "chat") {
      navigate({ kind: "create", resource: "chat", surface: "workspace", creationKey: createClientId("chat-") });
      return;
    }
    setCreationRequest({
      resource: kind,
      ...(context?.projectId ? { projectId: context.projectId } : {}),
      ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
      ...(context?.managerAgentId ? { managerAgentId: context.managerAgentId } : {}),
    });
  };
  useEffect(() => {
    if (!managedBrowserOff) return;
    setBrowserPanelProjectId(undefined);
    setProjectBrowserRequest(undefined);
    setBrowserDockWidth(0);
  }, [managedBrowserOff]);
  const openProjectBrowser = (url?: string) => {
    if (managedBrowserOff || !selectedProjectId) return;
    setBrowserPanelAgent(undefined);
    // Capture the initiating Chat once. Later navigation must not retarget an
    // open panel or discard a link opened from its Agent's detail view.
    setBrowserPanelConversationId(route.kind === "conversation" ? route.conversationId
      : route.kind === "agent" && routedAgentQuery.data?.agent.projectId === selectedProjectId
        ? routedAgentQuery.data.agent.conversationId
        : undefined);
    projectBrowserRequestId.current += 1;
    setProjectBrowserRequest({
      ...(url ? { url } : {}),
      requestId: projectBrowserRequestId.current,
    });
    setBrowserPanelProjectId(selectedProjectId);
  };
  useEffect(() => {
    const openNotificationRoute = (event: MessageEvent) => {
      if (
        event.data?.type !== "ponderosa:open-route" ||
        typeof event.data.url !== "string"
      )
        return;
      const target = new URL(event.data.url, window.location.origin);
      if (target.origin !== window.location.origin || isBranchesPath(target.pathname)) return;
      navigateWorkspace(parseRoute(target.pathname, target.search));
    };
    navigator.serviceWorker?.addEventListener("message", openNotificationRoute);
    return () =>
      navigator.serviceWorker?.removeEventListener(
        "message",
        openNotificationRoute,
      );
  }, [navigateWorkspace]);
  const cancelCreationWorkspace = () => {
    navigateWorkspace({ kind: "home" });
  };
  const removeWorkspaceView = (removedRoute: Extract<Route, { kind: "agent" | "conversation" }>) => {
    const current = routeRef.current;
    const removedCurrent = removedRoute.kind === "conversation"
      ? current.kind === "conversation" && current.projectId === removedRoute.projectId && current.conversationId === removedRoute.conversationId
      : current.kind === "agent" && current.projectId === removedRoute.projectId && current.agentId === removedRoute.agentId;
    if (!removedCurrent) return;
    navigateWorkspace({ kind: "home" });
  };
  const openSettings = () => {
    navigateWorkspace({ kind: "settings", section: "general" });
  };
  return (
    <WorkspaceRefreshProvider connection={workspaceConnection}>
    <ProjectBrowserContext.Provider
      value={{ projectId: selectedProjectId, managedBrowserOff, managedBrowserChecking, open: openProjectBrowser, openAgent: (id, runId) => {
        if (managedBrowserOff || !selectedProjectId) return;
        setProjectBrowserRequest(undefined);
        setBrowserPanelConversationId(undefined);
        setBrowserPanelAgent({ id, runId });
        setBrowserPanelProjectId(selectedProjectId);
      } }}
    >
      <MobileNavigationProvider
        desktopVisible={!mobileWorkspace && sidebarPresentation.collapsed}
        onOpen={opener => {
          if (mobileWorkspace) {
            setMobileNavigationOpen(true, opener);
            return;
          }
          setSidebarPresentation(current => ({ ...current, collapsed: false }));
          window.requestAnimationFrame(() => {
            document.querySelector<HTMLElement>('[aria-label="Collapse Sidebar"]')?.focus();
          });
        }}
      >
        <Box
        sx={{
          height: {
            xs: "var(--ponderosa-app-viewport-block-size, 100dvh)",
            md: "100%",
          },
          width: "100%",
          minHeight: 0,
          minWidth: 0,
          overflow: "hidden",
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr)",
          gridTemplateRows: "minmax(0, 1fr)",
          bgcolor: "background.default",
        }}
      >
        <Box
          component="a"
          href="#main-content"
          onClick={event => {
            event.preventDefault();
            document.getElementById("main-content")?.focus();
          }}
          sx={{
            position: "fixed",
            top: 8,
            left: 8,
            zIndex: theme => theme.zIndex.tooltip + 1,
            px: 2,
            py: 1,
            borderRadius: 1,
            bgcolor: "background.paper",
            color: "text.primary",
            boxShadow: 3,
            transform: "translateY(calc(-100% - 16px))",
            transition: "transform 120ms ease",
            "&:focus": { transform: "translateY(0)" },
          }}
        >
          Skip to content
        </Box>
        <Box
          sx={{
            height: "100%",
            minHeight: 0,
            minWidth: 0,
            display: "grid",
            gridTemplateColumns: {
              xs: "minmax(0, 1fr)",
              md: "auto minmax(0, 1fr)",
            },
            mr: { xs: 0, md: `${browserDockWidth}px` },
          }}
        >
          <Box
            sx={{
              display: { xs: "none", md: "block" },
              height: "100%",
              minHeight: 0,
              overflow: "hidden",
            }}
          >
            {(!mobileWorkspace || desktopNavigationMounted) && <WorkspaceSidebar
              navigation={sidebarNavigation}
              projects={projects}
              preferences={preferences}
              route={route}
              notifications={presentedNotifications}
              notificationCounts={notificationsQuery.data}
              onNavigate={navigateWorkspace}
              onCreate={openCreationForm}
              onPreferences={savePreferences}
              onRenameConversation={conversation =>
                openSidebarConversationAction("rename", conversation)
              }
              onDeleteConversation={conversation =>
                openSidebarConversationAction("delete", conversation)
              }
              onSearch={openGlobalSearch}
              onOpenNotifications={openNotifications}
              collapsed={sidebarPresentation.collapsed}
              width={sidebarPresentation.width}
              onCollapsedChange={collapsed =>
                setSidebarPresentation(current => ({ ...current, collapsed }))
              }
              onWidthChange={width =>
                setSidebarPresentation(current => ({ ...current, width }))
              }
            />}
          </Box>
          <Box
            component="main"
            id="main-content"
            tabIndex={-1}
            sx={{
              minHeight: 0,
              minWidth: 0,
              display: "grid",
              gridTemplateRows: "minmax(0, 1fr)",
            }}
          >
            <Box
              sx={{
                minHeight: 0,
                minWidth: 0,
                display: "grid",
                gridTemplateRows: "auto minmax(0, 1fr)",
                position: "relative",
              }}
            >
              <Box
                sx={{
                  gridRow: 2,
                  minHeight: 0,
                  minWidth: 0,
                  display: "grid",
                }}
              >
              <WorkspaceConnectionProvider value={workspaceConnection}>
              <PrimaryHeaderActionsProvider
                suppressChrome={route.kind === "assistant"}
                workspaceStatus={<>
                  {route.kind !== "assistant" && <WorkspaceConnectionNotice connection={workspaceConnection} hasSavedData={projectsQuery.data !== undefined && enginesQuery.data !== undefined} />}
                  <ChatCreationRecovery key={JSON.stringify(route)}
                    activeCreationKey={route.kind === "create" && route.resource === "chat" ? route.creationKey : undefined}
                    onCreated={(projectId, conversationId, continuation) => navigateWorkspace({ kind: "conversation", projectId, conversationId, ...continuation })} />
                </>}
                preferredProvider={defaultUsageProvider}
                onOpenProviderSettings={() =>
                  navigateWorkspace({ kind: "settings", section: "providers" })
                }
              >
                <WorkspaceErrorBoundary
                  title="This workspace view could not be displayed."
                  resetKey={JSON.stringify(route)}
                >
                  <WorkspaceRouteOutlet
                    route={route}
                    selectedProjectId={selectedProjectId}
                    projectResolution={projectResolution}
                    onRetryProject={() => void routedProjectQuery.refetch()}
                    projects={projects}
                    projectsLoaded={projectsQuery.data !== undefined}
                    engines={engines}
                    enginesLoaded={enginesQuery.data !== undefined}
                    notifications={presentedNotifications}
                    notificationCounts={notificationsQuery.data}
                    notificationsLoadFailed={notificationsQuery.isError && !notificationsQuery.data}
                    preferences={preferences}
                    preferencesLoaded={preferencesQuery.data !== undefined}
                    colorMode={colorMode}
                    projectBrowserRequest={projectBrowserRequest}
                    workspaceReads={[workspaceRead("workspace","Engines",enginesQuery),workspaceRead("workspace","Chats",projectsQuery),workspaceRead("workspace","Preferences",preferencesQuery),workspaceRead(`project:${selectedProjectId}`,"Project",routedProjectQuery)]}
                    loadError={
                      retainedDataFailure(
                        enginesQuery.data !== undefined,
                        enginesQuery.isError,
                      ) === "initial" ||
                      (!isProjectRoute(route) && retainedDataFailure(
                        projectsQuery.data !== undefined,
                        projectsQuery.isError,
                      ) === "initial") ||
                      ((route.kind === "settings") &&
                        retainedDataFailure(
                          preferencesQuery.data !== undefined,
                          preferencesQuery.isError,
                        ) === "initial")
                    }
                    loadErrorDetails={distinctDiagnostics([
                      enginesQuery.data === undefined && enginesQuery.isError ? enginesQuery.error.message : undefined,
                      !isProjectRoute(route) && projectsQuery.data === undefined && projectsQuery.isError ? projectsQuery.error.message : undefined,
                      route.kind === "settings" && preferencesQuery.data === undefined && preferencesQuery.isError ? preferencesQuery.error.message : undefined,
                    ]).join(" ")}
                    refreshError={
                      retainedDataFailure(
                        enginesQuery.data !== undefined,
                        enginesQuery.isError,
                      ) === "refresh" ||
                      retainedDataFailure(
                        projectsQuery.data !== undefined,
                        projectsQuery.isError,
                      ) === "refresh" ||
                      retainedDataFailure(
                        preferencesQuery.data !== undefined,
                        preferencesQuery.isError,
                      ) === "refresh"
                    }
                    refreshErrorDetails={distinctDiagnostics([
                      enginesQuery.data !== undefined && enginesQuery.isError ? enginesQuery.error.message : undefined,
                      projectsQuery.data !== undefined && projectsQuery.isError ? projectsQuery.error.message : undefined,
                      preferencesQuery.data !== undefined && preferencesQuery.isError ? preferencesQuery.error.message : undefined,
                    ]).join(" ")}
                    onRetryLoad={() => {
                      void projectsQuery.refetch();
                      void enginesQuery.refetch();
                      void preferencesQuery.refetch();
                    }}
                    onNavigate={navigateWorkspace}
                    onPreferences={savePreferences}
                    onSavePreferences={savePreferencesAndWait}
                    onCreate={openCreationForm}
                    onCancelCreate={cancelCreationWorkspace}
                    onOpenInbox={openNotifications}
                    onBrowserRequestHandled={requestId =>
                      setProjectBrowserRequest(current =>
                        consumeProjectBrowserRequest(current, requestId),
                      )
                    }
                    onResourceDeleted={removeWorkspaceView}
                    onToggleColorMode={onToggleColorMode}
                    onOpenAssistantNavigation={() => {
                      if (mobileWorkspace) setMobileNavigationOpen(true);
                      else setSidebarPresentation(current => ({...current,collapsed:false}));
                    }}
                  />
                </WorkspaceErrorBoundary>
              </PrimaryHeaderActionsProvider>
              </WorkspaceConnectionProvider>
              </Box>
            </Box>
          </Box>
        </Box>

        <MobileWorkspaceDrawer
          navigation={sidebarNavigation}
          open={mobileWorkspace && mobileNavOpen}
          projects={projects}
          preferences={preferences}
          route={route}
          notifications={presentedNotifications}
          notificationCounts={notificationsQuery.data}
          onOpenChange={setMobileNavigationOpen}
          onFocusReturn={restoreMobileNavigationTrigger}
          onNavigate={navigateWorkspace}
          onCreate={openCreationForm}
          onPreferences={savePreferences}
          onConversationAction={openSidebarConversationAction}
          onSearch={openGlobalSearch}
          onOpenNotifications={openNotifications}
        />

        <SidebarConversationDialogs
          action={sidebarConversationAction}
          onClose={() => setSidebarConversationAction(undefined)}
          onRenamed={() => setSidebarConversationAction(undefined)}
          onDeleted={conversation => {
            removeWorkspaceView({
              kind: "conversation",
              projectId: conversation.projectId,
              conversationId: conversation.id,
            });
            setSidebarConversationAction(undefined);
          }}
        />

        <GlobalChatSearch
          open={globalSearchOpen}
          initialSearch={globalSearchInitial}
          onClose={closeGlobalSearch}
          onExited={restoreOverlayTrigger}
          onSelect={selection => {
            if ("chat" in selection && selection.chat.kind === "conversation") {
              void api.markProjectUsed(selection.projectId, selection.chat.id);
            }
            const destination = routeForGlobalSearchSelection(selection);
            if (destination.kind === "workspaceFile") destination.returnTo = routeToPath(route);
            recordWorkspaceRouteUse(destination);
            navigate(destination);
          }}
        />

        <ContextualCreateDialog
          request={creationRequest}
          projects={projects}
          projectsLoaded={projectsQuery.data !== undefined}
          projectsError={projectsQuery.isError && projectsQuery.data === undefined && !availabilityFailure(projectsQuery.error) ? projectsQuery.error.message : undefined}
          onRetryProjects={() => void projectsQuery.refetch()}
          engines={engines}
          enginesLoaded={enginesQuery.data !== undefined}
          preferences={preferences}
          onClose={() => setCreationRequest(undefined)}
          onNavigate={navigateWorkspace}
        />

        <NotificationPanel
          open={notificationPanelOpen}
          projects={projects}
          firstPage={notificationsQuery.data}
          loading={notificationsQuery.isFetching}
          loadFailed={notificationsQuery.isError}
          onRetry={() => void notificationsQuery.refetch()}
          firstPageRevision={notificationsQuery.successfulFetchRevision}
          getFirstPageRevision={notificationsQuery.getSuccessfulFetchRevision}
          onClose={closeNotifications}
          onNavigate={navigateWorkspace}
          onOpenSettings={openSettings}
        />
        </Box>
        {!managedBrowserOff && browserPanelProjectId ? <BrowserWorkspaceHost
          projectId={browserPanelProjectId}
          conversationId={browserPanelConversationId}
          projects={projects}
          agent={browserPanelAgent}
          onDockWidth={setBrowserDockWidth}
          request={projectBrowserRequest}
          onRequestHandled={(requestId) => setProjectBrowserRequest(current => consumeProjectBrowserRequest(current, requestId))}
          onClose={() => setBrowserPanelProjectId(undefined)}
        /> : null}
      </MobileNavigationProvider>
    </ProjectBrowserContext.Provider>
    </WorkspaceRefreshProvider>
  );
}
