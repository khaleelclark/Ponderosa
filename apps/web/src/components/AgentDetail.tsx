import LanguageOutlinedIcon from "@mui/icons-material/LanguageOutlined";
import { createPortal } from "react-dom";
import {useMutationNotification} from "./MutationNotifications";
import {productApiPath} from "../api/productScope";
import {WorkspaceQueryError} from "./WorkspaceQueryError";
import {workspaceRead} from "../workspaceAvailability";
import {productWorkspacePath} from "../api/productScope";
import {ConversationChromeContext} from './ConversationChromeContext';
import {ImportedCommunications} from './ImportedCommunications';
import { createClientId } from "../clientId";
import {ResourceSettingsContext} from "./ResourceSettingsContext";
import {useWorkspaceReadOnly} from "./WorkspaceReadOnlyContext";
import { chatBrowserOwnerId } from "@ponderosa/core";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  IconButton,
  Tooltip,
  Stack,
  Typography,
} from "@mui/material";
import type {
  BrowserSessionDto,
  EngineCommand,
  EngineDto,
  MessageDto,
  ResponseFileActivityDto,
} from "@ponderosa/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  AGENT_HISTORY_PAGE_SIZE,
} from "../agentHistoryPagination";
import {
  deriveAgentStatus,
} from "../agents";
import {
  useAgent,
  useProjects,
  useWorkspacePreferences,
} from "../hooks/queries";
import { useAgentStream } from "../hooks/useAgentStream";
import { useReportWorkspaceRefresh } from "./WorkspaceRefreshContext";
import { phaseResourceFresh, useWorkspaceConnection } from "./WorkspaceConnectionContext";
import { agentIdForMentionHandle } from "../mentions";
import { chatStateKey, readChatScrollPosition, readChatState, writeChatState } from "../chatState";
import {
  highlightFocusedMessage,
  projectedMessageIdForFocus,
  scrollFocusedMessageIntoView,
} from "../messageFocus";
import {
  effortSelectionIsCompatible,
  engineIsAvailable,
  modelSelectionIsCompatible,
  resolveRuntimeSelection,
  runtimeControlState,
} from "../conversationEngine";
import { telemetryElementId } from "../telemetryFocus";
import { queryKeys } from "../queryKeys";
import { loadRetainedData } from "../retainedData";
import { pendingRuntimeSelection, useRuntimeControls, useRuntimeSaving } from "../hooks/useRuntimeControls";
import {
  agentRelationshipPresentation,
  agentTranscriptMarkdown,
  mcpPresentation,
  mergeAgentDetailProjection,
  mergeMessagePage,
  mergeTelemetryPage,
  telemetryStreamsForTab,
  telemetryTab,
  type AgentTab,
  type MessagePageState,
  type TelemetryPageState,
} from "./AgentDetail.helpers";
import {
  AgentRuntimeControls,
} from "./AgentDetail.parts";
import {
  AgentDetailHeader,
  AGENT_DETAIL_TABS,
} from "./AgentDetail.header";
import { AgentDetailComposer } from "./AgentDetail.composer";
import { AgentDetailPanels } from "./AgentDetail.panels";
import { OutgoingMessageProvider } from "./chat/OutgoingMessage";
import { reconcileQueuedMessages } from "./ConversationView.helpers";
import { messageHiddenByQueue } from "./messageDeliveryReceipts";
import { useAgentDetailAdministration } from "./useAgentDetailAdministration";
import type { AgentDetailProps } from "./AgentDetail.types";
import { AgentDetailDialogs } from "./AgentDetail.dialogs";
import { useAgentMessageController } from "./useAgentMessageController";
import { useAgentPackageActions } from "./useAgentPackageActions";
import { AgentDuplicateDialog, AgentPackageExportDialog } from "./AgentPackageDialogs";
import { useAgentRunCancellation } from "./useAgentRunCancellation";
import { useAgentProviderCommands } from "./useAgentProviderCommands";
import { AgentDetailSettingsController } from "./AgentDetailSettingsController";
import { useMessageDeliveryReceipts } from "./useMessageDeliveryReceipts";
import { useActiveOperationController } from "./useActiveOperationController";
import { trackAcceptedAgentMessage } from "./activeOperationTracker";
import { useReloadBlocker } from "../reloadSafety";

function browserPageLabel({url, title}: Pick<BrowserSessionDto, "url" | "title">): string | undefined {
  const address = url || title;
  if (address === "about:blank") return "New page";
  if (address) {
    try {
      const host = new URL(address).host;
      if (host) return host;
    } catch {
      // Keep the page title when there is no parseable address.
    }
  }
  return title === url ? undefined : title;
}

