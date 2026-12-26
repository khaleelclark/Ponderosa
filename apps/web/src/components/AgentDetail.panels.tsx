import { Alert, Box, Button } from "@mui/material";
import type {
  AgentDetailDto,
  AgentDto,
  AgentHealthDto,
  ConversationDto,
  ResponseFileActivityDto,
  WorkspacePreferencesDto,
} from "@ponderosa/core";
import { useEffect, useMemo, useState, type ReactNode, type ComponentProps } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentStatus } from "../agents";
import { api } from "../api";
import { queryKeys } from "../queryKeys";
import { scrollFocusedMessageIntoView } from "../messageFocus";
import { chatStateKey, readChatState } from "../chatState";
import type { AgentTelemetryFocus } from "../routing";
import { AgentsTab } from "./AgentsTab";
import type { AgentTab } from "./AgentDetail.helpers";
import { AgentWorkInspector } from "./AgentWorkInspector";
import { ChatPane } from "./chat/ChatPane";
import { ArtifactsPane } from "./filePreview/ArtifactsPane";
import { useConversationNotificationVisibility } from "./useConversationNotificationVisibility";

interface AgentDetailPanelsProps {
  tab: AgentTab;
  detail: AgentDetailDto;
  chatMessages: AgentDetailDto["messages"];
  agentId: string;
  agents: AgentDto[];
  conversations: ConversationDto[];
  engines: ComponentProps<typeof AgentsTab>["engines"];
  statusByAgentId: ReadonlyMap<string, AgentStatus>;
  healthConfirmedAt?: string;
  healthByAgentId: ReadonlyMap<string, AgentHealthDto>;
  decisionReviewAction?: ReactNode;
  operatorProfile?: WorkspacePreferencesDto["profile"];
  agentNameForId: NonNullable<ComponentProps<typeof ChatPane>["agentNameForId"]>;
  agentIdForHandle: NonNullable<ComponentProps<typeof ChatPane>["agentIdForHandle"]>;
  chatPreviewScope: ComponentProps<typeof ChatPane>["previewScope"];
  loadingOlder: boolean;
  readingPosition?: ComponentProps<typeof ChatPane>["readingPosition"];
  olderChatError?: string;
  olderTelemetryError?: string;
  hasOlderTelemetry: boolean;
  activeExecutionId?: string;
  replyQueued?: boolean;
  replyPreparationRunId?: string;
  focusTelemetry?: AgentTelemetryFocus;
  projectRoot?: string;
  delegatedAgentCount: number;
  agentWorkFocus?: string;
  settingsPane: JSX.Element;
  onOpenAgent(agentId: string): void;
  onOpenAgentSettings(agentId: string): void;
  onOpenMessageSource: NonNullable<
    ComponentProps<typeof ChatPane>["onOpenMessageSource"]
  >;
  onLoadOlderChat(): void;
  onLoadOlderTelemetry(): void;
  onOpenFile(file: ResponseFileActivityDto): void;
  onNewSubagent(managerAgentId: string): void;
  onAgentsDeleted(agentIds: string[]): void;
  onOpenArtifact(artifactId: string): void;
  onCloseTechnical(): void;
}

