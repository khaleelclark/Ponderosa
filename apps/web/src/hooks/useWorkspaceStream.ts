import { publishChatRemoval } from "../chatRemoval";
import { useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type {
  InboxPageDto,
  GlobalChatSearchResponseDto,
  ProjectDto,
  WorkspaceEvent,
  WorkspaceEventEnvelope,
  WorkspaceNotificationPageDto,
  WorkspacePreferencesDto,
} from "@ponderosa/core";
import { api } from "../api";
import { ApiRequestError, type StreamSubscription } from "../api/types";
import { queryKeys } from "../queryKeys";
import {
  workspaceEventInvalidatesInbox,
  workspaceEventInvalidatesGlobalSearch,
  workspaceEventUpdatesLiveProgress,
} from "../workspaceEventInvalidation";
import { isOpenAttention, isUnreadNotificationUpdate, isUnacknowledgedAction } from "../attention";
import {
  browserPageIsVisible,
  createForegroundTimer,
  invalidateForBrowserPage,
} from "../queryVisibility";
import {
  changedWorkspaceDirectoryKinds,
  workspaceResourceStarsChanged,
} from "../resourcePreferences";
import {
  capturePhaseQueryBoundaries,
  reconcilePhaseQueriesAfterBoundary,
  type PhaseQueryBoundary,
} from "../phaseEvidenceReconciliation";
import { hasLiveAgentStream } from "./agentStreamRegistry";
import { reconcileCursor } from "./streamCursor";
import { phaseQueryMatchesProject } from "../workspaceDirectoryScope";
import { createBoundedRefresh, createCoalescedQueryRefresh, createRateLimitedRefresh } from "../boundedRefresh";

const CURSOR_KEY = "ponderosa.workspace.cursor.v2";
const INSTANCE_KEY = "ponderosa.workspace.instance.v1";
const INSTANCE_MISMATCH_INITIAL_DELAY_MS = 50;
const INSTANCE_MISMATCH_MAX_DELAY_MS = 2_000;
const STALE_NOTICE_DELAY_MS = 8_000;
const RECOVERY_READ_ROOTS = new Set<unknown>([
  queryKeys.conversations.detailAll[0],
  queryKeys.conversations.activeDeliveryReceiptsAll[0],
  queryKeys.collaborationAll[0],
  queryKeys.agents.detailAll[0],
]);
const DIRECTLY_PROJECT_SCOPED_QUERY_ROOTS = new Set([
  "project",
  "conversations",
  "agents",
  "agent-organization",
  "agent-health",
  "agent-presets",
  "decisions",
  "engine-models",
  "engine-capabilities",
  "workspace-status",
  "workspace-file",
  "workspace",
  "workspace-file-view",
  "agent-work",
  "token-usage",
  "project-browser",
  "agent-browsers",
  "agent-browser",
  "project-artifacts",
  "agent-deletion-preview",
]);

export type WorkspaceConnectionStatus =
  | "connecting"
  | "live"
  | "reconnecting"
  | "stale"
  | "unavailable";

export interface WorkspaceConnectionState {
  retry?(): void;
  retrying?: boolean;
  retryStartedAt?: string;
  status: WorkspaceConnectionStatus;
  /** Canonical phase-bearing queries have reconciled after stream catch-up. */
  phaseEvidenceFresh: boolean;
  /** Per-resource freshness: a slow directory refresh never makes Agent statuses unconfirmed. */
  stalePhaseResources?: PhaseResource[];
  lastSuccessfulSyncAt?: string;
  prolongedDisconnect: boolean;
  announcement?: string;
  refreshErrorResources?: PhaseResource[];
  agentStatusesConfirmedAt?: string;
  diagnostics?: { disconnects: number; replayEvents: number; replayMs: number; refreshMs: number };
}

export type PhaseResource = "Agent Statuses" | "Agent Organization" | "Agent Directory";

export interface WorkspaceStreamOptions {
  paused?: boolean;
  onProjectDeleted?(projectId: string, at: string): void;
  onConversationDeleted?(projectId: string, conversationId: string): void;
  projectPreferences?(preferences: WorkspacePreferencesDto): WorkspacePreferencesDto;
}

export function reconcileDeletedProjectClientState(
  queryClient: Pick<
    QueryClient,
    "setQueryData" | "setQueriesData" | "removeQueries" | "invalidateQueries"
  >,
  projectId: string,
  at: string,
): void {
  queryClient.setQueryData<ProjectDto[]>(
    queryKeys.projects.all,
    current => current?.filter(project => project.id !== projectId),
  );
  queryClient.setQueryData<WorkspaceNotificationPageDto>(
    queryKeys.notifications.all,
    current => {
      if (!current) return current;
      let removedOpenActions = 0;
      let removedUnacknowledgedActions = 0;
      let removedUpdates = 0;
      const items = current.items.map(notification => {
        if (notification.projectId !== projectId) return notification;
        if (notification.dedupeKey?.startsWith("project-deletion:")) {
          const { projectId: _deletedProjectId, ...workspaceNotification } = notification;
          return workspaceNotification;
        }
        if (isOpenAttention(notification)) removedOpenActions += 1;
        if (isUnacknowledgedAction(notification)) removedUnacknowledgedActions += 1;
        else if (isUnreadNotificationUpdate(notification)) removedUpdates += 1;
        return {
          ...notification,
          status: "resolved" as const,
          resolvedAt: notification.resolvedAt ?? at,
        };
      });
      return {
        ...current,
        items,
        openActionCount: Math.max(0, current.openActionCount - removedOpenActions),
        unacknowledgedActionCount: Math.max(0, current.unacknowledgedActionCount - removedUnacknowledgedActions),
        unreadUpdateCount: Math.max(0, current.unreadUpdateCount - removedUpdates),
      };
    },
  );
  queryClient.setQueriesData<GlobalChatSearchResponseDto>(
    { queryKey: queryKeys.globalSearch.all },
    current => current
      ? {
          ...current,
          results: current.results.filter(item => item.project.id !== projectId),
          recentChats: current.recentChats.filter(item => item.project.id !== projectId),
        }
      : current,
  );
  queryClient.setQueriesData<InboxPageDto>(
    { queryKey: queryKeys.inboxAll },
    current => current
      ? {
          ...current,
          items: current.items.filter(item => item.project.id !== projectId),
          ...(current.decisions
            ? {
                decisions: current.decisions.filter(
                  item => item.project.id !== projectId,
                ),
              }
            : {}),
        }
      : current,
  );
  queryClient.removeQueries({
    predicate: query =>
      DIRECTLY_PROJECT_SCOPED_QUERY_ROOTS.has(String(query.queryKey[0]))
      && query.queryKey.includes(projectId),
  });
  queryClient.removeQueries({ queryKey: queryKeys.workspaceDirectory.all });
  queryClient.removeQueries({ queryKey: queryKeys.workspaceResourceRecency.all });
  for (const queryKey of [
    queryKeys.projects.all,
    queryKeys.notifications.all,
    queryKeys.globalSearch.all,
    queryKeys.inboxAll,
    queryKeys.workspaceDirectory.all,
    queryKeys.workspaceResourceRecency.all,
  ]) void queryClient.invalidateQueries({ queryKey });
}

/** Reconcile presentation state immediately from the canonical lifecycle event;
 * the subsequent refetch confirms the durable server projection. */
export function reconcileDeletedProjectEvent(
  envelope: WorkspaceEventEnvelope,
  onProjectDeleted?: (projectId: string, at: string) => void,
): string | undefined {
  const event = envelope.event;
  if (event.type !== "project_changed" || event.action !== "deleted") {
    return undefined;
  }
  onProjectDeleted?.(event.projectId, envelope.ts);
  return event.projectId;
}

function initialCursor(): number {
  try {
    const value = Number(window.sessionStorage.getItem(CURSOR_KEY) ?? 0);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

function initialInstanceId(): string | null {
  try {
    const value = window.sessionStorage.getItem(INSTANCE_KEY);
    return value && value.length <= 256 ? value : null;
  } catch {
    return null;
  }
}

/** Apply the same adapter-discovery cache boundary in every mounted tab. */
function invalidateWorkspaceCapabilities(
  queryClient: QueryClient,
  projectId: string,
): void {
  invalidateForBrowserPage(queryClient, queryKeys.engines.capabilities(projectId));
}

/** Conversation caches whose canonical response file summaries changed. */
function fileActivityConversationQueryKeys(event: WorkspaceEvent): Array<readonly ["conversation", string]> {
  if (
    event.type !== "agent_event"
    || (event.category !== "file" && event.category !== "artifact" && event.category !== "lifecycle")
  ) return [];
  return event.conversationIds.map((conversationId) => queryKeys.conversations.detailPrefix(conversationId));
}

/** Every tab invalidates both chat projections from the same canonical change. */
function conversationChangedQueryKeys(
  event: Extract<WorkspaceEvent, { type: "conversation_changed" }>,
): ReadonlyArray<readonly unknown[]> {
  return [
    queryKeys.conversations.project(event.projectId),
    queryKeys.conversations.detailPrefix(event.conversationId),
    queryKeys.collaborationPrefix(event.conversationId),
  ];
}

function workspaceAgentEventChangesPhase(
  event: WorkspaceEvent,
): event is Extract<WorkspaceEvent, { type: "agent_event" }> {
  return event.type === "agent_event" && (
    event.category === "lifecycle"
    || event.eventType === "command"
    || event.eventType === "tool_call"
    || event.eventType === "tool_result"
  );
}

function workspaceEventChangesResourceRecency(event: WorkspaceEvent): boolean {
  return event.type === "resource_used"
    || event.type === "agent_event"
    || event.type === "coordination_changed"
    || (
      event.type === "project_changed"
      && ["created", "deleted", "used"].includes(event.action)
    )
    || (
      event.type === "conversation_changed"
      && ["created", "deleted", "used", "message"].includes(event.action)
    );
}

/** A fixed window bounds recency refetches during sustained Agent output while
 * still guaranteeing periodic refreshes rather than waiting for a quiet gap. */
function createWorkspaceRecencyInvalidator(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  delayMs = 5_000,
): { schedule(): void; flush(): void; dispose(): void } {
  return createBoundedRefresh(() => {
    invalidateForBrowserPage(queryClient, queryKeys.workspaceResourceRecency.all);
  }, delayMs);
}

function persistWorkspaceCursor(cursor: number, instanceId?: string): void {
  try {
    window.sessionStorage.setItem(CURSOR_KEY, String(cursor));
    if (instanceId) window.sessionStorage.setItem(INSTANCE_KEY, instanceId);
  } catch {
    // Persistence improves reconnection behavior but must not block live updates.
  }
}

function invalidateActiveQueries(queryClient: QueryClient, queryKey: readonly unknown[]): void {
  const visible = browserPageIsVisible();
  for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
    if (query.getObserversCount() > 0) {
      void queryClient.invalidateQueries({
        queryKey: query.queryKey,
        exact: true,
        ...(visible ? {} : { refetchType: "none" as const }),
      });
    }
  }
}

/** Coalesces a burst of coordination events into one refetch per affected
 * Project. A global invalidation supersedes narrower pending work. */
function createAgentWorkInvalidator(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  delayMs = 5_000,
): { schedule(projectId?: string): void; flush(): void; dispose(): void } {
  const projectIds = new Set<string>();
  let invalidateAll = false;
  const refresh = createBoundedRefresh(() => {
    if (invalidateAll) invalidateForBrowserPage(queryClient, queryKeys.agentWork.all);
    else for (const projectId of projectIds) invalidateForBrowserPage(queryClient, queryKeys.agentWork.project(projectId));
    invalidateAll = false;
    projectIds.clear();
  }, delayMs);
  return {
    schedule(projectId) {
      if (projectId) projectIds.add(projectId);
      else invalidateAll = true;
      // A fixed window prevents sustained coordination traffic from pushing
      // refresh forever into the future.
      refresh.schedule();
    },
    flush: refresh.flush,
    dispose() {
      refresh.dispose();
      invalidateAll = false;
      projectIds.clear();
    },
  };
}

/** Coalesce each directory kind independently. Terminal Agent rows refresh
 * promptly; high-volume Project/Chat recency cannot refetch every 250 ms. */
function createDirectoryInvalidator(queryClient: QueryClient) {
  type Kind = "project" | "conversation" | "agent";
  const pending = new Map<Kind, Map<string, boolean>>();
  const refreshes = new Map<Kind, ReturnType<typeof createRateLimitedRefresh>>();
  for (const kind of ["project", "conversation", "agent"] as const) {
    refreshes.set(kind, createRateLimitedRefresh(() => {
      const scopes = pending.get(kind);
      pending.delete(kind);
      if (!scopes?.size) return;
      void queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceDirectory.kind(kind),
        predicate: query => [...scopes].some(([projectId, includeSummary]) =>
          (includeSummary || query.queryKey[9] !== "summary")
          && phaseQueryMatchesProject(query.queryKey, projectId || undefined)),
        refetchType: browserPageIsVisible() ? "active" : "none",
      });
    }, kind === "agent" ? 1_000 : 5_000));
  }
  return {
    schedule(kind: Kind, projectId?: string, nonSummaryOnly = false) {
      const scopes = pending.get(kind) ?? new Map<string, boolean>();
      const scope = projectId ?? "";
      scopes.set(scope, (scopes.get(scope) ?? false) || !nonSummaryOnly);
      pending.set(kind, scopes);
      refreshes.get(kind)!.schedule();
    },
    dispose() {
      for (const refresh of refreshes.values()) refresh.dispose();
      pending.clear();
    },
  };
}

