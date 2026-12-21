import {ConversationChromeContext} from './ConversationChromeContext';
import {createPortal} from 'react-dom';
import {useWorkspaceReadOnly} from "./WorkspaceReadOnlyContext";
import AccountTreeOutlinedIcon from "@mui/icons-material/AccountTreeOutlined";
import ChatBubbleOutlineIcon from "@mui/icons-material/ChatBubbleOutline";
import ContentCopyOutlinedIcon from "@mui/icons-material/ContentCopyOutlined";
import DataObjectOutlinedIcon from "@mui/icons-material/DataObjectOutlined";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import DownloadOutlinedIcon from "@mui/icons-material/DownloadOutlined";
import DriveFileRenameOutlineIcon from "@mui/icons-material/DriveFileRenameOutline";
import Inventory2OutlinedIcon from "@mui/icons-material/Inventory2Outlined";
import PersonAddAlt1Icon from "@mui/icons-material/PersonAddAlt1";
import SettingsOutlinedIcon from "@mui/icons-material/SettingsOutlined";
import SmartToyOutlinedIcon from "@mui/icons-material/SmartToyOutlined";
import { Box, Button, IconButton, Link, Popover, Stack, Tooltip, Typography, useMediaQuery } from "@mui/material";
import { useContext, useState } from "react";
import type { AgentDto, AgentHealthDto } from "@ponderosa/core";
import { copyText } from "../clipboard";
import {
  agentStatusLabel,
  agentStatusPresentation,
  type AgentStatus,
} from "../agents";
import { downloadMarkdownTranscript, transcriptFileName } from "../chatTranscript";
import { formatExecutionElapsed } from "../time";
import { ChatOverflowMenu } from "./ChatOverflowMenu";
import { useMutationNotification } from "./MutationNotifications";
import type { AgentTab } from "./AgentDetail.helpers";
import {
  AgentHeaderRelationships,
  type AgentHeaderChat,
} from "./HeaderRelationshipLinks";
import { TabbedWorkspaceFrame } from "./WorkspaceFrame";
import { PrimaryHeaderActionsOutlet } from "./PrimaryHeaderActions";
import { useAgentRunClock } from "./useAgentRunClock";
import type { WorkspaceConnectionStatus } from "../hooks/useWorkspaceStream";
import { SemanticStatus, semanticStatusColorToken } from "./SemanticStatus";

export const AGENT_DETAIL_TABS: Array<{
  value: AgentTab;
  label: string;
  shortLabel?: string;
  icon: JSX.Element;
}> = [
  { value: "chat", label: "Chat", icon: <ChatBubbleOutlineIcon fontSize="small" /> },
  { value: "subagents", label: "Subagents", shortLabel: "Team", icon: <AccountTreeOutlinedIcon fontSize="small" /> },
  {
    value: "artifacts",
    label: "Files & Results",
    shortLabel: "Files",
    icon: <Inventory2OutlinedIcon fontSize="small" />,
  },
  { value: "settings", label: "Settings", icon: <SettingsOutlinedIcon fontSize="small" /> },
];