export function AgentDetailPanels({
  tab,
  detail,
  chatMessages,
  agentId,
  agents,
  conversations,
  engines,
  statusByAgentId,
  healthConfirmedAt,
  healthByAgentId,
  decisionReviewAction,
  operatorProfile,
  agentNameForId,
  agentIdForHandle,
  chatPreviewScope,
  loadingOlder,
  readingPosition,
  olderChatError,
  olderTelemetryError,
  hasOlderTelemetry,
  activeExecutionId,
  replyQueued,
  replyPreparationRunId,
  focusTelemetry,
  projectRoot,
  delegatedAgentCount,
  agentWorkFocus,
  settingsPane,
  onOpenAgent,
  onOpenAgentSettings,
  onOpenMessageSource,
  onLoadOlderChat,
  onLoadOlderTelemetry,
  onOpenFile,
  onNewSubagent,
  onAgentsDeleted,
  onOpenArtifact,
  onCloseTechnical,
}: AgentDetailPanelsProps): JSX.Element {
  const queryClient = useQueryClient();
  const markCommunicationVisible = useConversationNotificationVisibility(
    queryClient,
  );
  const decisions = useQuery({
    queryKey: [...queryKeys.decisions.all, "agent", agentId, "pending"],
    queryFn: ({ signal }) => api.listDecisions({ projectId: detail.agent.projectId, agentId, status: "pending" }, signal),
    enabled: tab === "chat",
  });
  const pendingDecisions = useMemo(() => [...new Map((decisions.data ?? [])
    .filter(decision => decision.status === "pending" && decision.agentId === agentId && decision.projectId === detail.agent.projectId)
    .map(decision => [decision.id, decision])).values()], [decisions.data, agentId, detail.agent.projectId]);
  const viewDecision = () => {
    const target = document.getElementById(`decision:${pendingDecisions[0]?.id}`);
    if (target) { target.focus({ preventScroll: true }); scrollFocusedMessageIntoView(target); }
  };
  const [visibleSubagentCount, setVisibleSubagentCount] = useState(25);
  useEffect(() => setVisibleSubagentCount(25), [detail.agent.id]);
  const panes: Record<AgentTab, JSX.Element> = {
    chat: (
      <Box
        sx={{ height: "100%", minHeight: 0, minWidth: 0, overflow: "hidden" }}
      >
          <ChatPane
          active={tab === "chat"}
          conversationId={detail.agent.conversationId}
          pendingDecisions={pendingDecisions}
          decisionEvents={detail.decisionEvents}
          messages={chatMessages}
          agentName={detail.agent.title}
          agentNameForId={agentNameForId}
          agentIdForHandle={agentIdForHandle}
          onOpenAgent={onOpenAgent}
          onOpenMessageSource={onOpenMessageSource}
          onCommunicationVisible={markCommunicationVisible}
          operatorProfile={operatorProfile}
          projectId={detail.agent.projectId}
          activity={detail.activity}
          runOutput={detail.runOutput}
          runs={detail.runs}
          pausedRunId={detail.coordinationV3?.pause?.runId}
          activeExecutionId={activeExecutionId}
          replyQueued={replyQueued}
          replyPreparationRunId={replyPreparationRunId}
          projectRoot={projectRoot}
          onOpenFile={onOpenFile}
          focusId={
            focusTelemetry?.stream === "activity" ||
            focusTelemetry?.stream === "runOutput"
              ? focusTelemetry.id
              : undefined
          }
          fileOwnerAgentId={detail.agent.id}
          previewScope={chatPreviewScope}
          scrollStorageKey={chatStateKey("scroll", `agent.${agentId}`)}
          readingPosition={readingPosition}
          hasOlder={Boolean(
            detail.history?.hasMore || hasOlderTelemetry,
          )}
          loadingOlder={loadingOlder}
          onLoadOlder={onLoadOlderChat}
          historyError={olderChatError}
        />
      </Box>
    ),
    subagents: (
      <AgentsTab
        agents={agents}
        projectId={detail.agent.projectId}
        engines={engines}
        conversations={conversations}
        statusByAgentId={statusByAgentId}
        healthByAgentId={healthByAgentId}
        healthConfirmedAt={healthConfirmedAt}
        onOpenAgent={onOpenAgent}
        onOpenAgentSettings={onOpenAgentSettings}
        onNewAgent={onNewSubagent}
        onAgentsDeleted={(_projectId, agentIds) =>
          onAgentsDeleted(agentIds)}
        selectionAllowed={false}
        organizationRootAgentId={detail.agent.id}
        visibleLimit={visibleSubagentCount}
        collectionFooter={filteredCount =>
          filteredCount > visibleSubagentCount ? (
            <Button
              color="inherit"
              onClick={() => setVisibleSubagentCount(count => count + 25)}
            >
              Load Older Agents
            </Button>
          ) : null}
        collection={{
          title: `${detail.agent.title} Agents`,
          detail: `${delegatedAgentCount} delegated ${
            delegatedAgentCount === 1 ? "Agent" : "Agents"
          }`,
          totalCount: delegatedAgentCount,
          variant: "embedded",
        }}
      />
    ),
    artifacts: (
      <ArtifactsPane
        artifacts={detail.artifacts}
        agentId={agentId}
        agentTitle={detail.agent.title}
        projectId={detail.agent.projectId}
        projectRoot={projectRoot}
        initialArtifactId={
          focusTelemetry?.stream === "artifacts"
            ? focusTelemetry.id
            : readChatState(chatStateKey("view", `agent.${agentId}.artifact`))
        }
        onSelectArtifact={onOpenArtifact}
      />
    ),
    settings: <></>,
    technical: (
      <AgentWorkInspector
        open
        projectId={detail.agent.projectId}
        agentId={detail.agent.id}
        focus={agentWorkFocus ? { id: agentWorkFocus } : undefined}
        onClose={onCloseTechnical}
        backLabel="Back To Agent"
      />
    ),
  };
  const panelLabel = tab === "technical" ? "Technical details"
    : tab === "artifacts" ? "Files & Results"
      : tab[0]!.toUpperCase() + tab.slice(1);

  return (
    <Box
      sx={{
        position: "relative",
        height: "100%",
        maxHeight: "100%",
        minHeight: 0,
        minWidth: 0,
        overflow: "hidden",
      }}
    >
      <Box
        role="tabpanel"
        aria-label="Chat Panel"
        tabIndex={tab === "chat" ? 0 : -1}
        hidden={tab !== "chat"}
        sx={{
          height: "100%",
          maxHeight: "100%",
          minHeight: 0,
          minWidth: 0,
          overflow: "hidden",
          outlineOffset: -2,
          display: tab === "chat" ? "grid" : "none",
          gridTemplateColumns: "minmax(0, 1fr)",
          gridTemplateRows: "auto minmax(0, 1fr)",
        }}
      >
        <Box sx={{ minWidth: 0 }}>
          {pendingDecisions.length ? <Alert severity="warning"
            action={pendingDecisions.length > 1 && decisionReviewAction ? decisionReviewAction
              : <Button color="inherit" size="small" onClick={viewDecision}>View Decision</Button>}
            sx={{ mx: { xs: 1.5, md: 2.5 }, mt: 1, alignItems: "center", "& .MuiAlert-message": { minWidth: 0, overflowWrap: "anywhere" } }}>
            {detail.agent.title} has {pendingDecisions.length === 1 ? "a decision" : `${pendingDecisions.length} decisions`}
          </Alert> : null}
          {decisions.isError ? <Alert severity="error" action={<Button color="inherit" onClick={() => void decisions.refetch()}>Retry</Button>} sx={{ m: 1 }}>
            Agent decisions could not be refreshed.
          </Alert> : null}
        </Box>
        {panes.chat}
      </Box>
      {tab !== "chat" ? (
        <Box
          role="tabpanel"
          aria-label={`${panelLabel} Panel`}
          tabIndex={0}
          sx={{
            height: "100%",
            maxHeight: "100%",
            minHeight: 0,
            minWidth: 0,
            overflow: tab === "technical" ? "hidden" : "auto",
            outlineOffset: -2,
            display: tab === "settings" ? "block" : "grid",
            gridTemplateRows: `${hasOlderTelemetry ? "auto " : ""}${olderTelemetryError ? "auto " : ""}minmax(0, 1fr)`,
          }}
        >
          {hasOlderTelemetry ? (
            <Button
              size="small"
              color="inherit"
              disabled={loadingOlder}
              onClick={onLoadOlderTelemetry}
              sx={{ justifySelf: "center", my: 0.5 }}
            >
              {loadingOlder ? "Loading…" : "Load Earlier Records"}
            </Button>
          ) : null}
          {olderTelemetryError ? (
            <Alert
              severity="error"
              action={<Button color="inherit" size="small" onClick={onLoadOlderTelemetry}>Retry</Button>}
              sx={{ m: 1 }}
            >
              {olderTelemetryError}
            </Alert>
          ) : null}
          {tab === "settings" ? settingsPane : panes[tab]}
        </Box>
      ) : null}
    </Box>
  );
}