/** Coalesces scoped detail refreshes, including coordination invalidations
 * whose unchanged snapshot needs no additional durable Agent event. */
function createAgentDetailInvalidator(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  delayMs = 5_000,
): { schedule(agentId: string): void; flush(): void; dispose(): void } {
  const agentIds = new Set<string>();
  const refresh = createBoundedRefresh(() => {
    for (const agentId of agentIds) {
      invalidateForBrowserPage(
        queryClient,
        queryKeys.agents.detailPrefix(agentId),
      );
    }
    agentIds.clear();
  }, delayMs);
  return {
    schedule(agentId) {
      agentIds.add(agentId);
      refresh.schedule();
    },
    flush: refresh.flush,
    dispose() {
      refresh.dispose();
      agentIds.clear();
    },
  };
}

/** Coalesces live operational changes by conversation. Team Chat can be costly
 * to project, so unrelated Projects and short event bursts must not multiply
 * full-page reads across every mounted browser tab. */
function createCollaborationChatInvalidator(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  delayMs = 750,
): { schedule(conversationIds?: readonly string[]): void; flush(): void; dispose(): void } {
  const conversationIds = new Set<string>();
  let invalidateAll = false;
  const refresh = createBoundedRefresh(() => {
    if (invalidateAll) invalidateForBrowserPage(queryClient, queryKeys.collaborationAll);
    else for (const conversationId of conversationIds) {
      invalidateForBrowserPage(queryClient, queryKeys.collaborationPrefix(conversationId));
    }
    invalidateAll = false;
    conversationIds.clear();
  }, delayMs);
  return {
    schedule(ids) {
      if (ids === undefined) invalidateAll = true;
      else for (const conversationId of ids) {
        if (conversationId) conversationIds.add(conversationId);
      }
      if (!invalidateAll && conversationIds.size === 0) return;
      refresh.schedule();
    },
    flush: refresh.flush,
    dispose() {
      refresh.dispose();
      invalidateAll = false;
      conversationIds.clear();
    },
  };
}