function AgentRunState({
  status,
  health,
  statusLoading,
  connectionStatus,
  phaseEvidenceFresh,
  startedAt,
  agentNameForId,
  paused, accessRestricted, visibleMobileLabel = false, contact = false, assistantWorkerActive = false,
}: {
  status: AgentStatus;
  paused?: boolean;
  accessRestricted?: boolean;
  visibleMobileLabel?: boolean;
  contact?: boolean;
  assistantWorkerActive?: boolean;
  health?: AgentHealthDto;
  statusLoading?: boolean;
  connectionStatus: WorkspaceConnectionStatus;
  phaseEvidenceFresh: boolean;
  startedAt?: string;
  agentNameForId(agentId: string): string | undefined;
}): JSX.Element {
  const mobile = useMediaQuery("(max-width: 899.95px)");
  const [detailAnchor, setDetailAnchor] = useState<HTMLElement | null>(null);
  const now = useAgentRunClock(startedAt);
  const presentation = paused ? {
    status: "waiting" as const,
    label: accessRestricted ? "Access review" : "Paused",
    detail: accessRestricted ? "Work is held because an access restriction was requested. Earlier context requires review." : "Paused by you. Unfinished work is held until Resume; Stop ends the held work.",
    lastProgress: undefined,
    accessibleLabel: accessRestricted ? "Work is held because an access restriction was requested. Earlier context requires review." : "Paused by you. Unfinished work is held until Resume; Stop ends the held work.",
  } : agentStatusPresentation(health, {
    status,
    connectionStatus,
    phaseEvidenceFresh,
    agentNameForId,
  });
  const elapsed = !paused && startedAt ? formatExecutionElapsed(startedAt, now) : undefined;
  const runState = elapsed
    ? `${presentation.label} · ${elapsed}`
    : presentation.label;
  const connectionState = connectionStatus === "live" && phaseEvidenceFresh
    ? "Live"
    : connectionStatus === "live" ? "Refreshing status"
    : connectionStatus === "stale"
      ? "Stale"
      : connectionStatus === "unavailable"
        ? "Unavailable"
        : connectionStatus === "connecting"
          ? "Connecting"
          : "Reconnecting";
  const details = [
    presentation.detail === presentation.accessibleLabel ? undefined : presentation.detail,
    health?.latestRun && health.latestRun.runId !== health.executionId ? `Latest Run: ${agentStatusLabel(health.latestRun.status)} · ${new Date(health.latestRun.updatedAt).toLocaleString()}` : undefined,
    health?.assignedWorkOutcome ? "Assigned Work: " + agentStatusLabel(health.assignedWorkOutcome.status) : undefined,
    health?.attention ? "Needs attention: " + agentStatusLabel(health.attention.status) : undefined,
  ];
  const visibleLabel = runState;
  // UI037: brief reconnect/refresh stays quiet; only stale or unavailable evidence is
  // de-emphasized, and real failures or attention states are never faded.
  const faded = (connectionStatus === "stale" || connectionStatus === "unavailable")
    && !["error", "failed", "needs_attention", "needs_decision", "blocked"].includes(presentation.status);
  const accessibleDetail = [presentation.accessibleLabel, elapsed, ...details, `Workspace status: ${connectionState}`].filter(Boolean).join(" · ");
  if (!paused && statusLoading) return <Typography component="span" variant="caption" role="status">Loading status…</Typography>;
  if (contact) {
    const workerOnly = presentation.status === "idle" && assistantWorkerActive;
    const label = workerOnly ? "Working" : presentation.label;
    const detail = workerOnly ? "An Assistant worker is active." : accessibleDetail;
    return <Tooltip title={detail}><Box component="span" role="status" tabIndex={0} aria-label={detail} sx={{display:'flex',alignItems:'center',justifyContent:'center',gap:.75,minWidth:0,minHeight:24,color:'text.secondary',opacity:faded?.65:1}}>
      <Typography component="span" variant="caption" noWrap>{label}</Typography>
      <Box component="span" aria-hidden="true" sx={{width:7,height:7,flex:'0 0 7px',borderRadius:'50%',bgcolor:theme=>semanticStatusColorToken(workerOnly ? "working" : presentation.status,theme.palette.mode)}}/>
    </Box></Tooltip>;
  }
  const showMobileLabel = visibleMobileLabel || presentation.status === "needs_decision";
  if (mobile && !paused) return <>
    <Tooltip title={accessibleDetail}><IconButton size="small" aria-label={accessibleDetail}
      onClick={event => setDetailAnchor(event.currentTarget)} sx={{ width: showMobileLabel ? "auto" : 44, minWidth: 44, height: 44, gap: 0.5, borderRadius: showMobileLabel ? 1 : "50%" }}>
      <Box component="span" sx={{ width: 10, height: 10, borderRadius: "50%", bgcolor: theme => semanticStatusColorToken(presentation.status, theme.palette.mode) }} />
      {showMobileLabel && <Typography component="span" variant="caption" noWrap>{presentation.label}</Typography>}
    </IconButton></Tooltip>
    <Popover open={Boolean(detailAnchor)} anchorEl={detailAnchor} onClose={() => setDetailAnchor(null)}
      anchorOrigin={{ vertical: "bottom", horizontal: "right" }} transformOrigin={{ vertical: "top", horizontal: "right" }}>
      <Typography role="status" variant="body2" sx={{ p: 1.5, maxWidth: "min(320px, calc(100vw - 32px))" }}>{accessibleDetail}</Typography>
    </Popover>
  </>;
  return (
    <Stack direction="row" gap={0.5} flexWrap="wrap" alignItems="center" sx={{ minWidth: 0, flexShrink: 1, opacity: faded ? .65 : 1 }}>
      <SemanticStatus
        status={presentation.status}
        label={visibleLabel}
        accessibleLabel={presentation.accessibleLabel}
        detail={accessibleDetail}
      />
      {presentation.lastProgress && <Typography variant="caption" color="text.secondary">{presentation.lastProgress}</Typography>}
    </Stack>
  );
}

