import { ChatArchiveDialog } from "./ChatArchiveDialog";
import {productApiPath} from "../api/productScope";
import {WorkspaceQueryError} from "./WorkspaceQueryError";
import {workspaceRead} from "../workspaceAvailability";
import { loadAgentWorkInspector } from "../projectShellLoader";
import {WorkspaceReadOnlyContext, useWorkspaceReadOnly} from "./WorkspaceReadOnlyContext";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Stack,
  Typography,
} from "@mui/material";
import type {
  AgentHealthDto,
  EngineDto,
  ConversationDto,
  ProjectDto,
  ProjectEngineCapabilitiesDto,
  ResponseFileActivityDto,
  AgentDto,
  ConversationMessageDto,
  WorkspacePreferencesDto,
  QueuedConversationMessageDto,
} from "@ponderosa/core";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { normalizeResetPages } from "../collections";
import { providerAvailabilityMessage } from "../providerAvailability";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../api";
import { providerCommandResultSx, providerCommandResultText } from "../providerCommandResult";
import type { AgentStatus } from "../agents";
import {
  useAgents,
  useConversation,
  useNotifications,
  useProjects,
  useWorkspacePreferences,
} from "../hooks/queries";
import {
  engineIsAvailable,
  voiceEligibleAgents,
  engineUnavailableReason,
  resolveConversationEngine,
  resolveRuntimeSelection,
} from "../conversationEngine";
import {
  agentIdForMentionHandle,
} from "../mentions";
import { Composer } from "./chat/Composer";
import { QueuedMessageTray } from "./chat/QueuedMessageTray";
import { ChatSurface } from "./chat/ChatSurface";
import { OutgoingMessageProvider } from "./chat/OutgoingMessage";
import { buildMarkdownTranscript } from "../chatTranscript";
import { ComposerRuntimeSelector } from "./ComposerRuntimeSelector";
import { TargetedNextRunReceipts } from "./TargetedNextRunReceipts";
import { queryKeys } from "../queryKeys";
import type { AgentsTab } from "./AgentsTab";
import { RecoverableLazyRoute } from "./RecoverableLazyRoute";
import type { ConversationDetailView, ConversationHeaderAction } from "../routing";
import {
  conversationComposerRuntime,
  reconcileQueuedProjectMessages,
} from "./ConversationView.helpers";
import {
  CollaborationTimeline,
  ConversationHeader,
  MainConversationTimeline,
} from "./ConversationView.parts";
import { ConversationDialogs } from "./ConversationView.dialogs";
import {
  useConversationActiveViewPersistence,
  useConversationActiveViewState,
  useConversationResetEffect,
} from "./useConversationActiveView";
import {
  useConversationMessageFocusCleanup,
  useConversationMessageFocusEffect,
  useConversationMessageFocusRefs,
} from "./useConversationMessageFocus";
import { useConversationNotificationVisibility } from "./useConversationNotificationVisibility";
import { useConversationHistory, type ConversationHistorySnapshot } from "./useConversationHistory";
import { useConversationMessagingController } from "./useConversationMessagingController";
import { ProviderFailureBanner } from "./ProviderFailureBanner";
import { useMutationNotification, MutationErrorDetails } from "./MutationNotifications";
import { deletionCleanupNotice } from "./deletionCleanupNotice";
import { ChatWorkingAgents } from "./ConversationComposerStatus";
import {
  resolveMessageMentionText,
} from "./chat/ChatMessages";
import { ConversationFilesResults } from "./ConversationFilesResults";
import { ChatComposerDock } from "./chat/ChatComposerDock";
import { CollectionStateFeedback } from "./CollectionPrimitives";
import type { WorkspaceDirectoryRequestState } from "../hooks/useWorkspaceDirectory";
import { ChatContextSettings } from "./ChatContextSettings";
import { ChatDecisionPanel } from "./decisions/ChatDecisionPanel";

import { chatStateKey, conversationScrollKey } from "../chatState";
import { publishUpdatedAgent, refreshAgentRuntime } from "../conversationAgentCache";
import { pendingRuntimeSelection, runtimeMutationKey, runtimeMutationOptions, runtimeFeedbackKey, useRuntimeControls, useRuntimeSaving } from "../hooks/useRuntimeControls";

const loadConversationAgents = () => import("./AgentsTab").then(module => ({ default: module.AgentsTab }));
function ConversationAgentsPanel(props: ComponentProps<typeof AgentsTab>): JSX.Element {
  return <RecoverableLazyRoute load={loadConversationAgents} componentProps={props} />;
}