/** Decision events share the notification envelope. Reconcile only the
 * affected canonical Chat timeline and coalesce fan-out Decisions. */
function createDecisionConversationInvalidator(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  delayMs = 150,
): { schedule(conversationId: string): void; flush(): void; dispose(): void } {
  const conversationIds = new Set<string>();
  const refresh = createBoundedRefresh(() => {
    invalidateForBrowserPage(queryClient, queryKeys.decisions.all);
    for (const conversationId of conversationIds) {
      invalidateForBrowserPage(queryClient, queryKeys.conversations.detailPrefix(conversationId));
    }
    conversationIds.clear();
  }, delayMs);
  return {
    schedule(conversationId) {
      conversationIds.add(conversationId);
      refresh.schedule();
    },
    flush: refresh.flush,
    dispose() {
      refresh.dispose();
      conversationIds.clear();
    },
  };
}

/** One authoritative live stream invalidates only caches affected by each event. */
export function useWorkspaceStream(
  options: WorkspaceStreamOptions = {},
): WorkspaceConnectionState {
  const queryClient = useQueryClient();
  const paused = options.paused ?? false;
  const [retryGeneration, setRetryGeneration] = useState(0);
  const onProjectDeleted = useRef(options.onProjectDeleted);
  onProjectDeleted.current = options.onProjectDeleted;
  const onConversationDeleted = useRef(options.onConversationDeleted);
  onConversationDeleted.current = options.onConversationDeleted;
  const cursor = useRef(initialCursor());
  const instanceId = useRef(initialInstanceId());
  const [connection, setConnection] = useState<WorkspaceConnectionState>({
    status: "connecting",
    phaseEvidenceFresh: false,
    prolongedDisconnect: false,
  });

  useEffect(() => {
    if (paused) return;
    const invalidate = (queryKey: readonly unknown[]) => invalidateForBrowserPage(queryClient, queryKey);
    // Live Chat/search changes can arrive in a synchronous metadata burst.
    // Keep all affected projections fresh without cancelling/restarting their
    // HTTP reads once per event, including in three independent mounted tabs.
    const communicationRefresh = createCoalescedQueryRefresh(invalidate);
    const agentWorkInvalidator = createAgentWorkInvalidator(queryClient);
    const agentDetailInvalidator = createAgentDetailInvalidator(queryClient);
    const directoryInvalidator = createDirectoryInvalidator(queryClient);
    const workspaceRecencyInvalidator =
      createWorkspaceRecencyInvalidator(queryClient);
    const collaborationChatInvalidator = createCollaborationChatInvalidator(queryClient);
    const decisionConversationInvalidator =
      createDecisionConversationInvalidator(queryClient);
    const notificationRefresh = createRateLimitedRefresh(() => {
      invalidate(queryKeys.notifications.all);
      invalidate(queryKeys.branchesHome.all);
    }, 5_000);
    const providerUsageRefresh = createRateLimitedRefresh(() =>
      invalidate(queryKeys.providerUsage.all), 5_000);
    const engineStatusRefresh = createRateLimitedRefresh(() =>
      invalidate(queryKeys.engines.all), 5_000);
    const pendingProgressChats = new Set<string>();
    const publicProgressRefresh = createBoundedRefresh(() => {
      for (const id of pendingProgressChats) {
        invalidate(queryKeys.conversations.detailPrefix(id));
        invalidate(queryKeys.conversations.activeDeliveryReceiptsPrefix(id));
      }
      pendingProgressChats.clear();
      invalidate(queryKeys.inboxAll);
    }, 1_000);
    const pendingTaskProjects = new Set<string>();
    const taskProjectionRefresh = createBoundedRefresh(() => {
      invalidateForBrowserPage(queryClient, queryKeys.workspaceStatus.all);
      invalidateForBrowserPage(queryClient, queryKeys.workspaceFile.all);
      for (const projectId of pendingTaskProjects) {
        invalidateForBrowserPage(queryClient, queryKeys.projectArtifacts.project(projectId));
      }
      pendingTaskProjects.clear();
    }, 5_000);
    const pendingCapabilityProjects = new Set<string>();
    let nextCapabilityUrgentAt = 0;
    const capabilityRefresh = createBoundedRefresh(() => {
      for (const projectId of pendingCapabilityProjects) {
        invalidateWorkspaceCapabilities(queryClient, projectId);
      }
      pendingCapabilityProjects.clear();
    }, 5_000);
    let replayReconcileTimer: ReturnType<typeof setTimeout> | undefined;
    let lastReplayReconcileAt = 0;
    let replayChatTimer: ReturnType<typeof setTimeout> | undefined;
    let nextReplayChatAt = 0;
    const replayChatIds = new Set<string>();
    const replayReceiptIds = new Set<string>();
    let replayInboxs = false;
    let replayAllReceipts = false;
    const scheduleReplayChat = (conversationIds?: readonly string[], receipts = false) => {
      if (conversationIds) for (const id of conversationIds) replayChatIds.add(id);
      else replayInboxs = true;
      if (receipts) {
        if (conversationIds) for (const id of conversationIds) replayReceiptIds.add(id);
        else replayAllReceipts = true;
      }
      replayChatTimer ??= setTimeout(() => {
        replayChatTimer = undefined;
        nextReplayChatAt = Date.now() + 1_000;
        if (replayInboxs) {
          invalidate(queryKeys.conversations.detailAll);
          invalidate(queryKeys.collaborationAll);
        } else for (const id of replayChatIds) {
          invalidate(queryKeys.conversations.detailPrefix(id));
          invalidate(queryKeys.collaborationPrefix(id));
        }
        if (replayAllReceipts) invalidate(queryKeys.conversations.activeDeliveryReceiptsAll);
        else for (const id of replayReceiptIds) {
          invalidate(queryKeys.conversations.activeDeliveryReceiptsPrefix(id));
        }
        replayChatIds.clear();
        replayReceiptIds.clear();
        replayInboxs = false;
        replayAllReceipts = false;
      }, Math.max(250, nextReplayChatAt - Date.now()));
    };
    // A transport boundary fences old completions. Ordinary events replace only
    // their own query boundary: traffic elsewhere cannot starve this proof.
    let recoveryGeneration = 0;
    const inFlightPhaseQueries = new Set<Query>();
    const phaseReadTimers = new Map<Query, ReturnType<typeof createForegroundTimer>>();
    const recoveryQueries = new Set<Query>();
    const delayedPhaseQueries = new Set<Query>();
    let nextCoordinationUrgentAt = 0;
    const pendingRosterProjects = new Set<string>();
    let phaseCatchUpCursor: number | undefined;
    let phaseQueryBoundaries = new Map<Query, PhaseQueryBoundary>();
    let stopped = false;
    let disconnected = false;
    let connectedOnce = false;
    let awaitingRecovery = true;
    let resumeReadsPending = false;
    const recoveryReads = {
      predicate: (query: Query) => RECOVERY_READ_ROOTS.has(query.queryKey[0])
        && !query.meta?.skipStreamRefresh,
    };
    const cancelPreBoundaryReads = () => {
      if (resumeReadsPending) return;
      resumeReadsPending = true;
      // Keep the latest successful data. The displaced HTTP result cannot
      // publish into the cache or settle an existing delivery receipt.
      void queryClient.cancelQueries({ predicate: query => query.isActive()
        && recoveryReads.predicate(query)
        && !(query.state.fetchFailureReason instanceof ApiRequestError && query.state.fetchFailureReason.status === 429) });
    };
    let replayStartedAt: number | undefined;
    const diagnostics = { disconnects: 0, replayEvents: 0, replayMs: 0, refreshMs: 0 };
    const phaseQueries = () => [
      ...queryClient.getQueryCache().findAll({ queryKey: queryKeys.agents.healthAll }),
      ...queryClient.getQueryCache().findAll({ queryKey: queryKeys.workspaceDirectory.kind("agent") }),
      ...queryClient.getQueryCache().findAll({ queryKey: queryKeys.agents.organizationAll })
        .filter(query => query.queryKey[2] !== "deleted"),
    ];
    const activePhaseQueries = () => phaseQueries().filter(query => query.isActive());
    let observedActivePhaseQueries = new Set(activePhaseQueries());
    const resourceName = (query: Query): PhaseResource => {
      const key = query.queryKey;
      if (key[0] === queryKeys.agents.healthAll[0] || key[7] === "active" || key[8] === "outcomes" || key[10] === "activity")
        return "Agent Statuses";
      return key[0] === queryKeys.agents.organizationAll[0] ? "Agent Organization" : "Agent Directory";
    };
    const updateDelayedReads = () => {
      const resources = [...new Set([...delayedPhaseQueries].map(resourceName))].sort();
      const confirmed = [...delayedPhaseQueries]
        .filter(query => resourceName(query) === "Agent Statuses" && query.state.dataUpdatedAt)
        .map(query => query.state.dataUpdatedAt);
      setConnection(current => ({ ...current,
        refreshErrorResources: resources.length ? resources : undefined,
        agentStatusesConfirmedAt: confirmed.length ? new Date(Math.min(...confirmed)).toISOString() : undefined,
      }));
    };
    const watchPhaseRead = (query: Query) => {
      const pending = query.state.fetchStatus === "fetching" || query.state.status === "error";
      if (!query.isActive() || !pending) {
        phaseReadTimers.get(query)?.dispose();
        phaseReadTimers.delete(query);
        if (delayedPhaseQueries.delete(query)) updateDelayedReads();
        return;
      }
      // The status snapshot owns the initial loading state.
      if (resourceName(query) === "Agent Statuses" && query.state.data === undefined) return;
      if (phaseReadTimers.has(query)) return;
      const timer = createForegroundTimer(() => {
        if (stopped || !query.isActive()) return;
        delayedPhaseQueries.add(query);
        updateDelayedReads();
      }, STALE_NOTICE_DELAY_MS);
      phaseReadTimers.set(query, timer);
      timer.start();
    };
    const markPhaseEvidenceStale = (projectId?: string) => {
      const matches = (query: Query) => phaseQueryMatchesProject(query.queryKey, projectId);
      for (const [query, boundary] of capturePhaseQueryBoundaries(activePhaseQueries().filter(matches))) {
        phaseQueryBoundaries.set(query, boundary);
      }
      for (const query of phaseQueries().filter(matches)) {
        void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: "none" });
      }
      setConnection(current => ({ ...current, phaseEvidenceFresh: false, stalePhaseResources: staleResources() }));
    };
    const staleResources = () => [...new Set([...phaseQueryBoundaries.keys()].map(resourceName))].sort();
    // Transport health is the stream itself: connected and caught up to its replay cursor.
    // Unfinished resource refresh is reported per resource, never as a global reconnect.
    const transportCaughtUp = () => connectedOnce && !disconnected
      && (phaseCatchUpCursor === undefined || cursor.current >= phaseCatchUpCursor);
    const prunePhaseQueries = () => {
      const active = new Set(activePhaseQueries());
      for (const query of phaseQueryBoundaries.keys()) if (!active.has(query)) phaseQueryBoundaries.delete(query);
      for (const query of recoveryQueries) if (!active.has(query)) recoveryQueries.delete(query);
      for (const query of phaseReadTimers.keys()) if (!active.has(query)) watchPhaseRead(query);
    };
    const completePhaseRefresh = (verified = false) => {
      prunePhaseQueries();
      if (stopped || disconnected || !connectedOnce || !browserPageIsVisible()
        || (phaseCatchUpCursor !== undefined && cursor.current < phaseCatchUpCursor)) return;
      const recovered = awaitingRecovery && !recoveryQueries.size;
      if (recovered) awaitingRecovery = false;
      clearConnectionTimers();
      setConnection(current => ({ ...current, status: "live",
        phaseEvidenceFresh: phaseQueryBoundaries.size === 0, stalePhaseResources: staleResources(),
        lastSuccessfulSyncAt: verified && (recovered || phaseQueryBoundaries.size === 0)
          ? new Date().toISOString() : current.lastSuccessfulSyncAt, prolongedDisconnect: false,
        retrying: false, announcement: undefined,
        diagnostics: { ...diagnostics } }));
    };
    const runPhaseRefresh = () => {
      if (stopped || disconnected || !connectedOnce || !browserPageIsVisible()) return;
      if (phaseCatchUpCursor !== undefined && cursor.current < phaseCatchUpCursor) return;
      if (resumeReadsPending) {
        resumeReadsPending = false;
        void queryClient.invalidateQueries(recoveryReads, { cancelRefetch: false });
      }
      if (replayStartedAt !== undefined) {
        diagnostics.replayMs = Date.now() - replayStartedAt;
        replayStartedAt = undefined;
      }
      for (const projectId of pendingRosterProjects) invalidateForBrowserPage(queryClient, queryKeys.agents.project(projectId));
      pendingRosterProjects.clear();
      prunePhaseQueries();
      const generation = recoveryGeneration;
      for (const [query, boundary] of phaseQueryBoundaries) {
        if (inFlightPhaseQueries.has(query)) continue;
        inFlightPhaseQueries.add(query);
        const startedAt = Date.now();
        let verified = false;
        // Each visible query proves a finite boundary independently. A slow
        // directory cannot prevent a different Agent's status from refreshing.
        void reconcilePhaseQueriesAfterBoundary(queryClient, [query], new Map([[query, boundary]]),
          () => !stopped && !disconnected && browserPageIsVisible() && generation === recoveryGeneration)
          .then(reconciled => {
            if (stopped || generation !== recoveryGeneration) return;
            if (!reconciled) return;
            verified = true;
            recoveryQueries.delete(query);
            // A newer event still requires its own distinct fetch. Never erase
            // that boundary when an older, correctly fenced batch completes.
            if (phaseQueryBoundaries.get(query) === boundary) phaseQueryBoundaries.delete(query);
          })
          .catch(() => { /* Query state owns read failure and its grace period. */ })
          .finally(() => {
            inFlightPhaseQueries.delete(query);
            if (stopped) return;
            diagnostics.refreshMs = Date.now() - startedAt;
            completePhaseRefresh(verified);
            if (phaseQueryBoundaries.size) phaseRefresh.schedule();
          });
      }
      completePhaseRefresh(phaseQueryBoundaries.size === 0);
    };
    const phaseRefresh = createBoundedRefresh(runPhaseRefresh, 5_000);
    const schedulePhaseReconciliation = (urgent = false) => {
      if (stopped || disconnected || !connectedOnce) return;
      if (phaseCatchUpCursor !== undefined && cursor.current < phaseCatchUpCursor) return;
      phaseRefresh.schedule(urgent);
    };
    const queueAgentRoster = (projectId: string) => {
      if (pendingRosterProjects.has(projectId)) return;
      pendingRosterProjects.add(projectId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.project(projectId), refetchType: "none" });
    };
    let visible = browserPageIsVisible();
    const onVisibilityChange = () => {
      const nextVisible = browserPageIsVisible();
      if (visible === nextVisible) return;
      visible = nextVisible;
      // Hidden time is suspension, not evidence of a sustained foreground
      // failure. Preserve canonical data and useful background stream work.
      delayedPhaseQueries.clear();
      updateDelayedReads();
      recoveryGeneration += 1;
      markPhaseEvidenceStale();
      for (const query of activePhaseQueries()) recoveryQueries.add(query);
      awaitingRecovery = true;
      setConnection(current => ({ ...current, status: transportCaughtUp() ? current.status : connectedOnce ? "reconnecting" : "connecting",
        phaseEvidenceFresh: false, stalePhaseResources: staleResources(), prolongedDisconnect: false, refreshErrorResources: undefined,
        announcement: undefined }));
      if (visible) {
        if (connectedOnce) cancelPreBoundaryReads();
        foregroundWarning.start();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    const unsubscribePhaseQueryCache = queryClient.getQueryCache().subscribe(event => {
      if (event.type === "updated" && observedActivePhaseQueries.has(event.query)) {
        watchPhaseRead(event.query);
        // A polling refresh can fail without any corresponding stream event.
        if (event.action.type === "error" && !phaseQueryBoundaries.has(event.query)) {
          const boundary = capturePhaseQueryBoundaries([event.query]).get(event.query)!;
          phaseQueryBoundaries.set(event.query, boundary);
          schedulePhaseReconciliation();
        }
        return;
      }
      if (!["observerAdded", "observerRemoved", "observerOptionsUpdated", "removed"].includes(event.type)) return;
      const next = new Set(activePhaseQueries());
      const added = [...next].filter(query => !observedActivePhaseQueries.has(query));
      const changed = added.length || [...observedActivePhaseQueries].some(query => !next.has(query));
      if (!changed) return;
      observedActivePhaseQueries = next;
      for (const [query, boundary] of capturePhaseQueryBoundaries(added)) {
        watchPhaseRead(query);
        phaseQueryBoundaries.set(query, boundary);
        if (awaitingRecovery) recoveryQueries.add(query);
      }
      prunePhaseQueries();
      if (added.length) setConnection(current => ({ ...current, phaseEvidenceFresh: false, stalePhaseResources: staleResources() }));
      schedulePhaseReconciliation(true);
    });
    const invalidateAll = () => {
      directoryInvalidator.dispose();
      agentWorkInvalidator.dispose();
      agentDetailInvalidator.dispose();
      pendingRosterProjects.clear();
      workspaceRecencyInvalidator.dispose();
      collaborationChatInvalidator.dispose();
      decisionConversationInvalidator.dispose();
      notificationRefresh.dispose();
      publicProgressRefresh.dispose();
      pendingProgressChats.clear();
      providerUsageRefresh.dispose();
      engineStatusRefresh.dispose();
      invalidate(queryKeys.engines.all);
      taskProjectionRefresh.dispose();
      pendingTaskProjects.clear();
      capabilityRefresh.dispose();
      pendingCapabilityProjects.clear();
      invalidate(queryKeys.projects.all);
      invalidate(queryKeys.conversations.all);
      // Replayed conversation and delivery events skip their per-event paths.
      // The list prefix above does not match the singular Chat/detail prefix.
      invalidate(queryKeys.conversations.detailAll);
      invalidate(queryKeys.conversations.activeDeliveryReceiptsAll);
      invalidate(["queued-messages"]);
      invalidate(queryKeys.queuedMessages.agentsAll);
      invalidate(["targeted-next-run"]);
      invalidate(queryKeys.workspaceDirectory.all);
      invalidate(queryKeys.branchesHome.all);
      invalidate(["engine-capabilities"]);
      invalidate(queryKeys.notifications.all);
      invalidateActiveQueries(queryClient, queryKeys.agents.all);
      invalidateActiveQueries(queryClient, queryKeys.agents.organizationAll);
      invalidateActiveQueries(queryClient, queryKeys.agents.healthAll);
      invalidateActiveQueries(queryClient, queryKeys.agents.detailAll);
      invalidate(queryKeys.collaborationAll);
      invalidate(queryKeys.workspaceStatus.all);
      invalidate(queryKeys.workspaceFile.all);
      invalidate(queryKeys.projectArtifacts.all);
      invalidate(queryKeys.tokenUsage.all);
      invalidate(queryKeys.providerUsage.all);
      invalidate(queryKeys.globalSearch.all);
      invalidate(queryKeys.inboxAll);
      invalidate(queryKeys.workspaceResourceRecency.all);
      invalidate(queryKeys.agentWork.all);
    };
    const apply = (envelope: WorkspaceEventEnvelope) => {
      const reconciliation = reconcileCursor(
        cursor.current,
        envelope,
        item => item.id,
      );
      if (reconciliation.duplicate) return;
      cursor.current = reconciliation.cursor;
      persistWorkspaceCursor(reconciliation.cursor, instanceId.current ?? undefined);
      if (envelope.replayed) diagnostics.replayEvents += 1;
      const event = envelope.event;
      const changesPhaseEvidence = workspaceAgentEventChangesPhase(event)
        || event.type === "coordination_changed"
        || (event.type === "notification_changed" && Boolean(event.decisionId));
      if (event.type === "provider_status_changed" && event.creditRevokedThrough) {
        const { scope, order } = event.creditRevokedThrough;
        queryClient.setQueryData<number>(queryKeys.providerUsage.creditRevokedThrough(scope),
          current => Math.max(current ?? 0, order));
      }
      if (reconciliation.gap && !awaitingRecovery) beginRecovery();
      if (reconciliation.gap || envelope.replayed || changesPhaseEvidence) {
        const interruptedContinuity = Boolean(reconciliation.gap || envelope.replayed);
        markPhaseEvidenceStale(interruptedContinuity
          ? undefined : "projectId" in event ? event.projectId : undefined);
      }
      const deletedProjectId = reconcileDeletedProjectEvent(
        envelope,
        (projectId, at) => onProjectDeleted.current?.(projectId, at),
      );
      let preferenceDirectoryKinds: ReturnType<
        typeof changedWorkspaceDirectoryKinds
      > = [];
      let preferenceStarsChanged = false;
      if (event.type === "preferences_updated") {
        invalidate(queryKeys.notifications.all);
        const previousPreferences = queryClient.getQueryData<
          WorkspacePreferencesDto
        >(queryKeys.workspacePreferences.all);
        preferenceDirectoryKinds = changedWorkspaceDirectoryKinds(
          previousPreferences,
          event.preferences,
        );
        preferenceStarsChanged = workspaceResourceStarsChanged(
          previousPreferences,
          event.preferences,
        );
        queryClient.setQueryData(
          queryKeys.workspacePreferences.all,
          options.projectPreferences?.(event.preferences) ?? event.preferences,
        );
      }
      if (reconciliation.gap) {
        invalidateAll();
        schedulePhaseReconciliation(true);
        return;
      }
      // Replayed workspace events are historical catch-up. Reconcile on a
      // fixed window: a quiet-period debounce can postpone an open Chat
      // indefinitely while a busy Agent keeps producing replay events. After
      // the first prompt refresh, cap global reconciliation to one per five
      // seconds so a long replay cannot recreate the request storm.
      if (envelope.replayed) {
        if (event.type === "conversation_changed") scheduleReplayChat([event.conversationId]);
        else if (event.type === "message_delivery_changed") scheduleReplayChat(event.conversationIds, true);
        replayReconcileTimer ??= setTimeout(() => {
          replayReconcileTimer = undefined;
          lastReplayReconcileAt = Date.now();
          invalidateAll();
          schedulePhaseReconciliation(true);
        }, Math.max(500, lastReplayReconcileAt + 5_000 - Date.now()));
        return;
      }
      if (workspaceEventInvalidatesGlobalSearch(event)) communicationRefresh.schedule(queryKeys.globalSearch.all);
      if (workspaceEventInvalidatesInbox(event)) communicationRefresh.schedule(queryKeys.inboxAll);
      if (workspaceEventChangesResourceRecency(event) || preferenceStarsChanged) {
        workspaceRecencyInvalidator.schedule();
        // User navigation, authored Chat changes, and terminal lifecycle
        // changes stay responsive; only sustained operational output waits for
        // the bounded refresh window.
        if (event.type !== "agent_event" && event.type !== "coordination_changed"
            || (event.type === "agent_event" && event.category === "lifecycle")) {
          workspaceRecencyInvalidator.flush();
        }
      }
      if (event.type === "resource_used" && event.kind === "conversation") directoryInvalidator.schedule("conversation");
      if (event.type === "resource_used" && event.kind === "branch") communicationRefresh.schedule(["branches"]);
      if (event.type === "preferences_updated") {
        engineStatusRefresh.schedule();
        for (const kind of preferenceDirectoryKinds) {
          directoryInvalidator.schedule(kind);
        }
      } else if (event.type === "project_changed") {
        directoryInvalidator.schedule("project", event.projectId);
        if (event.action !== "used") directoryInvalidator.schedule("agent", event.projectId);
      } else if (event.type === "conversation_changed") {
        if (event.action === "deleted") {
          publishChatRemoval(event.conversationId);
          onConversationDeleted.current?.(event.projectId, event.conversationId);
          communicationRefresh.schedule(["chat-archives"]);
          // The notice can lose product visibility as soon as its owner is deleted.
          communicationRefresh.schedule(queryKeys.notifications.all);
          communicationRefresh.schedule(queryKeys.branchesHome.all);
        }
        directoryInvalidator.schedule("conversation", event.projectId);
        directoryInvalidator.schedule("project", event.projectId);
        if (event.action === "updated" || event.action === "deleted") directoryInvalidator.schedule("agent", event.projectId, true);
      } else if (workspaceAgentEventChangesPhase(event)) {
        if (event.category === "lifecycle") {
          directoryInvalidator.schedule("project", event.projectId);
          directoryInvalidator.schedule("conversation", event.projectId);
        }
      }
      if (event.type === "provider_status_changed") {
        if (!event.usageCreditsInvalidated || event.authenticationObserved) engineStatusRefresh.schedule();
        return;
      }
      if (event.type === "preferences_updated") return;
      if (event.type === "project_changed") {
        if (event.action !== "used") { invalidate(["assistant-status"]); invalidate(["output-app"]); }
        invalidate(queryKeys.projects.all);
        if (event.action !== "used") {
          invalidate(queryKeys.agents.project(event.projectId));
          invalidate(queryKeys.agents.inbox);
          invalidate(queryKeys.agents.detailAll);
        }
        // Mark collapsed sibling pages stale as ownership may have changed,
        // while refetching only pages that are currently visible.
        invalidate(queryKeys.agents.organizationProject(event.projectId));
        if (deletedProjectId) {
          invalidate(queryKeys.notifications.all);
          invalidate(queryKeys.globalSearch.all);
        }
      }
      else if (event.type === "conversation_changed") {
        for (const queryKey of conversationChangedQueryKeys(event)) {
          communicationRefresh.schedule(queryKey);
        }
      } else if (event.type === "draft_changed" || event.type === "draft_conflict") invalidate(queryKeys.conversationDraft.prefix(event.conversationId));
      else if (event.type === "queued_message_changed") {
        invalidate(queryKeys.queuedMessages.conversation(event.conversationId));
        invalidate(queryKeys.queuedMessages.agentsAll);
        invalidate(queryKeys.conversations.detailPrefix(event.conversationId));
      }
      else if (event.type === "message_delivery_changed") {
        invalidateForBrowserPage(
          queryClient,
          queryKeys.agents.detailPrefix(event.agentId),
        );
        invalidate(queryKeys.queuedMessages.agent(event.agentId));
        if (event.conversationIds) {
          for (const conversationId of event.conversationIds) {
            invalidate(queryKeys.conversations.detailPrefix(conversationId));
            invalidate(queryKeys.conversations.activeDeliveryReceiptsPrefix(conversationId));
            invalidate(queryKeys.queuedMessages.conversation(conversationId));
            invalidate(queryKeys.conversations.targetedNextRun(conversationId));
          }
          collaborationChatInvalidator.schedule(event.conversationIds);
        } else {
          invalidate(queryKeys.conversations.detailAll);
          invalidate(queryKeys.conversations.activeDeliveryReceiptsAll);
          collaborationChatInvalidator.schedule();
        }
        agentWorkInvalidator.schedule(event.projectId);
        agentWorkInvalidator.flush();
      }
      else if (event.type === "coordination_changed") {
        agentDetailInvalidator.schedule(event.agentId);
        queueAgentRoster(event.projectId);
        agentWorkInvalidator.schedule(event.projectId);
        collaborationChatInvalidator.schedule(event.conversationIds);
        for (const conversationId of event.conversationIds ?? []) {
          invalidate(queryKeys.conversations.targetedNextRun(conversationId));
        }
      }
      else if (event.type === "agent_event") {
        if (["voice_reply", "agent_lifecycle", "memory_changed", "session_reset"].includes(event.eventType)) {
          window.dispatchEvent(new CustomEvent("ponderosa:reply-hint", { detail: event }));
        }
        if (event.eventType === "voice_reply" || event.eventType === "memory_changed") return;
        if (workspaceEventUpdatesLiveProgress(event)) {
          for (const id of event.conversationIds) pendingProgressChats.add(id);
          publicProgressRefresh.schedule();
        }
        if (!hasLiveAgentStream(event.agentId)) {
          agentDetailInvalidator.schedule(event.agentId);
        }
        for (const queryKey of fileActivityConversationQueryKeys(event)) {
          invalidate(queryKey);
        }
        if (workspaceAgentEventChangesPhase(event)) {
          queueAgentRoster(event.projectId);
        }
        if (event.category === "lifecycle") {
          engineStatusRefresh.schedule();
          collaborationChatInvalidator.schedule(event.conversationIds);
          agentWorkInvalidator.schedule(event.projectId);
          agentWorkInvalidator.flush();
          agentDetailInvalidator.flush();
        }
        if (event.category === "file" || event.category === "artifact" || event.category === "task") {
          pendingTaskProjects.add(event.projectId);
          taskProjectionRefresh.schedule(event.category !== "task");
        }
        if (event.category === "usage") invalidate(queryKeys.tokenUsage.all);
      }
      else if (event.type === "usage_changed") {
        invalidate(queryKeys.tokenUsage.all);
        providerUsageRefresh.schedule();
      }
      else if (event.type === "runtime_capabilities_changed") {
        pendingCapabilityProjects.add(event.projectId);
        const urgent = Date.now() >= nextCapabilityUrgentAt;
        if (urgent) nextCapabilityUrgentAt = Date.now() + 5_000;
        capabilityRefresh.schedule(urgent);
      }
      else if (event.type === "notification_changed") {
        if (event.decisionId) {
          // Needs Action is interactive; its rare Decision transitions should
          // not wait behind routine unread-update traffic.
          notificationRefresh.dispose();
          invalidate(queryKeys.notifications.all);
        } else notificationRefresh.schedule();
        if (event.decisionId && event.conversationId) {
          decisionConversationInvalidator.schedule(event.conversationId);
        }
        if (event.decisionId) agentWorkInvalidator.schedule(event.projectId);
      }
      if (changesPhaseEvidence) {
        // Coordination may arrive continuously across many Agents. Give the
        // first change prompt feedback, then use the bounded trailing refresh
        // until the next window; terminal lifecycle changes stay prompt.
        const coordinationUrgent = event.type === "coordination_changed"
          && Date.now() >= nextCoordinationUrgentAt;
        if (coordinationUrgent) nextCoordinationUrgentAt = Date.now() + 5_000;
        schedulePhaseReconciliation(coordinationUrgent
          || (event.type === "agent_event" && event.category === "lifecycle"));
      }
    };
    let subscription: StreamSubscription | undefined;
    let subscriptionGeneration = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let instanceMismatchDelay = INSTANCE_MISMATCH_INITIAL_DELAY_MS;
    const foregroundWarning = createForegroundTimer(() => {
      if (stopped) return;
      if (!transportCaughtUp()) setConnection(current => ({ ...current,
        status: current.lastSuccessfulSyncAt ? "stale" : "unavailable", prolongedDisconnect: true,
        retrying: false, announcement: "Live workspace updates are unavailable.",
        diagnostics: { ...diagnostics } }));
    }, STALE_NOTICE_DELAY_MS);
    const clearConnectionTimers = () => foregroundWarning.clear();
    const beginRecovery = (cancelPending = false) => {
      recoveryGeneration += 1;
      markPhaseEvidenceStale();
      for (const query of activePhaseQueries()) recoveryQueries.add(query);
      // A hung pre-boundary read must not trap a manual retry or resume. This
      // cancels read queries only, preserving their last data and runtime work.
      if (cancelPending) void queryClient.cancelQueries({ predicate: query => recoveryQueries.has(query) });
      awaitingRecovery = true;
      foregroundWarning.start();
    };
    const noteDisconnect = () => {
      if (stopped || disconnected) return;
      disconnected = true;
      diagnostics.disconnects += 1;
      beginRecovery(true);
      if (connectedOnce) cancelPreBoundaryReads();
      setConnection(current => ({ ...current, status: current.prolongedDisconnect ? current.status
        : connectedOnce ? "reconnecting" : "connecting", phaseEvidenceFresh: false }));
    };
    const noteConnected = () => {
      if (disconnected || !connectedOnce) engineStatusRefresh.schedule();
      disconnected = false;
      beginRecovery();
      replayStartedAt = Date.now();
      setConnection(current => ({ ...current,
        status: current.prolongedDisconnect ? current.status : "connecting",
        phaseEvidenceFresh: false, announcement: undefined }));
      connectedOnce = true;
    };
    const connect = (lastSeenId: number) => {
      if (stopped) return;
      const owner = ++subscriptionGeneration;
      const isCurrent = () => !stopped && owner === subscriptionGeneration;
      const nextSubscription = api.subscribeWorkspace(lastSeenId, {
        onEvent: envelope => { if (isCurrent()) apply(envelope); },
        onCursor: through => {
          if (!isCurrent() || through <= cursor.current) return;
          const finishingReplay = phaseCatchUpCursor !== undefined
            && cursor.current < phaseCatchUpCursor && through >= phaseCatchUpCursor;
          cursor.current = through;
          persistWorkspaceCursor(through, instanceId.current ?? undefined);
          if (finishingReplay) schedulePhaseReconciliation(true);
        },
        onStatus: (status) => {
          if (!isCurrent()) return;
          const changedInstance = Boolean(
            instanceId.current && instanceId.current !== status.instanceId,
          );
          if (changedInstance) {
            disconnected = true;
            beginRecovery(true);
            setConnection(current => ({ ...current, status: current.prolongedDisconnect ? current.status : "reconnecting",
              phaseEvidenceFresh: false }));
            phaseCatchUpCursor = undefined;
            cursor.current = 0;
            instanceId.current = status.instanceId;
            persistWorkspaceCursor(0, status.instanceId);
            cancelPreBoundaryReads();
            subscriptionGeneration += 1;
            subscription = undefined;
            nextSubscription.close();
            if (!reconnectTimer) {
              const delay = instanceMismatchDelay;
              instanceMismatchDelay = Math.min(
                instanceMismatchDelay * 2,
                INSTANCE_MISMATCH_MAX_DELAY_MS,
              );
              reconnectTimer = setTimeout(() => {
                reconnectTimer = undefined;
                connect(0);
              }, delay);
            }
            return;
          }
          markPhaseEvidenceStale();
          phaseCatchUpCursor = status.cursor;
          noteConnected();
          window.dispatchEvent(new CustomEvent("ponderosa:reply-hint"));
          instanceMismatchDelay = INSTANCE_MISMATCH_INITIAL_DELAY_MS;
          if (status.snapshot) cursor.current = status.cursor;
          else if (status.reset || cursor.current > status.cursor) cursor.current = 0;
          if (status.snapshot || status.reset) {
            // A pre-baseline HTTP result must not overwrite the new snapshot.
            // Include preferences and other bootstrap reads as well as Chats.
            const generation = recoveryGeneration;
            const phaseOwned = new Set(phaseQueries());
            const bootstrapReads = { predicate: (query: Query) => !query.meta?.skipStreamRefresh && !phaseOwned.has(query) };
            resumeReadsPending = false;
            void queryClient.cancelQueries({predicate: query => bootstrapReads.predicate(query)
              && !(query.state.fetchFailureReason instanceof ApiRequestError && query.state.fetchFailureReason.status === 429)}).then(() => {
              if (!isCurrent() || generation !== recoveryGeneration) return;
              void queryClient.invalidateQueries({ ...bootstrapReads, refetchType: browserPageIsVisible() ? "active" : "none" }, {cancelRefetch:false});
              schedulePhaseReconciliation(true);
            });
          }
          instanceId.current = status.instanceId;
          persistWorkspaceCursor(cursor.current, status.instanceId);
          schedulePhaseReconciliation(true);
        },
        onError: () => { if (isCurrent()) noteDisconnect(); },
      });
      subscription = nextSubscription;
    };
    for (const query of observedActivePhaseQueries) watchPhaseRead(query);
    foregroundWarning.start();
    if (retryGeneration > 0) beginRecovery(true);
    connect(cursor.current);
    return () => {
      stopped = true;
      communicationRefresh.dispose();
      subscription?.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      foregroundWarning.dispose();
      for (const timer of phaseReadTimers.values()) timer.dispose();
      phaseReadTimers.clear();
      if (replayReconcileTimer) clearTimeout(replayReconcileTimer);
      if (replayChatTimer) clearTimeout(replayChatTimer);
      phaseRefresh.dispose();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubscribePhaseQueryCache();
      directoryInvalidator.dispose();
      agentWorkInvalidator.dispose();
      agentDetailInvalidator.dispose();
      pendingRosterProjects.clear();
      workspaceRecencyInvalidator.dispose();
      collaborationChatInvalidator.dispose();
      decisionConversationInvalidator.dispose();
      publicProgressRefresh.dispose();
      notificationRefresh.dispose();
      providerUsageRefresh.dispose();
      engineStatusRefresh.dispose();
      taskProjectionRefresh.dispose();
      pendingTaskProjects.clear();
      capabilityRefresh.dispose();
      pendingCapabilityProjects.clear();
    };
  }, [paused, queryClient, retryGeneration]);
  if (paused) return { status: "connecting", phaseEvidenceFresh: false, prolongedDisconnect: false };
  return { ...connection, retry: () => {
    if (connection.retrying) return;
    setConnection(current => ({ ...current, status: "reconnecting", phaseEvidenceFresh: false,
      retrying: true, retryStartedAt: new Date().toISOString(), prolongedDisconnect: true,
      announcement: "Checking the live workspace connection." }));
    setRetryGeneration(value => value + 1);
  } };
}

export { createWorkspaceRecencyInvalidator, workspaceEventChangesResourceRecency };