interface AgentDetailHeaderProps {
  standalone?:boolean;
  assistantWorkerActive?: boolean;
  agent: AgentDto;
  projectLabel?: string;
  chats: AgentHeaderChat[];
  lineageAgent?: AgentDto;
  lineageAgentId?: string;
  lineageLabel: string;
  status: AgentStatus;
  health?: AgentHealthDto;
  statusLoading?: boolean;
  connectionStatus: WorkspaceConnectionStatus;
  phaseEvidenceFresh: boolean;
  startedAt?: string;
  agentNameForId(agentId: string): string | undefined;
  tab: AgentTab;
  showSubagents: boolean;
  transcriptMarkdown: string;
  transcriptTitle: string;
  onOpenProject(): void;
  onOpenChat(conversationId: string): void;
  onOpenAgent(agentId: string): void;
  paused?:boolean;
  accessRestricted?:boolean;
  onExportPackage(): void;
  onDuplicate?(): void;
  onOpenTechnical(): void;
  onRename(): void;
  onCreateAgent(): void;
  onChangeReportingLine(): void;
  onDelete(): void;
  onTabChange(tab: AgentTab): void;
}

export function AgentDetailHeader({
  standalone=false,
  assistantWorkerActive,
  agent,
  projectLabel,
  chats,
  lineageAgent,
  lineageAgentId,
  lineageLabel,
  health,
  statusLoading,
  status,
  connectionStatus,
  phaseEvidenceFresh,
  startedAt,
  agentNameForId,
  tab,
  showSubagents,
  transcriptMarkdown,
  transcriptTitle,
  onOpenProject,
  onOpenChat,
  onOpenAgent,
  paused, accessRestricted,
  onExportPackage,
  onDuplicate,
  onOpenTechnical,
  onRename,
  onCreateAgent,
  onChangeReportingLine,
  onDelete,
  onTabChange,
}: AgentDetailHeaderProps): JSX.Element {
  const auditOnly=useWorkspaceReadOnly();
  const conversationChrome=useContext(ConversationChromeContext);
  const notify=useMutationNotification();
  // Pause/Resume and Stop live only in the composer's Run Controls menu.
  if(standalone)return <><Stack direction="row" spacing={1} sx={{alignItems:'center',px:1,minWidth:0,flexWrap:'wrap',...(conversationChrome?.statusHost&&tab==='chat'?{height:0,minHeight:0,overflow:'hidden'}:{})}}>
    {!conversationChrome?.statusHost&&<Box sx={{flex:1,minWidth:0}}><AgentRunState assistantWorkerActive={assistantWorkerActive} contact={conversationChrome?.assistantAgentId===agent.id} status={status} paused={paused} accessRestricted={accessRestricted} health={health} statusLoading={statusLoading} connectionStatus={connectionStatus} phaseEvidenceFresh={phaseEvidenceFresh} startedAt={startedAt} agentNameForId={agentNameForId} visibleMobileLabel/></Box>}
    {tab!=='chat'&&<Button color="inherit" variant="text" onClick={()=>onTabChange('chat')}>Back To Chat</Button>}
  </Stack>{conversationChrome?.statusHost&&createPortal(<AgentRunState assistantWorkerActive={assistantWorkerActive} contact={conversationChrome?.assistantAgentId===agent.id} status={status} paused={paused} accessRestricted={accessRestricted} health={health} statusLoading={statusLoading} connectionStatus={connectionStatus} phaseEvidenceFresh={phaseEvidenceFresh} startedAt={startedAt} agentNameForId={agentNameForId} visibleMobileLabel/>,conversationChrome.statusHost)}</>;
  const renderMenu = (compact: boolean, openUsage?: (anchor: HTMLElement) => void) => <ChatOverflowMenu
    label="Agent Chat Actions"
    transcriptMarkdown={transcriptMarkdown}
    transcriptFileName={transcriptFileName(transcriptTitle)}
    showExports={false}
    actions={[
      ...(compact ? chats.map(chat => ({ label: `Open Chat ${chat.title}`, onSelect: () => onOpenChat(chat.id) })) : []),
      ...(compact && lineageAgent ? [{ label: `Open Agent ${lineageAgent.title}`, onSelect: () => onOpenAgent(lineageAgent.id) }] : []),
      ...(openUsage ? [{ label: "Provider Usage", onSelect: openUsage }] : []),
      {
        label: "Technical Details",
        icon: <DataObjectOutlinedIcon fontSize="small" />,
        onSelect: onOpenTechnical,
      },
      {
        label: "Rename",
        icon: <DriveFileRenameOutlineIcon fontSize="small" />,
        onSelect: onRename,
      },
      {
        label: "Create Agent",
        icon: <PersonAddAlt1Icon fontSize="small" />,
        onSelect: onCreateAgent,
      },
      ...(onDuplicate
        ? [
            {
              label: "Duplicate…",
              icon: <ContentCopyOutlinedIcon fontSize="small" />,
              onSelect: onDuplicate,
            },
          ]
        : []),
      {
        label: "Export Agent Package…",
        icon: <DownloadOutlinedIcon fontSize="small" />,
        onSelect: onExportPackage,
      },
      {
        label: "Copy Chat Transcript",
        icon: <ContentCopyOutlinedIcon fontSize="small" />,
        onSelect: () => void copyText(transcriptMarkdown)
          .then(() => notify({ key: "copy-transcript", message: "Copied" }))
          .catch(error => notify({ key: "copy-transcript", message: error instanceof Error ? error.message : "Chat transcript could not be copied.", severity: "error" })),
      },
      {
        label: "Download Chat Transcript",
        icon: <DownloadOutlinedIcon fontSize="small" />,
        onSelect: () => downloadMarkdownTranscript(transcriptMarkdown, transcriptFileName(transcriptTitle)),
      },
      {
        label: "Delegated Under",
        icon: <AccountTreeOutlinedIcon fontSize="small" />,
        onSelect: onChangeReportingLine,
      },
      {
        label: "Delete",
        icon: <DeleteOutlineIcon fontSize="small" />,
        destructive: true,
        onSelect: onDelete,
      },
    ].filter(action => !auditOnly || ["Technical Details", "Provider Usage"].includes(action.label) ||
      action.label.startsWith("Open Chat ") || action.label.startsWith("Open Agent "))}
  />;
  return (
    <TabbedWorkspaceFrame
      icon={<SmartToyOutlinedIcon />}
      title={agent.title}
      context={
        <Stack
          direction="row"
          spacing={0.5}
          useFlexGap
          sx={{ alignItems: "center", minWidth: 0 }}
        >
          <AgentHeaderRelationships
            projectLabel={projectLabel}
            chats={chats}
            onOpenProject={onOpenProject}
            onOpenChat={onOpenChat}
          />
          {lineageAgentId ? (
            <>
              <Typography
                variant="caption"
                color="text.secondary"
                aria-hidden="true"
              >
                ·
              </Typography>
              <Typography variant="caption" color="text.secondary" noWrap sx={{ minWidth: 0 }}>
                {lineageLabel}{" "}
                {lineageAgent ? (
                  <Link
                    component="button"
                    variant="caption"
                    onClick={() => onOpenAgent(lineageAgent.id)}
                  >
                    {lineageAgent.title}
                  </Link>
                ) : (
                  lineageAgentId
                )}
              </Typography>
            </>
          ) : null}
        </Stack>
      }
      status={<Stack direction="row" sx={{ alignItems: "center" }}>
        <AgentRunState
          status={status}
          paused={paused}
          accessRestricted={accessRestricted}
          health={health}
          statusLoading={statusLoading}
          connectionStatus={connectionStatus}
          phaseEvidenceFresh={phaseEvidenceFresh}
          startedAt={startedAt}
          agentNameForId={agentNameForId}
        />
      </Stack>}
      actions={renderMenu(false)}
      compactActions={<PrimaryHeaderActionsOutlet renderTrigger={openUsage => renderMenu(true, openUsage)} fallback={renderMenu(true)} />}
      tabs={{
        activeLabel: tab === "technical" ? "Technical Details" : undefined,
        label: "Agent Details",
        value: tab === "technical" ? false : tab,
        onChange: onTabChange,
        items: AGENT_DETAIL_TABS.filter(item =>
          (!auditOnly||!["subagents","settings"].includes(item.value)) && (item.value !== "subagents" || showSubagents)
        ),
      }}
    />
  );
}