export function AgentDetail({
  agentId,
  projectId,
  focusMessageId,
  focusTelemetry,
  technicalFocusId,
  initialView,
  standalone=false,
  onViewChange,
  onOpenTechnicalDetails,
  decisionReviewAction,
  engines,
  modelCatalogLoading,
  engineCapabilities,
  onRefreshCapabilities,
  projectedStatus,
  statusLoading,
  projectedHealth,
  healthConfirmedAt,
  statusByAgentId,
  healthByAgentId,
  agents,
  conversations,
  onOpenProject,
  onOpenAgent,
  onOpenVoiceReply,
  voiceDraft,
  onOpenAgentSettings,
  onOpenCommunicationSource,
  onOpenMaster,
  onOpenArtifact,
  onOpenReview,
  onOpenBrowser,
  onNewSubagent,
  onDeleted,
  onAgentsDeleted,
}: AgentDetailProps): JSX.Element {
  const auditOnly=useWorkspaceReadOnly();
  const settingsExtension=useContext(ResourceSettingsContext);
  const chrome=useContext(ConversationChromeContext);
  const assistantMessages=chrome?.assistantAgentId===agentId;
  const queryClient = useQueryClient();
  const agentQuery = useAgent(agentId, undefined, assistantMessages);
  const browserChatId = agentQuery.data?.agent.conversationId;
  const activeBrowsersQuery = useQuery({
    queryKey: queryKeys.agentBrowsers.agent(browserChatId ? chatBrowserOwnerId(browserChatId) : projectId, agentId),
    queryFn: () => api.listActiveBrowserSessions(projectId, browserChatId),
    enabled: Boolean(onOpenBrowser && browserChatId),
    retry: false,
    refetchInterval: 15_000,
  });
  const [olderMessages, setOlderMessages] = useState<MessagePageState>();
  const [olderTelemetry, setOlderTelemetry] = useState<TelemetryPageState>({});
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderLoad = useRef(false);
  const [olderChatError, setOlderChatError] = useState<string>();
  const [olderTelemetryError, setOlderTelemetryError] = useState<string>();
  const focusedTelemetryRef = useRef<string>();
  const [tab, setTab] = useState<AgentTab>(() => {
    if (initialView) return initialView === "activity" ? "chat" : initialView;
    const saved = readChatState(chatStateKey("view", `agent.${agentId}`));
    return AGENT_DETAIL_TABS.some(item => item.value === saved) ||
      saved === "technical"
      ? (saved as AgentTab)
      : "chat";
  });
  // The Assistant timeline already reconciles through its workspace feed.
  // Only its work and diagnostics views need the dedicated telemetry feed.
  const agentTelemetry = !assistantMessages || tab !== "chat" || Boolean(chrome?.activityOpen);
  const stream = useAgentStream(agentTelemetry ? agentId : undefined, projectId);
  const workspaceConnection = useWorkspaceConnection();
  useReportWorkspaceRefresh(agentTelemetry && stream.connectionStatus !== "live"
    ? `${agentQuery.data?.agent.title ?? "This Agent"} live activity is reconnecting. Its last known status remains visible.` : undefined,
    () => stream.retry?.());
  const agentConnectionStatus = agentTelemetry && workspaceConnection.status === "live"
    ? stream.connectionStatus
    : workspaceConnection.status;
  const changeTab=(value:typeof tab)=>{if(onViewChange?.(value)!==false)setTab(value);};
  useEffect(() => setOlderTelemetryError(undefined), [tab]);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [speed, setSpeed] = useState("");
  const [runtimeEngine, setRuntimeEngine] = useState("");
  const [submissionRuntimeIntent, setSubmissionRuntimeIntent] = useState(0);
  const runtimeSaving = useRuntimeSaving(`agent:${agentId}`);
  const hydratedRuntimeAgent = useRef<string>();
  const hydratedSettingsAgent = useRef<string>();
  const [settingsEngine, setSettingsEngine] = useState("");
  const [settingsModel, setSettingsModel] = useState("");
  const [settingsEffort, setSettingsEffort] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [organizationOpen, setOrganizationOpen] = useState(false);
  const [organizationParentId, setOrganizationParentId] = useState("");
  const [queuedMessageNotice, setQueuedMessageNotice] = useState<
    string | undefined
  >();
  const [agentWorkFocus, setAgentWorkFocus] = useState<string>();
  const [recheckEngineOpen, setRecheckEngineOpen] = useState(false);
  const focusedMessage = useRef<string>();
  useEffect(() => {
    if (initialView) {
      setTab(initialView === "activity" ? "chat" : initialView);
      return;
    }
    const saved = readChatState(chatStateKey("view", `agent.${agentId}`));
    setTab(
      AGENT_DETAIL_TABS.some(item => item.value === saved) ||
        saved === "technical"
        ? (saved as AgentTab)
        : "chat",
    );
    setOlderMessages(undefined);
    setOlderTelemetry({});
    setOlderChatError(undefined);
    setOlderTelemetryError(undefined);
    setProviderUsageState(undefined);
    focusedMessage.current = undefined;
    focusedTelemetryRef.current = undefined;
  }, [agentId, initialView]);

  useEffect(() => {
    setAgentWorkFocus(technicalFocusId);
  }, [agentId, technicalFocusId]);

  useEffect(() => {
    writeChatState(chatStateKey("view", `agent.${agentId}`), tab);
  }, [agentId, tab]);

  const retainedDetail = useMemo(() => {
    return mergeAgentDetailProjection(
      agentQuery.data,
      olderMessages,
      olderTelemetry,
    );
  }, [agentQuery.data, olderMessages, olderTelemetry]);
  const liveMessages = useMessageDeliveryReceipts(retainedDetail?.messages ?? [], retainedDetail?.agent.conversationId, tab === "chat");
  const detail = useMemo(() => retainedDetail ? { ...retainedDetail, messages: liveMessages } : undefined,
    [retainedDetail, liveMessages]);
  const runtimeSettingsDirty = Boolean(detail) && (
    settingsEngine !== detail!.agent.activeEngine ||
    settingsModel !== (detail!.agent.model ?? "") ||
    settingsEffort !== (detail!.agent.effort ?? "")
  );
  useReloadBlocker(`agent-runtime-settings:${agentId}`, runtimeSettingsDirty);
  useEffect(() => {
    if (detail?.agent.title) document.title = `${detail.agent.title} · Ponderosa`;
  }, [detail?.agent.title]);
  const showSubagents = detail?.hasSubagentHistory === true;
  useEffect(() => {
    if (tab !== "subagents" || !detail || showSubagents) return;
    setTab("chat");
    onViewChange?.("chat");
  }, [detail, onViewChange, showSubagents, tab]);
  const {
    copyAgentPackage,
    downloadAgentPackage,
  } = useAgentPackageActions({
    agentId,
    title: detail?.agent.title,
  });

  useEffect(() => {
    if (
      !focusMessageId ||
      focusedMessage.current === focusMessageId ||
      focusedMessage.current === `missing:${focusMessageId}`
    )
      return;
    if (tab !== "chat") {
      setTab("chat");
      return;
    }
    const projectedId = projectedMessageIdForFocus(
      detail?.messages ?? [],
      focusMessageId,
    );
    if (!projectedId) {
      if (focusedMessage.current !== `loading:${focusMessageId}`) {
        focusedMessage.current = `loading:${focusMessageId}`;
        void api
          .getAgent(
            agentId,
            AGENT_HISTORY_PAGE_SIZE,
            undefined,
            focusMessageId,
          )
          .then(page => {
            // A focused lookup fills a durable deep link. It must not advance the
            // ordinary history cursor past the records between recent and focused data.
            setOlderMessages(current =>
              mergeMessagePage(
                current,
                page,
                agentQuery.data?.messages ?? [],
                true,
                agentQuery.data?.history,
              ),
            );
            focusedMessage.current = page.messages.length
              ? undefined
              : `missing:${focusMessageId}`;
          })
          .catch(() => {
            focusedMessage.current = undefined;
          });
      }
      return;
    }
    const target = document.getElementById(`message-${projectedId}`);
    if (!target) return;
    scrollFocusedMessageIntoView(target);
    target.focus({ preventScroll: true });
    highlightFocusedMessage(target);
    focusedMessage.current = focusMessageId;
  }, [agentId, detail?.messages, focusMessageId, tab]);

  useEffect(() => {
    if (!focusTelemetry) return;
    const focusedId = focusTelemetry.id;
    const focusKey = `${focusTelemetry.stream}:${focusedId}`;
    if (
      focusedTelemetryRef.current === focusKey ||
      focusedTelemetryRef.current === `missing:${focusKey}`
    )
      return;
    const desiredTab = telemetryTab(focusTelemetry.stream);
    if (desiredTab === "technical") {
      setAgentWorkFocus(focusedId);
      if (tab !== "technical") setTab("technical");
      focusedTelemetryRef.current = focusKey;
      return;
    }
    if (tab !== desiredTab) {
      setTab(desiredTab);
      return;
    }
    const items =
      focusTelemetry.stream === "runOutput"
        ? detail?.runOutput
        : focusTelemetry.stream === "activity"
          ? detail?.activity
          : focusTelemetry.stream === "changedFiles"
            ? detail?.changedFiles
            : focusTelemetry.stream === "runs"
              ? detail?.runs
              : focusTelemetry.stream === "workItems"
                ? detail?.workItems
                : detail?.artifacts;
    if (
      !items?.some(item => ("id" in item ? item.id : item.path) === focusedId)
    ) {
      if (focusedTelemetryRef.current !== `loading:${focusKey}`) {
        focusedTelemetryRef.current = `loading:${focusKey}`;
        void api
          .getAgentHistory(
            agentId,
            focusTelemetry.stream,
            AGENT_HISTORY_PAGE_SIZE,
            undefined,
            focusTelemetry.id,
          )
          .then(page => {
            // A focused lookup fills a durable deep link. It must not advance the
            // ordinary history cursor past the records between recent and focused data.
            setOlderTelemetry(current =>
              mergeTelemetryPage(current, page, true),
            );
            focusedTelemetryRef.current = page.items.length
              ? undefined
              : `missing:${focusKey}`;
          })
          .catch(() => {
            focusedTelemetryRef.current = undefined;
          });
      }
      return;
    }
    const target = document.getElementById(
      telemetryElementId(focusTelemetry.stream, focusedId),
    );
    if (!target) return;
    target.scrollIntoView({ behavior: "auto", block: "center" });
    target.focus({ preventScroll: true });
    focusedTelemetryRef.current = focusKey;
  }, [
    agentId,
    detail?.activity,
    detail?.artifacts,
    detail?.changedFiles,
    detail?.runOutput,
    detail?.runs,
    detail?.workItems,
    focusTelemetry,
    tab,
  ]);
  const preferencesQuery = useWorkspacePreferences();
  const projectsQuery = useProjects();
  const engine =
    engines.find(candidate =>
      candidate.id === (runtimeEngine || detail?.agent.activeEngine)
    ) ??
    engines[0];
  const project = projectsQuery.data?.find(
    candidate => candidate.id === detail?.agent.projectId,
  );
  const selectedRuntime = useRuntimeControls({
    engine,
    preferences: preferencesQuery.data,
    project,
    selection: { model, effort, speed },
    onChange: next => {
      setModel(next.model);
      setEffort(next.effort);
      setSpeed(next.speed ?? "");
    },
  });
  const inheritedRuntime = resolveRuntimeSelection(
    engine,
    preferencesQuery.data,
    project,
  );
  const engineCapability = engineCapabilities.find(
    item => item.engineId === engine?.id,
  );
  const commands: EngineCommand[] = engineCapability?.commands ?? [];
  const {
    invokeAgentCommand,
    providerUsageState,
    setProviderUsageState,
  } = useAgentProviderCommands({
    agentId,
    engine,
    onNotice: setQueuedMessageNotice,
  });
  const { setActiveOperation } = useActiveOperationController({
    activeScopeId: detail?.agent.conversationId,
    healthProjectId: detail?.agent.projectId,
    healthByAgentId,
    receiptSources: detail?.messages ?? [],
    agentTitle: candidateAgentId =>
      agents.find(candidate => candidate.id === candidateAgentId)?.title ??
      detail?.agent.title ?? "Agent",
    invalidate: () => {
      if (!detail?.agent.projectId) return;
      void queryClient.invalidateQueries({
        queryKey: queryKeys.agents.health(detail.agent.projectId),
      });
    },
  });
  const {
    cancelQueuedMessage,
    editQueuedMessage,
    queuedMessageFailure,
    queuedMessagesQuery,
    steerQueuedMessage,
    submitAgentMessage,
  } = useAgentMessageController({
    steeringOnly: assistantMessages,
    agentId,
    projectId: detail?.agent.projectId,
    engine,
    model,
    effort,
    speed,
    onNotice: setQueuedMessageNotice,
    onChatSelected: () => setTab("chat"),
    onAccepted: response => setActiveOperation(trackAcceptedAgentMessage(
      agentId, response, healthByAgentId, Date.now(), detail?.agent.conversationId,
    )),
  });
  const visibleQueuedMessages = useMemo(() => reconcileQueuedMessages(
    detail?.messages ?? [], queuedMessagesQuery.data ?? [],
  ).filter(message => message.targetAgentId === agentId), [agentId, detail?.messages, queuedMessagesQuery.data]);
  const visibleChatMessages = useMemo(() => {
    const queuedCommunicationIds = new Set(
      visibleQueuedMessages.map(message => message.messageId),
    );
    return (detail?.messages ?? []).filter(
      message => !messageHiddenByQueue(message, queuedCommunicationIds, agentId),
    );
  }, [agentId, detail?.messages, visibleQueuedMessages]);

  const persistedModel = detail
    ? (detail.agent.model ?? inheritedRuntime.model)
    : "";
  useEffect(() => {
    if (!detail || !preferencesQuery.data || !projectsQuery.data) return;
    if (runtimeSaving && hydratedRuntimeAgent.current === agentId) return;
    const selection = { engine: detail.agent.activeEngine, model: detail.agent.model, effort: detail.agent.effort, speed: detail.agent.speed, ...pendingRuntimeSelection(queryClient, `agent:${agentId}`) };
    const canonicalEngine = engines.find(item => item.id === selection.engine);
    if (!canonicalEngine) return;
    const resolved = resolveRuntimeSelection(canonicalEngine, preferencesQuery.data, project, {
      model: selection.model ?? undefined,
      effort: selection.effort ?? undefined,
      speed: selection.speed ?? undefined,
    });
    hydratedRuntimeAgent.current = agentId;
    setRuntimeEngine(selection.engine);
    setModel(resolved.model);
    setEffort(resolved.effort);
    setSpeed(resolved.speed ?? "");
  }, [agentId, detail?.agent.activeEngine, detail?.agent.model, detail?.agent.effort, detail?.agent.speed, engines, preferencesQuery.data, project, projectsQuery.data, runtimeSaving]);

  useEffect(() => {
    if (!detail || (runtimeSaving && hydratedSettingsAgent.current === agentId)) return;
    hydratedSettingsAgent.current = agentId;
    const selection = { engine: detail.agent.activeEngine, model: detail.agent.model, effort: detail.agent.effort, ...pendingRuntimeSelection(queryClient, `agent:${agentId}`) };
    setSettingsEngine(selection.engine);
    setSettingsModel(selection.model ?? "");
    setSettingsEffort(selection.effort ?? "");
  }, [
    agentId,
    detail?.agent.activeEngine,
    detail?.agent.effort,
    detail?.agent.model,
    detail?.agent.speed,
    runtimeSaving,
  ]);

  useEffect(() => {
    if (!engine) {
      setModel("");
      setEffort("");
      return;
    }
    // Validate the hydrated pair, not the preceding render's model.
    if (!model || model !== persistedModel || engine.modelCatalogKnown === false) return;
    setModel(current =>
      modelSelectionIsCompatible(engine, current) ? current : "",
    );
    setEffort(current =>
      effortSelectionIsCompatible(engine, model, current) ? current : "",
    );
    setSpeed(current =>
      runtimeControlState(engine, { model, effort, speed: current }).speed,
    );
  }, [engine, effort, model, persistedModel]);

  const runtimeActivity = projectedHealth?.runtimeActivity;

  const status = projectedHealth?.status ?? projectedStatus ?? deriveAgentStatus(detail);
  const mcp = mcpPresentation(engineCapability?.mcpServers);

  const { cancelRun, stopActiveRun, commandPending, commandOwner, stopping } = useAgentRunCancellation(
    agentId,
    runtimeActivity?.executionId ?? detail?.coordinationV3?.pause?.runId,
    detail?.coordinationV3?.pause?.id,
  );
  const pause=detail?.coordinationV3?.pause;
  const notify=useMutationNotification();
  const controlNamespace=productApiPath("/api/conversations");
  const controlIdentity=JSON.stringify([controlNamespace,agentId,pause?"resume":"pause",pause?.id??runtimeActivity?.executionId]);
  const controlEligibility=JSON.stringify([controlIdentity,pause?.state,pause?.reason]);
  const currentControl=useRef<string|undefined>(controlEligibility);currentControl.current=controlEligibility;
  useEffect(()=>{currentControl.current=controlEligibility;return()=>{currentControl.current=undefined;};},[controlEligibility]);
  const controlRequest=useRef<{identity:string;idempotencyKey:string}>();
  const pauseResume=useMutation({
    mutationKey:["run-control",controlIdentity],
    mutationFn:(target:{agentId:string;namespace:string;owner:string;identity:string;eligibility:string;action:'pause'|'resume';targetRunId?:string;pauseId?:string;idempotencyKey:string;feedbackKey:string})=>{
      if(currentControl.current!==target.eligibility||productApiPath("/api/conversations")!==target.namespace)throw new Error("The active Run or pause changed before this action could be applied.");
      return api.controlRun(target.agentId,target.action,{targetRunId:target.targetRunId,pauseId:target.pauseId,idempotencyKey:target.idempotencyKey});
    },
    onError:(error,target)=>notify({key:target.feedbackKey,incident:createClientId("control-feedback-"),severity:"error",message:"Run Control Needs Review",description:"Review the original Agent and Run before trying again.",details:error instanceof Error?error.message:String(error)}),
    onSuccess:(_data,target)=>{if(controlRequest.current?.idempotencyKey===target.idempotencyKey)controlRequest.current=undefined;notify({key:target.feedbackKey,message:"",dismiss:true});},
    onSettled:(_data,_error,target)=>{if(commandPending.current?.idempotencyKey===target.idempotencyKey)commandPending.current=undefined;void queryClient.invalidateQueries({queryKey:queryKeys.agents.detailPrefix(target.agentId)});void queryClient.invalidateQueries({queryKey:queryKeys.agents.healthAll});},
  });
  const pausePending=(pauseResume.isPending&&pauseResume.variables?.owner===commandOwner)||pause?.state==='resume_requested';
  const controlPending=pausePending||stopping;
  const onPauseResume=()=>{
    if(commandPending.current?.owner===commandOwner||controlPending||currentControl.current!==controlEligibility||productApiPath("/api/conversations")!==controlNamespace||pause?.reason==='access_restricted'||(!pause&&!runtimeActivity?.executionId))return;
    const idempotencyKey=controlRequest.current?.identity===controlIdentity?controlRequest.current.idempotencyKey:createClientId();
    controlRequest.current={identity:controlIdentity,idempotencyKey};commandPending.current={owner:commandOwner,idempotencyKey};
    pauseResume.mutate({agentId,namespace:controlNamespace,owner:commandOwner,identity:controlIdentity,eligibility:controlEligibility,action:pause?'resume':'pause',targetRunId:pause?undefined:runtimeActivity?.executionId,pauseId:pause?.id,idempotencyKey,feedbackKey:JSON.stringify([controlNamespace,agentId,"run-control",pause?.id??runtimeActivity?.executionId])});
  };
  const recheckEngine = useMutation({
    mutationFn: (engineId: string) => api.recheckEngine(engineId),
    onSuccess: updated => {
      queryClient.setQueryData<EngineDto[]>(queryKeys.engines.all, current =>
        current?.map(candidate =>
          candidate.id === updated.id ? updated : candidate,
        ),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.engines.all });
    },
  });
  const {
    rename,
    updateManagementPermissions,
    updateOrganization,
    updateRuntimeSettings,
  } = useAgentDetailAdministration({
    agentId,
    organizationParentId,
    settingsEngine,
    settingsModel,
    settingsEffort,
    onRenameClosed: () => setRenameOpen(false),
    onOrganizationClosed: () => setOrganizationOpen(false),
  });

  const loadOlderCombinedTimeline = useCallback(async () => {
    const messageCursor = detail?.history?.cursor;
    const loadMessages = Boolean(
      detail?.history?.hasMore && messageCursor,
    );
    const telemetryStreams = (
      ["runOutput", "activity", "runs"] as const
    ).filter(stream => detail?.telemetryHistory?.[stream]?.hasMore);
    if ((!loadMessages && telemetryStreams.length === 0) || olderLoad.current) {
      return;
    }
    olderLoad.current = true;
    setLoadingOlder(true);
    try {
      const loaded = await loadRetainedData(
        () => Promise.all([
          loadMessages
            ? api.getAgent(agentId, AGENT_HISTORY_PAGE_SIZE, messageCursor)
            : Promise.resolve(undefined),
          Promise.all(
            telemetryStreams.map(stream =>
              api.getAgentHistory(
                agentId,
                stream,
                AGENT_HISTORY_PAGE_SIZE,
                detail?.telemetryHistory?.[stream]?.cursor,
              ),
            ),
          ),
        ]),
        setOlderChatError,
        "Older Agent history could not be loaded.",
      );
      if (!loaded) return;
      const [messagePage, telemetryPages] = loaded;
      if (messagePage) {
        if (messagePage.history?.hasMore && messagePage.history.cursor === messageCursor) {
          setOlderChatError("Older Agent history did not advance. Please retry.");
          return;
        }
        setOlderMessages(current =>
          mergeMessagePage(
            current,
            messagePage,
            agentQuery.data?.messages ?? [],
          ),
        );
      }
      if (telemetryPages.length) {
        setOlderTelemetry(current =>
          telemetryPages.reduce(
            (state, page) => mergeTelemetryPage(state, page),
            current,
          ),
        );
      }
    } finally {
      olderLoad.current = false;
      setLoadingOlder(false);
    }
  }, [
    agentId,
    agentQuery.data?.messages,
    detail?.telemetryHistory,
    detail?.history?.cursor,
    detail?.history?.hasMore,
  ]);

  const savedReadingAnchor = useMemo(() => readChatScrollPosition(chatStateKey("scroll", `agent.${agentId}`)).anchor, [agentId]);
  const readingRestore = useRef<{owner: string; cursor?: string; done?: boolean}>({owner:agentId});
  if (readingRestore.current.owner !== agentId) readingRestore.current = {owner:agentId};
  const readingCursor = detail?.history?.cursor;
  const restoringReadingAnchor = Boolean(tab === "chat" && savedReadingAnchor?.messageId.startsWith("message-") &&
    !readingRestore.current.done && !focusMessageId && !focusTelemetry && !olderChatError &&
    detail?.history?.hasMore && readingCursor &&
    !detail.messages.some(message => `message-${message.id}` === savedReadingAnchor.messageId ||
      (savedReadingAnchor.orderKey && message.createdAt < savedReadingAnchor.orderKey)));

  useEffect(() => {
    if (tab !== "chat" || !detail || readingRestore.current.done) return;
    if (!restoringReadingAnchor || !readingCursor) {
      readingRestore.current.done = true;
      return;
    }
    if (loadingOlder || readingRestore.current.cursor === readingCursor) return;
    readingRestore.current.cursor = readingCursor;
    void loadOlderCombinedTimeline();
  }, [detail, loadOlderCombinedTimeline, loadingOlder, readingCursor, restoringReadingAnchor, tab]);

  const agentIdForHandle = useCallback(
    (handle: string): string | undefined =>
      agentIdForMentionHandle(agents, handle),
    [agents],
  );
  const agentNameForId = useCallback(
    (candidateId: string): string | undefined =>
      agents.find(candidate => candidate.id === candidateId)?.title,
    [agents],
  );
  const openCommunicationSourceFromMessage = useCallback(
    (message: MessageDto) =>
      onOpenCommunicationSource(
        message.conversationId!,
        message.communicationEventId!,
        message.communicationIntent === "collaboration"
          ? "collaboration"
          : "main",
      ),
    [onOpenCommunicationSource],
  );
  const chatPreviewScope = useMemo(
    () =>
      detail && projectedHealth?.runtimeActivity?.executionId
        ? {
            projectId: detail.agent.projectId,
            agentId: detail.agent.id,
            runId: projectedHealth.runtimeActivity.executionId,
          }
        : undefined,
    [
      detail?.agent.id,
      detail?.agent.projectId,
      projectedHealth?.runtimeActivity?.executionId,
    ],
  );
  const transcript = useMemo(
    () => agentTranscriptMarkdown(detail, agentNameForId),
    [agentNameForId, detail?.agent.title, detail?.messages],
  );

  const loadOlderTelemetry = async () => {
    const streams = telemetryStreamsForTab(tab).filter(
      stream => detail?.telemetryHistory?.[stream]?.hasMore,
    );
    if (!detail || streams.length === 0 || olderLoad.current) return;
    olderLoad.current = true;
    setLoadingOlder(true);
    try {
      const pages = await loadRetainedData(
        () => Promise.all(streams.map(stream =>
          api.getAgentHistory(
            agentId,
            stream,
            AGENT_HISTORY_PAGE_SIZE,
            detail.telemetryHistory?.[stream]?.cursor,
          ),
        )),
        setOlderTelemetryError,
        "Earlier Agent records could not be loaded.",
      );
      if (!pages) return;
      setOlderTelemetry(current =>
        pages.reduce((state, page) => mergeTelemetryPage(state, page), current),
      );
    } finally {
      olderLoad.current = false;
      setLoadingOlder(false);
    }
  };

  if (agentQuery.isLoading) {
    return (
      <Box sx={{ p: 3 }} role="status" aria-live="polite">
        <CircularProgress size={24} aria-label="Loading Agent" />
      </Box>
    );
  }

  if (agentQuery.isError && !agentQuery.data) {
    return (
      <Box sx={{ p: 2 }}>
        <WorkspaceQueryError initial read={workspaceRead(`agent:${agentId}`,"Agent",agentQuery,false)}/>
      </Box>
    );
  }

  if (!detail) {
    return (
      <Box sx={{ p: 2 }}>
        <Alert severity="warning">Agent not found.</Alert>
      </Box>
    );
  }

  const activeTelemetryStreams = telemetryStreamsForTab(tab);
  const hasOlderTelemetry = activeTelemetryStreams.some(
    stream => detail.telemetryHistory?.[stream]?.hasMore,
  );

  const models = selectedRuntime.models;
  const efforts = selectedRuntime.efforts;
  const speeds = selectedRuntime.speeds;
  const settingsEngineRegistration = engines.find(
    candidate => candidate.id === settingsEngine,
  );
  const settingsRuntime = runtimeControlState(settingsEngineRegistration, {
    model: settingsModel,
    effort: settingsEffort,
  });
  const settingsModels = settingsRuntime.models;
  const settingsEfforts = settingsRuntime.efforts;
  const relationships = agentRelationshipPresentation(
    detail.agent,
    agents,
    conversations,
  );
  const master = relationships.master;
  const headerChats = relationships.headerChats;
  const transcriptTitle = `${detail.agent.title} — Agent chat`;
  const transcriptMarkdown = transcript;
  const organizationalParent = relationships.organizationalParent;
  const lineageAgent = relationships.lineageAgent;
  const lineageAgentId = relationships.lineageAgentId;
  const lineageLabel = relationships.lineageLabel;
  const resetOrChangeEngine = (next: string) => {
    const nextEngine = engines.find(candidate => candidate.id === next);
    if (!nextEngine || !detail) return;
    if (next !== detail.agent.activeEngine && !window.confirm('Switch provider? The next Run starts a fresh provider session using saved Chat history.')) return;
    setSubmissionRuntimeIntent(value => value + 1);
    const resolved = resolveRuntimeSelection(
      nextEngine,
      preferencesQuery.data,
      project,
    );
    if (next === engine?.id && resolved.model === model && resolved.effort === effort && (resolved.speed ?? "") === (speed ?? "")) return;
    setRuntimeEngine(next);
    setModel(resolved.model);
    setEffort(resolved.effort);
    setSpeed(resolved.speed ?? "");
    setSettingsEngine(next);
    setSettingsModel(resolved.model);
    setSettingsEffort(resolved.effort);
    updateRuntimeSettings.mutate(
      {
        activeEngine: next,
        model: resolved.model || null,
        effort: resolved.effort || null,
        speed: resolved.speed || null,
      },
    );
  };
  const agentRuntimeControls = <AgentRuntimeControls
    engine={engine}
    engines={engines}
    model={model}
    models={models}
    effort={effort}
    efforts={efforts}
    speed={selectedRuntime.speed}
    speeds={speeds}
    selectedRuntime={selectedRuntime}
    scopeLabel={`${detail.agent.title} Next Run`}
    selectionKey={agentId}
    loading={modelCatalogLoading}
    onEngineChange={resetOrChangeEngine}
    onReset={() => { if (engine?.id) resetOrChangeEngine(engine?.id); }}
    onModelChange={next => {
      if (!engine || !detail) return;
      setSubmissionRuntimeIntent(value => value + 1);
      const resolved = selectedRuntime.selectModel(next);
      setSettingsEngine(engine.id);
      setSettingsModel(resolved.model);
      setSettingsEffort(resolved.effort);
      updateRuntimeSettings.mutate(
        {
          activeEngine: engine.id,
          model: resolved.model || null,
          effort: resolved.effort || null,
          speed: resolved.speed || null,
        },
      );
    }}
    onEffortChange={next => {
      if (!engine || !detail) return;
      setSubmissionRuntimeIntent(value => value + 1);
      const resolved = selectedRuntime.selectEffort(next);
      setSettingsEngine(engine.id);
      setSettingsModel(resolved.model);
      setSettingsEffort(resolved.effort);
      updateRuntimeSettings.mutate(
        {
          activeEngine: engine.id,
          model: resolved.model || null,
          effort: resolved.effort || null,
          speed: resolved.speed || null,
        },
      );
    }}
    onSpeedChange={next => {
      if (!engine || !detail) return;
      setSubmissionRuntimeIntent(value => value + 1);
      const resolved = selectedRuntime.selectSpeed(next);
      updateRuntimeSettings.mutate({
        activeEngine: engine.id,
        model: resolved.model || null,
        effort: resolved.effort || null,
        speed: resolved.speed || null,
      });
    }}
  />;

  const openTechnicalDetails = (focusId?: string) => {
    if(onOpenTechnicalDetails(focusId)===false)return;
    setAgentWorkFocus(focusId);
    setTab("technical");
  };

  const openActivityFile = (file: ResponseFileActivityDto) => {
    if (file.executionId) onOpenReview(file.path, file.executionId);
    else if (file.artifactId) onOpenArtifact(file.artifactId);
    else onOpenReview(file.path, file.executionId);
  };
  const activeBrowser = onOpenBrowser && activeBrowsersQuery.data?.find(session => session.agentId === agentId);
  const browserLabel = activeBrowser && browserPageLabel(activeBrowser);
  const settingsPane = (<>
    <AgentDetailSettingsController
      agent={detail.agent}
      engines={engines}
      modelCatalogLoading={modelCatalogLoading}
      settingsEngine={settingsEngine}
      settingsModel={settingsModel}
      settingsEffort={settingsEffort}
      settingsEngineRegistration={settingsEngineRegistration}
      settingsModels={settingsModels}
      settingsEfforts={settingsEfforts}
      runtimeSettingsDirty={runtimeSettingsDirty}
      runtimeSettingsPending={runtimeSaving}
      runtimeSettingsError={updateRuntimeSettings.error}
      recheckPending={recheckEngine.isPending}
      master={master}
      organizationalParent={organizationalParent}
      managementPermissionsPending={updateManagementPermissions.isPending}
      managementPermissionsError={updateManagementPermissions.error}
      mcpSummary={mcp.summary}
      configuredMcpCount={mcp.configuredCount}
      usableMcpCount={mcp.usableCount}
      mcpToolCountLabel={mcp.toolCountLabel}
      steering={engineCapability?.steering}
      onSettingsEngine={setSettingsEngine}
      onSettingsModel={setSettingsModel}
      onSettingsEffort={setSettingsEffort}
      onSaveRuntimeSettings={() => {
        if (settingsEngine !== detail.agent.activeEngine &&
            !window.confirm('Switch provider? The next Run starts a fresh provider session using saved Chat history.')) return;
        updateRuntimeSettings.mutate(undefined);
      }}
      onRecheckEngine={() => setRecheckEngineOpen(true)}
      onOpenMaster={onOpenMaster}
      onOpenAgent={onOpenAgent}
      onUpdateManagementPermissions={value =>
        updateManagementPermissions.mutate(value)
      }
      onChangeReportingLine={() => {
        setOrganizationParentId(detail.agent.managerAgentId ?? "");
        setOrganizationOpen(true);
      }}
    />
    {!auditOnly&&settingsExtension.render?.("agent",detail.agent.id)}
  </>);

  return (
    <OutgoingMessageProvider scope={agentId} draftScope={`agent:${agentId}`} profile={preferencesQuery.data?.profile}><Box data-assistant-messages={assistantMessages||undefined}
      sx={{
        width: "100%",
        maxWidth: "100%",
        height: "100%",
        maxHeight: "100%",
        minHeight: 0,
        minWidth: 0,
        overflow: "hidden",
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        gridTemplateRows: `auto auto ${activeBrowser && !assistantMessages ? "auto " : ""}${pause?.reason === "access_restricted" ? "auto " : ""}minmax(0, 1fr) auto`,
      }}
    >
      <AgentDetailHeader
        standalone={standalone}
        assistantWorkerActive={assistantMessages && agents.some(worker =>
          worker.managerAgentId === agentId && statusByAgentId.get(worker.id) === "running")}
        agent={detail.agent}
        projectLabel={project?.label}
        chats={headerChats}
        lineageAgent={lineageAgent}
        lineageAgentId={lineageAgentId}
        lineageLabel={lineageLabel}
        status={status}
        health={projectedHealth}
        healthConfirmedAt={healthConfirmedAt}
        statusLoading={statusLoading}
        connectionStatus={agentConnectionStatus}
        phaseEvidenceFresh={phaseResourceFresh(workspaceConnection,'Agent Statuses')}
        startedAt={status === "running" ? runtimeActivity?.startedAt : undefined}
        agentNameForId={agentNameForId}
        tab={auditOnly&&['subagents','settings'].includes(tab)?'chat':tab}
        showSubagents={showSubagents}
        transcriptMarkdown={transcriptMarkdown}
        transcriptTitle={transcriptTitle}
        onOpenProject={onOpenProject}
        onOpenChat={onOpenMaster}
        onOpenAgent={onOpenAgent}
        paused={Boolean(pause)}
        accessRestricted={pause?.reason === "access_restricted"}

        onExportPackage={() => setExportOpen(true)}
        onDuplicate={conversations.length ? () => setDuplicateOpen(true) : undefined}
        onOpenTechnical={() => openTechnicalDetails()}
        onRename={() => {
          setRenameValue(detail.agent.title);
          setRenameOpen(true);
        }}
        onCreateAgent={() => onNewSubagent(agentId)}
        onChangeReportingLine={() => {
          setOrganizationParentId(detail.agent.managerAgentId ?? "");
          setOrganizationOpen(true);
        }}
        onDelete={() => setDeleteOpen(true)}
        onTabChange={changeTab}
      />

      <Box><WorkspaceQueryError read={workspaceRead(`agent:${agentId}`,"Agent",agentQuery,detail.agent.id===agentId)}/></Box>
      {assistantMessages && activeBrowser && chrome?.browserActionHost && createPortal(
        <Tooltip title="Open Browser"><IconButton aria-label="Open Browser" onClick={() => onOpenBrowser?.(activeBrowser.runId)}
          sx={{width:44,height:44}}><LanguageOutlinedIcon sx={{fontSize:20}}/></IconButton></Tooltip>,
        chrome.browserActionHost,
      )}
      {activeBrowser && !assistantMessages ? (
        <Alert
          severity="info"
          role="region"
          aria-label="Agent Browser Status"
          sx={{
            mx: { xs: 1, sm: 2 },
            mt: 1,
            minWidth: 0,
            py: 0,
            alignItems: "center",
            "& .MuiAlert-message": { minWidth: 0 },
            "& .MuiAlert-action": { flexShrink: 0, alignSelf: "center", pt: 0 },
          }}
          action={
            <Button color="inherit" size="small" sx={{ minHeight: 44 }} onClick={() => onOpenBrowser?.(activeBrowser.runId)}>
              View Browser
            </Button>
          }
        >
          <Typography variant="body2" noWrap>
            {activeBrowser.status === "opening"
              ? activeBrowser.queuePosition
                ? `Browser queued · position ${activeBrowser.queuePosition}`
                : "Browser is opening"
              : "Browser active"}
          </Typography>
          <Typography component="div" variant="caption" noWrap>
            {activeBrowser.status !== "opening" && browserLabel ? `${browserLabel} · ` : null}
            {activeBrowser.profileMode === "trusted" && activeBrowser.profileName
              ? `Trusted profile: ${activeBrowser.profileName}`
              : "Disposable profile"}
          </Typography>
          {activeBrowser.controlOwner === "operator" ? (
            <Typography component="div" variant="caption" noWrap>Operator has control</Typography>
          ) : null}
        </Alert>
      ) : null}

      {pause?.reason === "access_restricted" && <Alert severity="warning" sx={{ mx: { xs: 1, sm: 2 }, mt: 1 }}
        action={<Stack direction="row" spacing={1}><Button variant="text" color="inherit" size="small" onClick={() => changeTab("chat")}>View Chat</Button><Button variant="text" color="inherit" size="small" onClick={() => openTechnicalDetails()}>View Work Log</Button></Stack>}>
        Work is paused because an access restriction was requested. Resume is unavailable while earlier context and uncertain effects require review. Review the existing Chat and Work log.
      </Alert>}

      <AgentDetailPanels
        tab={auditOnly&&['subagents','settings'].includes(tab)?'chat':tab}
        detail={detail}
        chatMessages={visibleChatMessages}
        agentId={agentId}
        agents={agents}
        conversations={conversations}
        engines={engines}
        statusByAgentId={statusByAgentId}
        healthByAgentId={healthByAgentId}
        healthConfirmedAt={healthConfirmedAt}
        decisionReviewAction={decisionReviewAction}
        operatorProfile={preferencesQuery.data?.profile}
        agentNameForId={agentNameForId}
        agentIdForHandle={agentIdForHandle}
        chatPreviewScope={chatPreviewScope}
        loadingOlder={loadingOlder}
        readingPosition={{ anchor: savedReadingAnchor, loading: restoringReadingAnchor }}
        olderChatError={olderChatError}
        olderTelemetryError={olderTelemetryError}
        hasOlderTelemetry={hasOlderTelemetry}
        activeExecutionId={runtimeActivity?.executionId}
        replyQueued={assistantMessages && detail.messages.findLast(message => message.role === "user")
          ?.deliveryReceipts?.some(receipt => receipt.targetAgentId === agentId && receipt.state === "queued" &&
            !receipt.executionId && Boolean(receipt.queueWaitReason))}
        replyPreparationRunId={assistantMessages && status === "running" && !pause && !stopping &&
          projectedHealth?.phase?.kind !== "stopping" &&
          projectedHealth?.latestRun?.runId === runtimeActivity?.executionId &&
          (projectedHealth?.latestRun?.wakeCause === "direct_message" || projectedHealth?.latestRun?.wakeCause === "project_request")
          ? runtimeActivity?.executionId : undefined}
        focusTelemetry={focusTelemetry}
        projectRoot={project?.hostPath}
        delegatedAgentCount={relationships.delegatedAgentCount}
        onCloseTechnical={() => changeTab("chat")}
        agentWorkFocus={agentWorkFocus}
        settingsPane={settingsPane}
        onOpenAgent={onOpenAgent}
        onOpenAgentSettings={onOpenAgentSettings}
        onOpenMessageSource={openCommunicationSourceFromMessage}
        onLoadOlderChat={() => void loadOlderCombinedTimeline()}
        onLoadOlderTelemetry={() => void loadOlderTelemetry()}
        onOpenFile={openActivityFile}
        onNewSubagent={onNewSubagent}
        onAgentsDeleted={onAgentsDeleted}
        onOpenArtifact={onOpenArtifact}
      />

      {tab!=="chat"&&<ImportedCommunications key={detail.agent.id} agentId={detail.agent.id}/>}

      {auditOnly?<Alert severity="info" sx={{m:1}}>Read-only Agent history</Alert>:<AgentDetailComposer
        visible={tab === "chat"}
        queuedMessageNotice={queuedMessageNotice}
        queuedRead={workspaceRead(`agent:${agentId}`,"Queued Messages",queuedMessagesQuery)}
        queuedMessageFailure={queuedMessageFailure}
        cancellationError={[
          pause?.error,
          pauseResume.isError&&pauseResume.variables?.identity===controlIdentity
            ? `Pause or Resume failed. ${pauseResume.error instanceof Error ? pauseResume.error.message : String(pauseResume.error)}`
            : undefined,
          cancelRun.isError&&cancelRun.variables?.agentId===agentId&&cancelRun.variables?.targetRunId===(runtimeActivity?.executionId??pause?.runId)
            ? `Stop failed. ${cancelRun.error instanceof Error ? cancelRun.error.message : String(cancelRun.error)}`
            : undefined,
        ].filter(Boolean).join("\n") || undefined}
        providerUsageState={providerUsageState}
        agentId={agentId}
        onCloseProviderUsage={() => setProviderUsageState(undefined)}
        conversationId={detail.agent.conversationId}
        queuedMessages={visibleQueuedMessages}
        attachmentNamesForQueuedMessage={queued => detail.messages.find(message => message.id === queued.messageId || message.communicationEventId === queued.messageId)?.attachments?.map(attachment => attachment.name)}
        queuedBusy={
          cancelQueuedMessage.isPending ||
          editQueuedMessage.isPending ||
          steerQueuedMessage.isPending
        }
        onSteerQueued={message =>
          steerQueuedMessage.mutateAsync(message.deliveryId)
        }
        onEditQueued={(message, text) =>
          editQueuedMessage.mutateAsync({
            deliveryId: message.deliveryId,
            text,
          })
        }
        onDeleteQueued={message =>
          cancelQueuedMessage.mutateAsync(message.deliveryId)
        }
        composer={{
          destinationMode: "fixed",
          defaultDestination: {
            handle: detail.agent.handle,
            binding: {
              projectId: detail.agent.projectId,
              handle: detail.agent.handle,
              agentId: detail.agent.id,
              currentHandle: detail.agent.handle,
              currentTitle: detail.agent.title,
            },
            selectionKey: `agent:${detail.agent.id}:${detail.agent.title}`,
          },
          commands,
          capabilities: engineIsAvailable(engine)
            ? engineCapability?.composerCapabilities
            : [],
          enableVoiceDictation: true,
          voiceContext: tab === "chat" && detail.agent.conversationId ? {
            projectId: detail.agent.projectId,
            conversationId: detail.agent.conversationId,
            agents: [detail.agent],
            selectedAgentId: detail.agent.id,
            lockAgent: true,
            onOpenRecovery: onOpenVoiceReply ?? (() => setTab('chat')),
          } : undefined,
          insertTextRequest: voiceDraft,
          onCapabilitiesOpen: () =>
            onRefreshCapabilities({ engineId: engine?.id, model, agentId }),
          projectId: detail.agent.projectId,
          draftStorageKey: chatStateKey("draft", `agent.${agentId}`),
          conversationDraftId: `agent:${agentId}`,
          submissionRuntimeKey: JSON.stringify([
            engine?.id ?? "",
            model,
            effort,
            speed,
          ]),
          submissionRuntimeIntentKey: String(submissionRuntimeIntent),
          controls: !standalone||assistantMessages?agentRuntimeControls:undefined,
          assistantMessages,
          queueReviewHref: assistantMessages?productWorkspacePath(`/projects/${encodeURIComponent(detail.agent.projectId)}/agents/${encodeURIComponent(agentId)}?view=chat`):undefined,
          disabled: false,
          submissionDisabled: runtimeSaving,
          running: Boolean(runtimeActivity?.executionId || pause?.runId),
          allowSendWhileRunning: true,
          cancelPending: stopping,
          runControl: {paused:Boolean(pause),pending:pausePending,resumeDisabled:pause?.reason==='access_restricted',onPauseResume},
          placeholder: assistantMessages?"":runtimeActivity
            ? `Steer ${detail.agent.title}'s active response · Queue sends next`
            : `Message ${detail.agent.title} directly`,
          agentResponding: Boolean(runtimeActivity),
          onSend: submitAgentMessage("steer"),
          onCommand: invokeAgentCommand,
          onQueue: assistantMessages?undefined:submitAgentMessage("queue"),
          onCancel: stopActiveRun,
        }}
      />}

      {!auditOnly&&<AgentDetailDialogs
        recheckEngine={{
          open: recheckEngineOpen,
          pending: recheckEngine.isPending,
          error: recheckEngine.isError
            ? String(recheckEngine.error)
            : undefined,
          onCancel: () => {
            recheckEngine.reset();
            setRecheckEngineOpen(false);
          },
          onConfirm: () => {
            if (!settingsEngineRegistration) return;
            recheckEngine.mutate(settingsEngineRegistration.id, {
              onSuccess: () => setRecheckEngineOpen(false),
            });
          },
        }}
        deletion={{
          open: deleteOpen,
          projectId: detail.agent.projectId,
          rootAgentIds: [detail.agent.id],
          onClose: () => setDeleteOpen(false),
          onDeleted: (deletedAgentIds) => {
            setDeleteOpen(false);
            onDeleted(deletedAgentIds);
          },
        }}
        rename={{
          renameOpen,
          setRenameOpen,
          renameValue,
          setRenameValue,
          rename,
        }}
        organization={{
          open: organizationOpen,
          onClose: () => setOrganizationOpen(false),
          organizationParentId,
          setOrganizationParentId,
          agent: detail.agent,
          agents,
          updateOrganization,
        }}
      />}
      {!auditOnly&&<AgentPackageExportDialog
        open={exportOpen}
        source={detail.agent}
        agents={agents}
        onClose={() => setExportOpen(false)}
        onCopy={copyAgentPackage}
        onDownload={downloadAgentPackage}
      />}
      {!auditOnly&&<AgentDuplicateDialog
        open={duplicateOpen}
        source={detail.agent}
        agents={agents}
        conversations={conversations}
        onClose={() => setDuplicateOpen(false)}
        onCreated={onOpenAgent}
      />}
    </Box></OutgoingMessageProvider>
  );
}