export function ConversationView({
  titleControl,
  conversationId,
  focusMessageId,
  initialView,
  historySnapshot,
  initialAction,
  onViewChange,
  onClearMessageFocus,
  engines,
  engineCapabilities,
  statusByAgentId,
  healthByAgentId,
  projectAgents,
  onOpenProject,
  onOpenProjectBrowser,
  onOpenAgent,
  onOpenVoiceReply,
  onOpenProviderError,
  onAgentsDeleted,
  onOpenReview,
  onOpenBrowser,
  onOpenFileActivity,
  onNewAgent,
  onDeleted,
}: {
  titleControl?: ReactNode;
  conversationId: string;
  focusMessageId?: string;
  initialView?: ConversationDetailView;
  historySnapshot: React.MutableRefObject<ConversationHistorySnapshot | undefined>;
  initialAction?: ConversationHeaderAction;
  onViewChange?(view: ConversationDetailView): void;
  onClearMessageFocus(): void;
  engines: EngineDto[];
  engineCapabilities: ProjectEngineCapabilitiesDto[];
  statusByAgentId: Map<string, AgentStatus>;
  healthByAgentId: Map<string, AgentHealthDto>;
  projectAgents: AgentDto[];
  onOpenProject(): void;
  onOpenProjectBrowser(): void;
  onOpenAgent(
    agentId: string,
    view?: "technical" | "settings",
    technicalFocusId?: string,
  ): void;
  onOpenVoiceReply?(agentId: string, messageId?: string, draft?: { id: string; text: string }): boolean | void;
  onOpenProviderError?(agentId: string, runId: string, activityId?: string): void;
  onAgentsDeleted(agentIds: string[]): void;
  onOpenReview?(agentId: string, executionId?: string): void;
  onOpenBrowser(agentId: string, runId: string): void;
  onOpenFileActivity?(agentId: string, file: ResponseFileActivityDto): void;
  onNewAgent(master: ConversationDto, managerAgentId?: string): void;
  preferences: WorkspacePreferencesDto;
  onPreferences(patch: Partial<WorkspacePreferencesDto>): void;
  onDeleted(): void;
}): JSX.Element {
  const workflowAuditOnly=useWorkspaceReadOnly();
  const queryClient = useQueryClient();
  const notify = useMutationNotification();
  const runtimeNamespace=productApiPath("/api/conversations");
  const [storedView, setActiveView] = useConversationActiveViewState(
    conversationId,
    initialView,
  );
  const detailQuery = useConversation(conversationId);
  const conversation = detailQuery.data?.conversation;
  const auditOnly = workflowAuditOnly || Boolean(conversation?.archivedAt || conversation?.archivePending);
  const activeView = auditOnly && storedView === "agents" ? "main" : storedView;
  const {
    agents,
    collaborationHistory,
    collaborationLayoutKey,
    collaborationMessages,
    collaborationQuery,
    loadOlderHistory,
    loadingOlder,
    mainHistory,
    mainTimeline,
    messages,
    olderError,
    operationalEvents,
    operationalLayoutKey,
    readingAnchors,
    restoringReadingPosition,
    setOlderCollaboration,
    setOlderMain,
  } = useConversationHistory(conversationId, activeView, detailQuery, historySnapshot, focusMessageId);
  const notificationsQuery = useNotifications();
  const markCommunicationVisible = useConversationNotificationVisibility(
    queryClient,
  );
  const preferencesQuery = useWorkspacePreferences();
  const projectsQuery = useProjects();
  const [renameOpen, setRenameOpen] = useState(false);
  const [contextSettingsOpen, setContextSettingsOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [addAgentsOpen, setAddAgentsOpen] = useState(false);
  const [agentWorkRequested, setAgentWorkOpen] = useState(false);
  const handleHeaderAction = (action: ConversationHeaderAction) => {
    if (!conversation || auditOnly) return;
    switch (action) {
      case "settings": setContextSettingsOpen(true); break;
      case "work": setAgentWorkOpen(true); break;
      case "rename": setRenameValue(conversation.title); setRenameOpen(true); break;
      case "addAgents": setAddAgentsOpen(true); break;
      case "archive": setArchiveOpen(true); break;
      case "delete": setDeleteOpen(true); break;
      case "browser": onOpenProjectBrowser(); break;
    }
  };
  const continuedAction = useRef<ConversationHeaderAction>();
  useEffect(() => {
    if (!initialAction || !conversation || continuedAction.current === initialAction) return;
    continuedAction.current = initialAction;
    handleHeaderAction(initialAction);
  }, [conversation, initialAction]);
  const agentWorkOpen = agentWorkRequested && !auditOnly;
  const collaborationVisited = useRef(activeView === "collaboration");
  const [mentionInsertRequest, setMentionInsertRequest] = useState<{
    id: string;
    text: string;
  }>();
  const [commandTargetHandle, setCommandTargetHandle] = useState<string>();
  const [commandTargetAgentId, setCommandTargetAgentId] = useState<string>();
  const [memberSearch, setMemberSearch] = useState("");
  // The runtime shown by the composer. With one exact Agent destination this
  // mirrors that Agent's durable next-Run selection; otherwise it is the
  // Chat default used for newly spawned Agents.
  const [engine, setEngine] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [speed, setSpeed] = useState("");
  const [submissionRuntimeIntent, setSubmissionRuntimeIntent] = useState(0);
  const { focusedMessage, focusedMessageHighlightDisposer } =
    useConversationMessageFocusRefs();
  useConversationResetEffect({
    collaborationVisited,
    conversationId,
    focusedMessage,
    setOlderCollaboration,
    setOlderMain,
  });
  useConversationMessageFocusCleanup(focusedMessageHighlightDisposer);

  if (activeView === "collaboration") collaborationVisited.current = true;

  useConversationActiveViewPersistence(activeView, conversationId);

  useEffect(() => {
    if (conversation?.title) document.title = `${conversation.title} · Ponderosa`;
  }, [conversation?.title]);
  const projectAgentsQuery = useAgents(conversation?.projectId);
  const routingAgents = projectAgentsQuery.data ?? agents;
  // Identity fallback is presentation only: keep routing eligibility governed
  // by the existing authoritative roster, including deletion/archive changes.
  const identityAgents = useMemo(() => [...new Map([
    ...agents,
    ...(projectAgentsQuery.data ?? []),
  ].map(agent => [agent.id, agent])).values()], [agents, projectAgentsQuery.data]);
  const activeBrowsers = useQuery({
    queryKey: queryKeys.agentBrowsers.conversation(conversation?.projectId, conversationId),
    queryFn: () => api.listActiveBrowserSessions(conversation!.projectId, conversationId),
    enabled: Boolean(conversation?.projectId),
    retry: false,
    refetchInterval: 15_000,
  });
  const targetedNextRunReceipts = useQuery({
    queryKey: queryKeys.conversations.targetedNextRun(conversationId),
    queryFn: () => api.getTargetedNextRunReceipts(conversationId, 20),
    staleTime: 5_000,
    refetchInterval: query => query.state.data?.receipts.some(receipt =>
      receipt.recipients.some(recipient => recipient.state === "pending")
    ) ? 5_000 : false,
  });
  const membersQuery = useInfiniteQuery({
    queryKey: queryKeys.conversations.members(conversationId, memberSearch),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.listConversationMembersPage(conversationId, {
        limit: 100,
        cursor: pageParam,
        search: memberSearch || undefined,
      }),
    getNextPageParam: page =>
      page.hasMore ? page.cursor : undefined,
    select: normalizeResetPages,
  });
  const membersRequest: WorkspaceDirectoryRequestState = {
    hasResolved: Boolean(membersQuery.data),
    isInitialLoading: !membersQuery.data && membersQuery.isPending,
    isRefreshing: Boolean(membersQuery.data) && membersQuery.isFetching && !membersQuery.isFetchingNextPage,
    isInitialError: !membersQuery.data && membersQuery.isError,
    isPaginationError: Boolean(membersQuery.data) && membersQuery.isFetchNextPageError,
    isRefreshError: Boolean(membersQuery.data) && membersQuery.isRefetchError && !membersQuery.isFetchNextPageError,
    isFetchingNextPage: membersQuery.isFetchingNextPage,
    hasNextPage: Boolean(membersQuery.hasNextPage),
    retry: () => membersQuery.refetch({ cancelRefetch: false }),
    fetchNextPage: membersQuery.fetchNextPage,
  };
  const conversationAgents = useMemo(() => {
    const byId = new Map<string, AgentDto>();
    if (!memberSearch) {
      for (const agent of detailQuery.data?.agents ?? []) byId.set(agent.id, agent);
    }
    for (const page of membersQuery.data?.pages ?? []) {
      for (const agent of page.items) byId.set(agent.id, agent);
    }
    return [...byId.values()];
  }, [detailQuery.data?.agents, memberSearch, membersQuery.data?.pages]);
  const commandTargetMembersQuery = useQuery({
    queryKey: queryKeys.conversations.members(
      conversationId,
      commandTargetHandle ? "target:" + commandTargetHandle : "",
    ),
    queryFn: () =>
      api.listConversationMembersPage(conversationId, {
        limit: 100,
        search: commandTargetHandle?.replaceAll("-", " "),
      }),
    enabled: Boolean(commandTargetHandle && !commandTargetAgentId),
    staleTime: 30_000,
  });
  const commandTargetAgents = useMemo(() => {
    if (!commandTargetHandle) return [];
    const byId = new Map(conversationAgents.map(agent => [agent.id, agent]));
    for (const agent of commandTargetMembersQuery.data?.items ?? []) {
      byId.set(agent.id, agent);
    }
    return [...byId.values()].filter(
      agent =>
        agent.handle.toLocaleLowerCase() ===
        commandTargetHandle.toLocaleLowerCase(),
    );
  }, [commandTargetHandle, commandTargetMembersQuery.data?.items, conversationAgents]);
  const structurallySelectedCommandTarget = commandTargetAgentId
    ? agents.find(
        agent => agent.id === commandTargetAgentId,
      )
    : undefined;
  const commandTargetAgent =
    structurallySelectedCommandTarget ??
    (commandTargetAgents.length === 1 ? commandTargetAgents[0] : undefined);
  const commandCapabilitiesQuery = useQuery({
    queryKey: queryKeys.engines.capabilitySelection(
      conversation?.projectId,
      commandTargetAgent?.id,
      commandTargetAgent?.activeEngine,
      commandTargetAgent?.model,
    ),
    queryFn: () =>
      api.getEngineCapabilities(conversation!.projectId, {
        agentId: commandTargetAgent!.id,
        engineId: commandTargetAgent!.activeEngine,
        model: commandTargetAgent!.model,
      }),
    enabled: Boolean(conversation?.projectId && commandTargetAgent),
    staleTime: 10_000,
  });
  useConversationMessageFocusEffect({
    activeView,
    collaborationMessages,
    collaborationQuery,
    conversationId,
    detailQuery,
    focusedMessage,
    focusedMessageHighlightDisposer,
    focusMessageId: focusMessageId?.startsWith('decision:') ? undefined : focusMessageId,
    initialView,
    messages,
    setActiveView,
    setOlderCollaboration,
    setOlderMain,
  });
  useEffect(() => {
    if (!focusMessageId?.startsWith('decision:')) return;
    setAgentWorkOpen(false); setActiveView('main');
  }, [conversationId, focusMessageId]);
  // Persist the selection so "the model selected for this conversation" survives
  // reloads and prefills the New Agent dialog.
  const runtimeTargetAgentId = commandTargetAgent?.id;
  const runtimeOwner = commandTargetAgent ? `agent:${commandTargetAgent.id}` : `conversation:${conversationId}`;
  const runtimeSaving = useRuntimeSaving(runtimeOwner);
  const persistDefaults = useMutation({
    ...runtimeMutationOptions(`conversation:${conversationId}`,notify),
    mutationFn: ({ conversationId, ...patch }: {
      conversationId: string;
      defaultEngine?: EngineDto["id"];
      defaultModel?: string | null;
      defaultEffort?: string | null;
      defaultSpeed?: string | null;
    }) => api.updateConversation(conversationId, patch),
    onSuccess: updated => {
      notify({key:runtimeFeedbackKey(`conversation:${updated.id}`,runtimeNamespace),message:"",dismiss:true});
      queryClient.setQueriesData<unknown>(
        { queryKey: queryKeys.conversations.detailPrefix(updated.id) },
        (current: unknown) => current && typeof current === "object" && "conversation" in current
          ? { ...current, conversation: updated }
          : current,
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.conversations.all,
      });
    },
    onSettled: (_updated, _error, variables) => queryClient.invalidateQueries({
      queryKey: queryKeys.conversations.detailPrefix(variables.conversationId),
    }),
  });
  const saveRuntimeDefaults = (patch: Omit<Parameters<typeof persistDefaults.mutate>[0], "conversationId">) => {
    // Carry only still-pending explicit overrides forward. If a prior model or
    // engine save fails, a later effort save still represents the user's intent
    // without pinning fields they left inherited.
    const queued = queryClient.getMutationCache().findAll({
      mutationKey: runtimeMutationKey(`conversation:${conversationId}`,runtimeNamespace), exact: true, status: "pending",
    });
    persistDefaults.mutate(Object.assign({}, ...queued.map(item => item.state.variables), { conversationId, ...patch }));
  };

  const persistTargetRuntime = useMutation({
    ...runtimeMutationOptions(`agent:${runtimeTargetAgentId ?? ""}`,notify),
    mutationFn: ({
      agentId,
      activeEngine,
      model,
      effort,
      speed,
    }: {
      agentId: string;
      activeEngine: EngineDto["id"];
      model: string | null;
      effort: string | null;
      speed: string | null;
    }) => api.updateAgent(agentId, { activeEngine, model, effort, speed }),
    onSuccess: updated => {
      notify({key:runtimeFeedbackKey(`agent:${updated.id}`,runtimeNamespace),message:"",dismiss:true});
      publishUpdatedAgent(queryClient, updated);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.agents.project(updated.projectId),
      });
    },
    onSettled: (_updated, _error, variables) => refreshAgentRuntime(queryClient, variables.agentId),
  });

  const hydratedRuntimeOwner = useRef<string>();
  useEffect(() => {
    if ((runtimeSaving && hydratedRuntimeOwner.current === runtimeOwner) || !conversation || !preferencesQuery.data || !projectsQuery.data) return;
    const project = projectsQuery.data.find(
      candidate => candidate.id === conversation.projectId,
    );
    const source = commandTargetAgent
      ? {
          engine: commandTargetAgent.activeEngine,
          model: commandTargetAgent.model,
          effort: commandTargetAgent.effort,
          speed: commandTargetAgent.speed,
        }
      : {
          engine: conversation.defaultEngine ?? project?.defaultEngine,
          model: conversation.defaultModel,
          effort: conversation.defaultEffort,
          speed: conversation.defaultSpeed,
        };
    const selection = { ...source, ...pendingRuntimeSelection(queryClient, runtimeOwner) };
    const resolvedEngine = resolveConversationEngine(selection.engine, engines);
    const selectedEngine = engines.find(
      candidate => candidate.id === resolvedEngine,
    );
    if (!resolvedEngine || !selectedEngine) return;
    const resolved = resolveRuntimeSelection(
      selectedEngine,
      preferencesQuery.data,
      project,
      {
        model: selection.model ?? undefined,
        effort: selection.effort ?? undefined,
        speed: selection.speed ?? undefined,
      },
    );
    hydratedRuntimeOwner.current = runtimeOwner;
    setEngine(resolvedEngine);
    setModel(resolved.model);
    setEffort(resolved.effort);
    setSpeed(resolved.speed ?? "");
  }, [
    conversation?.defaultEffort,
    conversation?.defaultEngine,
    conversation?.defaultModel,
    conversation?.defaultSpeed,
    conversation?.id,
    conversation?.projectId,
    commandTargetAgent?.activeEngine,
    commandTargetAgent?.effort,
    commandTargetAgent?.model,
    commandTargetAgent?.speed,
    engines,
    preferencesQuery.data,
    projectsQuery.data,
    runtimeOwner,
    runtimeTargetAgentId,
    runtimeSaving,
  ]);

  const rename = useMutation({
    mutationFn: (title: string) =>
      api.updateConversation(conversationId, { title }),
    onSuccess: () => {
      invalidate();
      setRenameOpen(false);
    },
  });
  const titleGenerationRequested = useRef<string>();
  const generateTitle = useMutation({
    mutationFn: () => api.generateConversationTitle(conversationId),
    onSuccess: result => {
      if (result.generated) invalidate();
    },
  });
  useEffect(() => {
    if (
      auditOnly || !/^New Chat$/i.test(conversation?.title ?? "") ||
      titleGenerationRequested.current === conversationId
    )
      return;
    const hasOperatorMessage = messages.some(
      message => message.role === "user",
    );
    if (!hasOperatorMessage) return;
    titleGenerationRequested.current = conversationId;
    generateTitle.mutate();
  }, [auditOnly, conversation?.title, conversationId, generateTitle, messages]);

  const deleteConversation = useMutation({
    mutationFn: (expectedAgentIds: string[]) => api.deleteConversation(conversationId, expectedAgentIds),
    onSuccess: (result) => {
      const message = deletionCleanupNotice("Chat", result);
      if (message) notify({ message, severity: "warning", persistent: true, key: `chat-cleanup:${conversationId}` });
      if (!result.deleted) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.conversations.all });
        setDeleteOpen(false);
        return;
      }
      queryClient.removeQueries({
        queryKey: queryKeys.conversations.detailPrefix(conversationId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.conversations.all,
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.agents.project(conversation?.projectId),
      });
      setDeleteOpen(false);
      onDeleted();
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: ["chat-deletion-agents", conversationId] });
    },
  });

  const activeEngine = engines.find(candidate => candidate.id === engine);
  const composerCapabilitiesQuery = useQuery({
    queryKey: queryKeys.engines.capabilitySelection(conversation?.projectId, undefined, activeEngine?.id, model || undefined),
    queryFn: () => api.getEngineCapabilities(conversation!.projectId, {
      engineId: activeEngine!.id, model: model || undefined, refresh: true,
    }),
    enabled: false,
    retry: false,
  });
  const project = conversation
    ? projectsQuery.data?.find(
        (candidate: ProjectDto) => candidate.id === conversation.projectId,
      )
    : undefined;
  const selectedRuntime = useRuntimeControls({
    engine: activeEngine,
    preferences: preferencesQuery.data,
    project,
    selection: { model, effort, speed },
    onChange: next => {
      setModel(next.model);
      setEffort(next.effort);
      setSpeed(next.speed ?? "");
    },
  });
  const agentTitle = useCallback(
    (agentId: string | undefined): string =>
      identityAgents.find(agent => agent.id === agentId)?.title ?? "Agent",
    [identityAgents],
  );
  const agentHandle = useCallback(
    (agentId: string | undefined): string =>
      identityAgents.find(agent => agent.id === agentId)?.handle ?? "Agent",
    [identityAgents],
  );
  const {
    cancelOperationError,
    cancelOperationPending,
    cancelOperationTargets,
    cancelQueued,
    editQueued,
    invalidate,
    operationRunning,
    plainTextOnly,
    queuedMessageFailure,
    queuedMessageNotice,
    queuedMessagesQuery,
    setQueuedMessageNotice,
    setStopConfirmation,
    steerQueued,
    stopConfirmation,
    stopOperation,
    submit,
  } = useConversationMessagingController({
    conversationId,
    conversation,
    agents,
    detailAgents: detailQuery.data?.agents ?? [],
    routingAgents,
    engines,
    engine,
    model,
    effort,
    speed,
    healthByAgentId,
    messages,
    agentTitle,
  });
  const reconciledQueuedMessages = useMemo(
    () => reconcileQueuedProjectMessages(
      mainTimeline,
      queuedMessagesQuery.data ?? [],
    ),
    [mainTimeline, queuedMessagesQuery.data],
  );
  const queuedAttachmentNames = useCallback((queued: QueuedConversationMessageDto) =>
    messages.find(message => message.id === queued.messageId || message.communicationEventId === queued.messageId)?.attachments?.map(attachment => attachment.name), [messages]);
  const steerQueuedMessage = useCallback((message: QueuedConversationMessageDto) =>
    steerQueued.mutateAsync({ deliveryId: message.deliveryId, targetAgentId: message.targetAgentId }), [steerQueued.mutateAsync]);
  const editQueuedMessage = useCallback((message: QueuedConversationMessageDto, text: string) =>
    editQueued.mutateAsync({ deliveryId: message.deliveryId, targetAgentId: message.targetAgentId, text }), [editQueued.mutateAsync]);
  const deleteQueuedMessage = useCallback((message: QueuedConversationMessageDto) =>
    cancelQueued.mutateAsync(message.deliveryId), [cancelQueued.mutateAsync]);
  const visibleMainTimeline = reconciledQueuedMessages.timeline;
  const visibleMessageLayoutKey = visibleMainTimeline
    .map(entry => entry.id)
    .join(":");
  const agentIdForHandle = useCallback(
    (handle: string): string | undefined =>
      agentIdForMentionHandle(agents, handle),
    [agents],
  );
  const mentionAgent = useCallback(
    (agentId: string) => {
      setMentionInsertRequest({
        id: String(Date.now()),
        text: `#${agentHandle(agentId)} `,
      });
    },
    [agentHandle],
  );
  const lastContinuationDestination = useMemo(() => {
    const message = [...messages]
      .reverse()
      .find(candidate => candidate.authorAgentId !== undefined);
    const agentId = message?.authorAgentId ?? (
      message?.directMessageAgents?.length === 1
        ? message.directMessageAgents[0]!.id
        : undefined
    );
    const agent = agentId
      ? routingAgents.find(candidate => candidate.id === agentId)
      : undefined;
    return agent && message
      ? {
          agent,
          selectionKey: `${agent.id}:${message.id}`,
        }
      : undefined;
  }, [routingAgents, messages]);
  const transcriptMessage = useCallback((message: ConversationMessageDto) => ({
    author: message.authorAgentId
      ? agentTitle(message.authorAgentId)
      : message.role === "system" ? "System" : "You",
    text: resolveMessageMentionText(message.text, message.agentMentions),
    createdAt: message.createdAt,
    attachments: message.attachments,
    document: message.document,
  }), [agentTitle]);
  // Transcript formatting resolves bound prose mentions across the loaded page.
  // Do that only for the explicit Copy/Download action, not every Chat render.
  const mainTranscriptMarkdown = useCallback(
    () =>
      conversation
        ? buildMarkdownTranscript(
            conversation.title,
            messages.map(transcriptMessage),
            { hasEarlier: mainHistory.hasMore },
          )
        : "",
    [transcriptMessage, conversation?.title, messages, mainHistory.hasMore],
  );
  const collaborationTranscriptMarkdown = useCallback(
    () =>
      conversation
        ? buildMarkdownTranscript(
            `${conversation.title} — Team chat`,
            collaborationMessages.map(transcriptMessage),
            { hasEarlier: collaborationHistory.hasMore },
          )
        : "",
    [transcriptMessage, collaborationMessages, conversation?.title, collaborationHistory.hasMore],
  );

  if (detailQuery.isLoading) {
    return (
      <Box sx={{ p: 3 }}>
        <CircularProgress size={24} />
      </Box>
    );
  }

  if (detailQuery.isError && !detailQuery.data) return <WorkspaceQueryError initial read={workspaceRead(`chat:${conversationId}`,"Chat",detailQuery)}/>;

  if (!detailQuery.data || !conversation) {
    return (
      <Box sx={{ p: 2 }}>
        <Alert severity="warning">Chat not found.</Alert>
      </Box>
    );
  }

  const composerRuntime = conversationComposerRuntime(
    activeEngine,
    composerCapabilitiesQuery.data ?? engineCapabilities,
    model,
  );
  const composerCommands = commandTargetAgent &&
    engineIsAvailable(engines.find(candidate => candidate.id === commandTargetAgent.activeEngine))
    ? (commandCapabilitiesQuery.data?.find(
        item => item.engineId === commandTargetAgent.activeEngine,
      )?.commands ?? [])
    : undefined;
  const models = selectedRuntime.models;
  const efforts = selectedRuntime.efforts;
  const speeds = selectedRuntime.speeds;
  const engineReady = selectedRuntime.ready;
  const engineUnavailableMessage = selectedRuntime.modelUnavailableReason ?? (!engineReady
    ? activeEngine
      ? providerAvailabilityMessage(activeEngine)
      : "The selected provider is unavailable."
    : undefined);
  const collaborationInitiallyLoading =
    collaborationQuery.isPending &&
    collaborationMessages.length === 0 &&
    operationalEvents.length === 0;

  const transcriptTitle =
    activeView === "collaboration"
      ? `${conversation.title} — Team chat`
      : conversation.title;
  const transcriptMarkdown =
    activeView === "collaboration"
      ? collaborationTranscriptMarkdown
      : mainTranscriptMarkdown;
  const mentionHandles = [
    "broadcast",
    "everyone",
    ...routingAgents
      .map(agent => agent.handle)
      .filter(
        handle =>
          !["broadcast", "user", "everyone"].includes(
            handle.toLocaleLowerCase(),
          ),
      ),
  ];
  const mentionBindings = routingAgents
    .map(agent => ({
      projectId: conversation?.projectId ?? "",
      handle: agent.handle,
      agentId: agent.id,
      currentHandle: agent.handle,
      currentTitle: agent.title,
    }))
    .filter(binding => binding.handle &&
      !["broadcast", "user", "everyone"].includes(binding.handle.toLocaleLowerCase()));
  const busyMentionHandles = agents
    .filter(agent => statusByAgentId.get(agent.id) === "running")
    .map(agent => agent.handle);

  const resetOrChangeEngine = (next: string) => {
    setSubmissionRuntimeIntent(value => value + 1);
    const nextEngine = engines.find(candidate => candidate.id === next);
    if (!nextEngine) return;
    const resolved = resolveRuntimeSelection(
      nextEngine,
      preferencesQuery.data,
      project,
    );
    if (next === engine && resolved.model === model && resolved.effort === effort && (resolved.speed ?? "") === (speed ?? "")) return;
    setEngine(next);
    setModel(resolved.model);
    setEffort(resolved.effort);
    setSpeed(resolved.speed ?? "");
    if (commandTargetAgent) {
      persistTargetRuntime.mutate(
        {
          agentId: commandTargetAgent.id,
          activeEngine: next as EngineDto["id"],
          model: resolved.model || null,
          effort: resolved.effort || null,
          speed: resolved.speed || null,
        },
      );
    } else {
      saveRuntimeDefaults(
        {
          defaultEngine: next as EngineDto["id"],
          defaultModel: resolved.model || null,
          defaultEffort: resolved.effort || null,
          defaultSpeed: resolved.speed || null,
        },
      );
    }
  };
  const runtimeControls =
    activeView === "main" ? (
      <ComposerRuntimeSelector
        engine={engine}
        engines={engines.map(option => ({
          id: option.id,
          label: option.displayName,
          disabled: !engineIsAvailable(option),
          detail: engineUnavailableReason(option),
        }))}
        model={model}
        models={models}
        effort={effort}
        efforts={efforts}
        speed={selectedRuntime.speed}
        speeds={speeds}
        selectionKey={commandTargetAgent?.id ?? conversationId}
        scopeLabel={commandTargetAgent ? `${commandTargetAgent.title} Next Run` : undefined}
        onEngineChange={resetOrChangeEngine}
        onReset={() => { if (engine) resetOrChangeEngine(engine); }}
        onModelChange={next => {
          setSubmissionRuntimeIntent(value => value + 1);
          const resolved = selectedRuntime.selectModel(next);
          if (commandTargetAgent) {
            persistTargetRuntime.mutate(
              {
                agentId: commandTargetAgent.id,
                activeEngine: engine as EngineDto["id"],
                model: resolved.model || null,
                effort: resolved.effort || null,
                speed: resolved.speed || null,
              },
            );
          } else {
            saveRuntimeDefaults(
              {
                defaultModel: resolved.model,
                defaultEffort: resolved.effort || null,
                defaultSpeed: resolved.speed || null,
              },
            );
          }
        }}
        onEffortChange={next => {
          setSubmissionRuntimeIntent(value => value + 1);
          const resolved = selectedRuntime.selectEffort(next);
          if (commandTargetAgent) {
            persistTargetRuntime.mutate(
              {
                agentId: commandTargetAgent.id,
                activeEngine: engine as EngineDto["id"],
                model: resolved.model || null,
                effort: resolved.effort || null,
                speed: resolved.speed || null,
              },
            );
          } else {
            saveRuntimeDefaults(
              { defaultEffort: resolved.effort, defaultSpeed: resolved.speed || null },
            );
          }
        }}
        onSpeedChange={next => {
          setSubmissionRuntimeIntent(value => value + 1);
          const resolved = selectedRuntime.selectSpeed(next);
          if (commandTargetAgent) {
            persistTargetRuntime.mutate(
              {
                agentId: commandTargetAgent.id,
                activeEngine: engine as EngineDto["id"],
                model: resolved.model || null,
                effort: resolved.effort || null,
                speed: resolved.speed || null,
              },
            );
          } else {
            saveRuntimeDefaults(
              { defaultSpeed: resolved.speed || null },
            );
          }
        }}
      />
    ) : null;
  return (
    <WorkspaceReadOnlyContext.Provider value={auditOnly}><OutgoingMessageProvider scope={conversationId} profile={preferencesQuery.data?.profile} onOpenAgent={id => onOpenAgent(id)}><Box
      sx={{
        height: "100%",
        minHeight: 0,
        minWidth: 0,
        display: "grid",
        gridTemplateRows: "auto minmax(0, 1fr) auto",
        "& > [data-workspace-header] h1.MuiTypography-h6": { fontSize: "1.25rem" },
        "& > [data-workspace-header] h1.MuiTypography-body2": { fontSize: "0.8125rem" },
      }}
    >
      <ConversationHeader
        titleControl={titleControl}
        activeView={activeView}
        agentWorkOpen={agentWorkOpen}
        conversation={conversation}
        projectLabel={project?.label}
        transcriptMarkdown={transcriptMarkdown}
        transcriptTitle={transcriptTitle}
        onOpenProject={onOpenProject}
        onAction={handleHeaderAction}
        setActiveView={next => {
          setAgentWorkOpen(false);
          setActiveView(next);
          onViewChange?.(next);
        }}
      />

      {contextSettingsOpen && !auditOnly ? <ChatContextSettings key={conversation.id} chat={conversation} open onClose={()=>setContextSettingsOpen(false)} /> : null}


      <Box
        sx={{
          position: "relative",
          height: "100%",
          minHeight: 0,
          minWidth: 0,
          overflow: "hidden",
        }}
      >
        <Box
          id="chat-workspace-main-panel"
          role="tabpanel"
          aria-label="Chat"
          tabIndex={-1}
          hidden={agentWorkOpen || activeView !== "main"}
          sx={{
            height: "100%",
            minHeight: 0,
            minWidth: 0,
            display: !agentWorkOpen && activeView === "main" ? "block" : "none",
          }}
        >
          <ChatSurface
            overlay={!auditOnly && <Stack spacing={0.5} sx={{
              position: "absolute", insetInline: 0, bottom: 2, zIndex: 2, pointerEvents: "none",
            }}>
              <ProviderFailureBanner engines={engines} onOpenError={onOpenProviderError} messages={detailQuery.data.providerFailureMessages ?? messages} hasMore={detailQuery.data.providerFailuresHasMore} onOpenAgent={id => onOpenAgent(id)} agents={identityAgents} projectId={conversation.projectId} />
              <ChatWorkingAgents conversationId={conversationId} agents={identityAgents} healthByAgentId={healthByAgentId} />
            </Stack>}
            bottomPanel={!auditOnly && <ChatDecisionPanel projectId={conversation.projectId} conversationId={conversationId} active={!agentWorkOpen && activeView === 'main'}
              focusDecisionId={focusMessageId?.startsWith('decision:') ? focusMessageId.slice(9) : undefined} agentTitle={agentTitle} />}
            latestAction={mainHistory.historical || focusMessageId && !focusMessageId.startsWith("decision:") ? {
              historical: Boolean(mainHistory.historical),
              onClick: () => {
                if (mainHistory.historical) setOlderMain(undefined);
                focusedMessageHighlightDisposer.current?.();
                focusedMessageHighlightDisposer.current = undefined;
                if (focusMessageId) onClearMessageFocus();
              },
            } : undefined}
            showOutgoingMessage
            outgoingInTimeline
            canonicalCommunicationIds={messages.map(message => message.communicationEventId)}
            layout="project"
            layoutKey={`main:${!agentWorkOpen && activeView === "main"}:${visibleMessageLayoutKey}`}
            label="Chat Messages"
            initialTranscript={{ rowIds: visibleMainTimeline.map(entry => entry.id), reveal: Boolean(focusMessageId || agentWorkOpen || activeView !== "main") }}
            follow={{
              kind: "latest",
              storageKey: conversationScrollKey(conversationId, "main"),
              readingPosition: {
                anchor: focusMessageId ? undefined : readingAnchors.main,
                loading: activeView === "main" && restoringReadingPosition,
              },
            }}
            history={{
              kind: "cursor",
              hasEarlier: mainHistory.hasMore,
              loading: loadingOlder || (restoringReadingPosition && !olderError),
              onLoadEarlier: () => void loadOlderHistory(),
            }}
            beforeMessages={
              <>
                <WorkspaceQueryError read={workspaceRead(`chat:${conversationId}`,"Chat",detailQuery)}/>
                {olderError ? (
                  <Alert
                    severity="error"
                    action={<Button color="inherit" size="small" onClick={() => void loadOlderHistory()}>Retry</Button>}
                    sx={{ m: 1.5 }}
                  >
                    {olderError}
                  </Alert>
                ) : null}
                {(activeBrowsers.data ?? [])
                  .filter(session => conversationAgents.some(agent => agent.id === session.agentId))
                  .map(session => {
                    const agentTitle = conversationAgents.find(agent => agent.id === session.agentId)?.title ?? "Agent";
                    return (
                      <Alert
                        key={session.id}
                        severity="info"
                        role="region"
                        aria-label={`${agentTitle} Browser Status`}
                        action={
                          <Button
                            color="inherit"
                            size="small"
                            onClick={() => onOpenBrowser(session.agentId, session.runId)}
                          >
                            View Browser
                          </Button>
                        }
                        sx={{ mb: 1.5 }}
                      >
                        {session.status === "opening"
                          ? `${agentTitle}'s browser is ${session.queuePosition ? `queued at position ${session.queuePosition}` : "opening"}`
                          : `${agentTitle} is using the browser${session.title ? ` · ${session.title}` : ""}`}
                        {session.profileMode === "trusted" && session.profileName
                          ? ` · Trusted profile: ${session.profileName}`
                          : " · Disposable profile"}
                        {session.controlOwner === "operator" ? " · Operator has control" : ""}.
                      </Alert>
                    );
                  })}
              </>
            }
          >
            {firstMountedIndex => <MainConversationTimeline
              firstMountedIndex={firstMountedIndex}
              mainTimeline={visibleMainTimeline}
              operatorProfile={preferencesQuery.data?.profile}
              projectId={conversation.projectId}
              projectRoot={project?.hostPath}
              healthByAgentId={healthByAgentId}
              agentTitle={agentTitle}
              agentIdForHandle={agentIdForHandle}
              onOpenAgent={onOpenAgent}
              onOpenReview={onOpenReview}
              onOpenFileActivity={onOpenFileActivity}
              mentionAgent={auditOnly ? undefined : mentionAgent}
              markCommunicationVisible={markCommunicationVisible}
              notifications={notificationsQuery.data?.items ?? []}
            />}
          </ChatSurface>
        </Box>

        {collaborationVisited.current ? (
          <Box
            id="chat-workspace-collaboration-panel"
            role="tabpanel"
            aria-label="Team Chat"
            tabIndex={-1}
            hidden={agentWorkOpen || activeView !== "collaboration"}
            sx={{
              height: "100%",
              minHeight: 0,
              minWidth: 0,
              display:
                !agentWorkOpen && activeView === "collaboration"
                  ? "block"
                  : "none",
            }}
          >
            <ChatSurface
              layout="project"
              layoutKey={`collaboration:${!agentWorkOpen && activeView === "collaboration"}:${collaborationLayoutKey}:${operationalLayoutKey}`}
              label="Team Chat Messages"
              follow={{
                kind: "latest",
                storageKey: conversationScrollKey(conversationId, "collaboration"),
                readingPosition: {
                  anchor: focusMessageId ? undefined : readingAnchors.collaboration,
                  loading: activeView === "collaboration" && restoringReadingPosition,
                },
              }}
              history={{
                kind: "cursor",
                hasEarlier:
                  collaborationHistory.hasMore ||
                  collaborationHistory.operationHasMore,
                loading: loadingOlder || (restoringReadingPosition && !olderError),
                onLoadEarlier: () => void loadOlderHistory(),
              }}
              beforeMessages={<>
                <Alert severity="info" icon={false} sx={{ mx: 1.5, mt: 1.5, mb: olderError ? 0 : 1.5 }}>
                  Read-only · Use Chat to message Agents.
                </Alert>
                {olderError ? <Alert
                  severity="error"
                  action={<Button color="inherit" size="small" onClick={() => void loadOlderHistory()}>Retry</Button>}
                  sx={{ m: 1.5 }}
                >{olderError}</Alert> : null}
              </>}
            >
              {collaborationQuery.isError && !collaborationQuery.data ? (
                <Alert
                  severity="error"
                  action={
                    <Button
                      color="inherit"
                      size="small"
                      disabled={collaborationQuery.isFetching}
                      onClick={() => void collaborationQuery.refetch()}
                    >
                      Retry
                    </Button>
                  }
                  sx={{ m: 1.5 }}
                >
                  Team Chat could not be loaded. Check the server connection and
                  try again.
                </Alert>
              ) : collaborationInitiallyLoading ? (
                <Stack
                  direction="row"
                  alignItems="center"
                  justifyContent="center"
                  spacing={1}
                  sx={{ minHeight: 120, color: "text.secondary" }}
                >
                  <CircularProgress size={16} color="inherit" />
                  <Typography variant="body2">Loading Team Chat…</Typography>
                </Stack>
              ) : (
                <CollaborationTimeline
                  operationalEvents={operationalEvents}
                  collaborationMessages={collaborationMessages}
                  projectId={conversation.projectId}
                  projectRoot={project?.hostPath}
                  healthByAgentId={healthByAgentId}
                  operatorProfile={preferencesQuery.data?.profile}
                  agentTitle={agentTitle}
                  agentIdForHandle={agentIdForHandle}
                  onOpenAgent={onOpenAgent}
                  onOpenReview={onOpenReview}
                  onOpenFileActivity={onOpenFileActivity}
                />
              )}
            </ChatSurface>
          </Box>
        ) : null}

        {agentWorkOpen ? (
          <RecoverableLazyRoute  load={loadAgentWorkInspector} componentProps={{open: true,
projectId: conversation.projectId,
conversationId: conversationId,
onClose: () => setAgentWorkOpen(false)}} />
        ) : activeView === "files" ? (
          <Box
            id="chat-workspace-files-panel"
            role="tabpanel"
            aria-label="Files & Results"
            // Bound the nested list to the workspace; an auto-height wrapper
            // lets it grow behind this view's overflow-hidden ancestor.
            sx={{ height: "100%", minHeight: 0, minWidth: 0 }}
          ><ConversationFilesResults
            projectId={conversation.projectId}
            projectRoot={
              projectsQuery.data?.find(
                project => project.id === conversation.projectId,
              )?.hostPath ?? ""
            }
            conversationId={conversation.id}
            agents={conversationAgents}
          /></Box>
        ) : activeView === "agents" ? (
          <Box id="chat-workspace-agents-panel" role="tabpanel" aria-label="Agents" sx={{ height: "100%", minHeight: 0, minWidth: 0 }}><ConversationAgentsPanel
            searchValue={memberSearch}
            onSearchValueChange={setMemberSearch}
            agents={conversationAgents}
            relationshipAgents={projectAgents}
            projectId={conversation.projectId}
            engines={engines}
            conversations={[conversation]}
            scopeConversationId={conversation.id}
            statusByAgentId={statusByAgentId}
            healthByAgentId={healthByAgentId}
            onOpenAgent={agentId => onOpenAgent(agentId)}
            onOpenAgentSettings={agentId =>
              onOpenAgent(agentId, "settings")}
            onAgentsDeleted={(_projectId, agentIds) =>
              onAgentsDeleted(agentIds)}
            onNewAgent={managerAgentId =>
              onNewAgent(conversation, managerAgentId)
            }
            collection={{
              title: `${conversation.title} Agents`,
              detail: membersQuery.data ? String(membersQuery.data.pages[0]?.total ?? conversationAgents.length) + " Agents" : undefined,
              totalCount: membersQuery.data?.pages[0]?.total,
              variant: "embedded",
            }}
            collectionRequest={membersRequest}
            organizationDataComplete={!memberSearch&&membersRequest.hasResolved&&!membersRequest.hasNextPage&&!membersRequest.isPaginationError&&!membersRequest.isRefreshError}
            collectionFooter={filteredCount=><CollectionStateFeedback resourceLabel="Agents" request={membersRequest} itemCount={filteredCount} filtersActive={Boolean(memberSearch.trim())} emptyTitle="No Agents Yet" suppressEmpty/>}
          /></Box>
        ) : null}

      </Box>

      {conversation.archivedWorkBlockingAgents?.length ? <Alert severity="warning" sx={{ m: 1 }}>
        New work for {conversation.archivedWorkBlockingAgents.join(", ")} waits on a held context transition. Review it in Manage Chats → Archived Chats.
      </Alert> : null}
      {conversation.archivePending ? <Alert severity="warning" sx={{ m: 1 }}
        action={<Button color="inherit" onClick={() => setArchiveOpen(true)}>Resume archive</Button>}>
        Archive interrupted. Work is held until cleanup finishes.
      </Alert> : auditOnly?<Alert severity="info" sx={{m:1}}>{conversation.archivedAt ? "Archived Chat · read-only. Restore it from Manage Chats to send messages." : "Read-only Chat history"}</Alert>:<ChatComposerDock
        visible={!agentWorkOpen && activeView === "main"}
      >
        {activeView === "main" && queuedMessageNotice ? (
          <Alert
            severity="info"
            tabIndex={0}
            sx={providerCommandResultSx}
          >
            {queuedMessageNotice}
          </Alert>
        ) : null}
        <MutationErrorDetails title="Runtime Selection Needs Attention" error={persistTargetRuntime.error ?? persistDefaults.error}/>
        <MutationErrorDetails title="Stop Needs Review" error={cancelOperationError}/>
        <WorkspaceQueryError read={workspaceRead(`chat:${conversationId}`,"Queued Messages",queuedMessagesQuery)}/>
        {queuedMessageFailure&&<details><summary>Queue Action Needs Attention</summary>{queuedMessageFailure.error.message}<Button onClick={queuedMessageFailure.retry}>Retry Action</Button></details>}

        {activeView === "main" ? (
          <QueuedMessageTray
            messages={reconciledQueuedMessages.queuedMessages}
            scope={conversationId}
            attachmentNamesForMessage={queuedAttachmentNames}
            busy={
              cancelQueued.isPending ||
              editQueued.isPending ||
              steerQueued.isPending
            }
            onSteer={steerQueuedMessage}
            onEdit={editQueuedMessage}
            onDelete={deleteQueuedMessage}
          />
        ) : null}
        {activeView === "main" && targetedNextRunReceipts.data ? (
          <TargetedNextRunReceipts receipts={targetedNextRunReceipts.data.receipts} />
        ) : null}
        <Composer
          enableVoiceDictation
          plainTextOnly={plainTextOnly}
          voiceContext={activeView === "main" && !agentWorkOpen ? {
            onOpenRecovery: onOpenVoiceReply ?? (id => onOpenAgent(id)),
            projectId: conversation.projectId,
            conversationId,
            agents: voiceEligibleAgents(routingAgents, engines, healthByAgentId),
            selectedAgentId: commandTargetAgent?.conversationId === conversationId ? commandTargetAgent.id : undefined,
          } : undefined}
          draftStorageKey={chatStateKey(
            "draft",
            `conversation.${conversationId}.main`,
          )}
          conversationDraftId={conversationId}
          destinationMode="project-chat"
          defaultDestination={lastContinuationDestination ? {
            handle: lastContinuationDestination.agent.handle,
            binding: {
              projectId: conversation.projectId,
              handle: lastContinuationDestination.agent.handle,
              agentId: lastContinuationDestination.agent.id,
              currentHandle: lastContinuationDestination.agent.handle,
              currentTitle: lastContinuationDestination.agent.title,
            },
            selectionKey: lastContinuationDestination.selectionKey,
            continueWhenUnaddressed:
              lastContinuationDestination.agent.activeEngine === "antigravity" &&
              lastContinuationDestination.agent.conversationId === conversationId,
          } : undefined}
          insertTextRequest={mentionInsertRequest}
          controls={runtimeControls}
          disabled={false}
          submissionDisabled={
            runtimeSaving || Boolean(selectedRuntime.modelUnavailableReason)
          }
          running={operationRunning}
          allowSendWhileRunning
          submissionRuntimeKey={JSON.stringify([engine, model, effort, speed])}
          submissionRuntimeIntentKey={String(submissionRuntimeIntent)}
          mentionHandles={mentionHandles}
          mentionBindings={mentionBindings}
          mentionBindingsReady={projectAgentsQuery.data !== undefined}
          commands={composerCommands}
          onCommandTargetHandleChange={setCommandTargetHandle}
          onCommandTargetAgentIdChange={setCommandTargetAgentId}
          capabilities={composerRuntime.capabilities}
          onCapabilitiesOpen={() =>
            activeEngine && engineIsAvailable(activeEngine)
              ? composerCapabilitiesQuery.refetch({ cancelRefetch: false })
              : undefined
          }
          onCommand={
            commandTargetAgent
              ? (command, argumentsText) => {
                  const invocation = api.invokeProviderCommand(
                    commandTargetAgent.id,
                    {
                      name: command.name,
                      ...(argumentsText ? { argumentsText } : {}),
                    },
                  );
                  return invocation.then(result => {
                    if (result.outcome && result.outcome !== "completed") throw new Error(result.message ?? "Provider command completion is unconfirmed. Do not repeat the command.");
                    const message = providerCommandResultText(result);
                    if (message) setQueuedMessageNotice(message);
                    else notify({ key: "provider-command", message: `/${command.name} Invoked` });
                  });
                }
              : undefined
          }
          busyMentionHandles={busyMentionHandles}
          allowUnmentionedSend={engineReady}
          sendUnavailableReason={engineUnavailableMessage}
          placeholder={
            engineReady
              ? "Write a message…"
              : "Choose an available Agent with # or use #broadcast"
          }
          onSend={(text, files, stagedIds, draftOwnerId, context) =>
            submit(
              text,
              files,
              "steer",
              stagedIds,
              draftOwnerId,
              context?.mentionedAgents,
              context?.newAgentRequested,
              context?.retryPreparedAttempt,
              context?.pendingSubmission,
              context?.persistPendingSubmission,
              context?.onAgentCreated,
              context?.capturedSubmission,
              context?.beforeDispatch,
            )
          }
          onQueue={(text, files, stagedIds, draftOwnerId, context) =>
            submit(
              text,
              files,
              "queue",
              stagedIds,
              draftOwnerId,
              context?.mentionedAgents,
              context?.newAgentRequested,
              context?.retryPreparedAttempt,
              context?.pendingSubmission,
              context?.persistPendingSubmission,
              context?.onAgentCreated,
              context?.capturedSubmission,
              context?.beforeDispatch,
            )
          }
          agentResponding={false}
          projectId={conversation.projectId}
          onCancel={stopOperation}
          cancelPending={cancelOperationPending}
        />
      </ChatComposerDock>}

      {(!auditOnly || conversation.archivePending) && archiveOpen ? <ChatArchiveDialog id={conversation.id} title={conversation.title}
        onClose={() => setArchiveOpen(false)} onArchived={() => { setArchiveOpen(false); onDeleted(); }} /> : null}
      {!auditOnly&&<ConversationDialogs
        conversation={conversation}
        engines={engines}
        addAgentsOpen={addAgentsOpen}
        onCreateAgent={() => onNewAgent(conversation)}
        stopError={cancelOperationError?.message}
        stopPending={cancelOperationPending}
        stopConfirmation={stopConfirmation}
        renameOpen={renameOpen}
        renameValue={renameValue}
        renamePending={rename.isPending}
        renameError={rename.isError ? String(rename.error) : undefined}
        deleteOpen={deleteOpen}
        deletePending={deleteConversation.isPending}
        deleteError={
          deleteConversation.isError
            ? String(deleteConversation.error)
            : undefined
        }
        onAddAgentsClose={() => setAddAgentsOpen(false)}
        onStopCancel={() => {
          if (!cancelOperationPending) setStopConfirmation(undefined);
        }}
        onStopConfirm={targets => void cancelOperationTargets(targets)}
        onRenameClose={() => setRenameOpen(false)}
        onRename={value => rename.mutate(value)}
        onDeleteClose={() => setDeleteOpen(false)}
        onDelete={(expectedAgentIds) => deleteConversation.mutate(expectedAgentIds)}
      />}

    </Box></OutgoingMessageProvider></WorkspaceReadOnlyContext.Provider>
  );
}
