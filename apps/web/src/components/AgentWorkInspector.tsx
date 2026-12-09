import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import RefreshIcon from "@mui/icons-material/Refresh";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  Stack,
  Tooltip,
  Typography,
} from "@mui/material";
import type { AgentWorkInspectorDto, AgentWorkItemDto } from "@ponderosa/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { copyText } from "../clipboard";
import { queryKeys } from "../queryKeys";
import { isChatNearBottom, scrollChatToBottom, ScrollToLatestButton } from "./chat/scroll";
import { useMutationNotification } from "./MutationNotifications";
import { PrimaryHeaderActionsOutlet } from "./PrimaryHeaderActions";
import { RequestLifecycleCard } from "./RequestLifecycleCard";
import { useWorkspaceReadOnly } from "./WorkspaceReadOnlyContext";

export interface AgentWorkFocus {
  id: string;
}

function kindLabel(kind: AgentWorkItemDto["kind"]): string {
  if (kind === "activation") return "Work Input";
  if (kind === "join") return "Waiting";
  if (kind === "request") return "Assigned Work";
  if (kind === "run") return "Run";
  return "Decision";
}

function agentWorkStateLabel(state: string): string {
  if (state === "consumed") return "Assigned To A Run";
  if (state === "outcome_unknown") return "Result Unconfirmed";
  return state.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toLocaleUpperCase());
}

function agentWorkItemMatchesFocus(item: AgentWorkItemDto, focusId: string | undefined, exact = false): boolean {
  if (!focusId) return false;
  const bareId = focusId.includes(":") ? focusId.slice(focusId.indexOf(":") + 1) : focusId;
  const kind = focusId.includes(":") ? focusId.slice(0, focusId.indexOf(":")) : undefined;
  const matchesRecord = item.id === focusId || item.recordId === focusId ||
    ((!kind || kind === item.kind) && item.recordId === bareId);
  return matchesRecord || (!exact && (item.referenceIds.includes(focusId) || item.referenceIds.includes(bareId)));
}

function diagnosticLogBundle(data: AgentWorkInspectorDto): string {
  return [
    "Ponderosa Diagnostic Logs",
    `Project ID: ${data.projectId}`,
    data.conversationId ? `Chat ID: ${data.conversationId}` : undefined,
    data.agentId ? `Agent ID: ${data.agentId}` : undefined,
    `Generated: ${new Date(data.generatedAt).toLocaleString()}`,
    data.truncated ? "Window: bounded recent evidence (older records omitted)" : "Window: complete returned evidence",
    "",
    JSON.stringify({ traces: data.traces, records: data.items, chatChanges: data.chatChanges }, null, 2),
  ].filter((line): line is string => line !== undefined).join("\n");
}

export function AgentWorkTechnicalDetails({
  projectId,
  conversationId,
  item,
}: {
  projectId: string;
  conversationId?: string;
  item: AgentWorkItemDto;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const query = useQuery({
    queryKey: queryKeys.agentWork.detail(projectId, conversationId, item.id),
    queryFn: () => api.getAgentWorkItemDetails(projectId, item.kind, item.recordId, { conversationId }),
    enabled: expanded && (item.details === undefined || item.kind === "activation" || item.kind === "run"),
    staleTime: 15_000,
  });
  const details = item.details ?? query.data?.details;
  const messageTrace = query.data?.messageTrace;
  const messageRecord = item.kind === "activation" || item.kind === "run";
  return <Box
    component="details"
    onToggle={(event) => setExpanded(event.currentTarget.open)}
    sx={{ mt: 0.75, "& > summary": { cursor: "pointer" } }}
  >
    <Typography component="summary" variant="caption" color="text.secondary">{messageRecord ? "Cause and result" : "Technical details"}</Typography>
    {query.isLoading ? <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", mt: 0.75 }}>
      <CircularProgress size={14} /><Typography variant="caption">Loading technical details…</Typography>
    </Stack> : null}
    {query.isError ? <Alert severity="error" sx={{ mt: 0.75 }}>Technical details could not be loaded.</Alert> : null}
    {messageTrace ? <Stack spacing={1} component="section" aria-label="Message Cause And Result" sx={{mt: 1, overflowWrap: "anywhere"}}>
      {messageTrace.inputs.length === 0 ? <Typography variant="body2">Message cause: Not recorded in this evidence window.</Typography> : null}
      {messageTrace.inputs.map(input => <Stack key={input.activationId} spacing={0.5}>
        <Typography variant="body2">Cause: Message from {input.sender}</Typography>
        <Typography variant="body2">To: {input.recipient}</Typography>
        <Typography variant="caption">Received: {input.createdAt ? new Date(input.createdAt).toLocaleString() : "Not recorded"}</Typography>
        <Typography variant="body2" sx={{whiteSpace: "pre-wrap"}}>Requested work{input.textTruncated ? " (excerpt)" : ""}: {input.text}</Typography>
        <Box component="details"><Typography component="summary" variant="caption">Message identifiers</Typography>
          <Typography variant="caption" component="div">Communication: {input.communicationEventId}</Typography>
          <Typography variant="caption" component="div">Wake-up: {input.activationId}</Typography>
        </Box>
      </Stack>)}
      {messageTrace.runIds.length ? <Box component="details"><Typography component="summary" variant="caption">Connected Run identifiers</Typography>
        {messageTrace.runIds.map(id => <Typography key={id} variant="caption" component="div">Run: {id}</Typography>)}
      </Box> : <Typography variant="body2">Connected Run: Not recorded in this evidence window.</Typography>}
      <Typography variant="subtitle2">Messages From The Recorded Runs ({messageTrace.replies.length})</Typography>
      {messageTrace.inputs.length > 1 || messageTrace.replies.length > 1 ? <Typography variant="caption">Link: Run-level. Individual message pairing is not recorded.</Typography> : null}
      {messageTrace.replies.length === 0 ? <Typography variant="body2">No reply found in this evidence window.</Typography> : null}
      {messageTrace.replies.map(reply => <Stack key={`${reply.communicationEventId}:${reply.messageId}`} spacing={0.5}>
        <Typography variant="body2">From: {reply.sender} · {new Date(reply.createdAt).toLocaleString()}</Typography>
        <Typography variant="body2" sx={{whiteSpace: "pre-wrap"}}>{reply.textTruncated ? "Excerpt: " : ""}{reply.text}</Typography>
        <Box component="details"><Typography component="summary" variant="caption">Reply identifiers</Typography>
          <Typography variant="caption" component="div">Communication: {reply.communicationEventId}</Typography>
          <Typography variant="caption" component="div">Message: {reply.messageId}</Typography>
          <Typography variant="caption" component="div">Run: {reply.runId}</Typography>
        </Box>
      </Stack>)}
      {messageTrace.truncated ? <Typography variant="caption">Bounded evidence: more records may exist.</Typography> : null}
    </Stack> : null}
    {details ? <Box component={messageRecord ? "details" : "div"} sx={{mt: 0.75}}>
      {messageRecord ? <Typography component="summary" variant="caption">Technical fields</Typography> : null}
      <Stack spacing={0.5} sx={{ mt: 0.75 }}>
      {details.length === 0 ? <Typography variant="caption" color="text.secondary">No technical fields were recorded.</Typography> : null}
      {details.map((detail) => <Box key={`${detail.label}:${detail.value}`}>
        <Typography variant="caption" sx={{ fontWeight: 700 }}>{detail.label}</Typography>
        <Typography component="pre" variant="caption" sx={{ m: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "monospace" }}>{detail.value}</Typography>
      </Box>)}
    </Stack></Box> : null}
  </Box>;
}

function CopyRecordId({ id }: { id: string }): JSX.Element {
  const notify = useMutationNotification();
  return <Tooltip title={`Copy ID ${id}`}>
    <IconButton size="small" aria-label={`Copy ID ${id}`} onClick={() => {
      void copyText(id).then(() => notify({ key: "copy-record-id", message: "Copied" }), () => notify({ key: "copy-record-id", message: "ID could not be copied. Check your browser clipboard permissions and try again.", severity: "error" }));
    }}><ContentCopyIcon fontSize="inherit" /></IconButton>
  </Tooltip>;
}

function TechnicalRecord({ projectId, conversationId, item, elementId, focused = false, compact = false }: { projectId: string; conversationId?: string; item: AgentWorkItemDto; elementId?: string; focused?: boolean; compact?: boolean }): JSX.Element {
  return <Box
    id={elementId}
    tabIndex={focused ? -1 : undefined}
    sx={{ minWidth: 0, p: 1.25, borderRadius: 1.5, bgcolor: focused ? "action.selected" : "action.hover", outline: focused ? 2 : 0, outlineColor: "primary.main" }}
  >
    <Stack direction={{ xs: "column", sm: "row" }} spacing={0.75} sx={{ alignItems: { xs: "flex-start", sm: "center" }, minWidth: 0 }}>
      <Chip size="small" variant="outlined" label={kindLabel(item.kind)} />
      <Typography variant="subtitle2" sx={{ flex: 1, minWidth: 0, width: { xs: "100%", sm: "auto" }, overflowWrap: "anywhere" }}>{item.title}</Typography>
      <Chip size="small" label={agentWorkStateLabel(item.state)} />
    </Stack>
    <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75, overflowWrap: "anywhere" }}>{item.summary}</Typography>
    {item.providerRecovery ? <Typography variant="caption" color="warning.main" sx={{ display: "block", mt: 0.5 }}>
      Retry eligible · next retry {new Date(item.providerRecovery.nextRetryAt).toLocaleString()} · {item.providerRecovery.deliveryFailures} failed attempt{item.providerRecovery.deliveryFailures === 1 ? "" : "s"}
    </Typography> : null}
    {!compact&&<Stack direction="row" spacing={0.5} sx={{ mt: 0.5, alignItems: "center", minWidth: 0 }}>
      <Typography variant="caption" color="text.secondary" sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
        {new Date(item.createdAt).toLocaleString()} · ID {item.recordId}
      </Typography>
      <CopyRecordId id={item.recordId} />
    </Stack>}
    <AgentWorkTechnicalDetails projectId={projectId} conversationId={conversationId} item={item} />
  </Box>;
}

export function AgentWorkInspector({
  open,
  projectId,
  conversationId,
  agentId,
  focus,
  onClose,
  backLabel = "Back to Chat",
}: {
  open: boolean;
  projectId: string;
  conversationId?: string;
  agentId?: string;
  focus?: AgentWorkFocus;
  onClose(): void;
  backLabel?: string;
}): JSX.Element {
  const compactFocus = useWorkspaceReadOnly() && Boolean(focus?.id);
  const query = useQuery({
    queryKey: queryKeys.agentWork.list(
      projectId,
      conversationId,
      agentId,
      focus?.id,
    ),
    queryFn: () => api.getAgentWork(projectId, { conversationId, agentId, focusId: focus?.id, limit: 200 }),
    enabled: open,
  });
  const [expandedTraceId, setExpandedTraceId] = useState<string>();
  const notify = useMutationNotification();
  const [showScrollToLatest, setShowScrollToLatest] = useState(false);
  const scrollRegionRef = useRef<HTMLDivElement>(null);
  const positionedScopeRef = useRef<string>();
  const scopeKey = `${projectId}:${conversationId ?? ""}:${agentId ?? ""}:${focus?.id ?? ""}`;
  const items = useMemo(() => new Map((query.data?.items ?? []).map((item) => [item.id, item])), [query.data?.items]);
  const orderedTraces = useMemo(
    () => [...(query.data?.traces ?? [])].sort((a, b) =>
      a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id)),
    [query.data?.traces],
  );
  const focusedItemId = useMemo(() => (
    query.data?.items.find(item => agentWorkItemMatchesFocus(item, focus?.id, true)) ??
    query.data?.items.find(item => agentWorkItemMatchesFocus(item, focus?.id))
  )?.id, [focus?.id, query.data?.items]);
  const focusedTraceId = useMemo(() => query.data?.traces.find(trace =>
    focusedItemId && trace.itemIds.includes(focusedItemId))?.id, [focusedItemId, query.data?.traces]);
  const focusedItem = focusedItemId ? items.get(focusedItemId) : undefined;
  const agentTitles = useMemo(
    () => new Map((query.data?.agents ?? []).map((agent) => [agent.id, agent.title])),
    [query.data?.agents],
  );
  const agentTitle = (id: string | undefined): string =>
    id ? agentTitles.get(id) ?? "Deleted Agent" : "You";

  useEffect(() => {
    if (!open) return;
    if (focusedTraceId) setExpandedTraceId(focusedTraceId);
  }, [open, focusedTraceId]);

  useEffect(() => {
    if (!open || !query.data || focus?.id || positionedScopeRef.current === scopeKey) return;
    positionedScopeRef.current = scopeKey;
    const frame = window.requestAnimationFrame(() => {
      const region = scrollRegionRef.current;
      if (!region) return;
      scrollChatToBottom(region);
      setShowScrollToLatest(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focus?.id, open, query.data, scopeKey]);

  useEffect(() => {
    if (!open || !focusedItemId) return;
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(`agent-work-focus-${focusedItemId}`);
      target?.scrollIntoView({ block: "center" });
      target?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusedItemId, open]);

  const stateCounts = query.data?.traces.reduce((counts, trace) => {
    if (trace.state in counts) counts[trace.state] += 1;
    return counts;
  }, { active: 0, attention: 0, finished: 0 }) ?? { active: 0, attention: 0, finished: 0 };
  const synthesisPendingCount = query.data?.traces.filter((trace) =>
    trace.coordinationRecovery?.state === "synthesis_pending").length ?? 0;

  if (!open) return <></>;
  const orderedItems = [...(query.data?.items ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const executionItems = orderedItems.filter((item) => item.kind === "run" || item.kind === "activation");
  const technicalKinds = ["request", "join", "activation", "run", "decision"] as const;

  const focusRecord = focusedItem ? <Box component="section" aria-label="Selected record">
    {!compactFocus&&<Typography variant="overline" color="text.secondary">Why You’re Here</Typography>}
    <TechnicalRecord
      projectId={projectId}
      conversationId={conversationId}
      item={focusedItem}
      elementId={`agent-work-focus-${focusedItem.id}`}
      focused
      compact={compactFocus}
    />
  </Box> : focus?.id ? <Alert severity="warning">The focused technical record is not available in this bounded evidence window.</Alert> : null;

  return <Stack sx={{ position: "relative", height: "100%", minHeight: 0, minWidth: 0, overflow: "hidden" }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: { xs: "wrap", sm: "nowrap" }, flexShrink: 0, px: 2, py: 1.5, borderBottom: 1, borderColor: "divider" }}>
        <Tooltip title={backLabel}><IconButton aria-label={backLabel} onClick={onClose}><ArrowBackIcon /></IconButton></Tooltip>
        <Box sx={{ flex: 1, flexBasis: { xs: "calc(100% - 48px)", sm: "0%" }, minWidth: 0 }}>
          <Typography variant="h6">Diagnostics</Typography>
          <Typography variant="caption" color="text.secondary">Understand why work stopped or behaved unexpectedly.</Typography>
        </Box>
        <PrimaryHeaderActionsOutlet />
        <Button
          size="small"
          color="inherit"
          startIcon={<ContentCopyIcon />}
          disabled={!query.data}
          onClick={() => {
            if (!query.data) return;
            void copyText(diagnosticLogBundle(query.data)).then(() => notify({ key: "copy-diagnostic-logs", message: "Copied" }), () => notify({ key: "copy-diagnostic-logs", message: "Logs could not be copied. Check your browser clipboard permissions and try again.", severity: "error" }));
          }}
        >
          Copy Logs
        </Button>
        <Tooltip title="Refresh Diagnostics"><span><IconButton aria-label="Refresh Diagnostics" disabled={query.isFetching} onClick={() => void query.refetch()}><RefreshIcon /></IconButton></span></Tooltip>
      </Stack>
      <Box
        ref={scrollRegionRef}
        className="ponderosa-scroll"
        onScroll={(event) => setShowScrollToLatest(!isChatNearBottom(event.currentTarget, 64))}
        sx={{ flex: 1, minHeight: 0, minWidth: 0, overflowY: "auto", overflowX: "hidden", p: 1.5 }}
      >
        {query.isLoading ? <Stack direction="row" spacing={1} sx={{ alignItems: "center", p: 2 }}><CircularProgress size={20} /><Typography variant="body2">Loading diagnostics…</Typography></Stack> : null}
        {query.isError ? <Alert severity="error">{query.error instanceof Error ? query.error.message : "Diagnostics could not be loaded."}</Alert> : null}
        {query.data?.truncated ? <Alert severity="info" sx={{ mb: 1 }}>
          Showing recent diagnostic evidence. Older records remain preserved and are omitted from this view.
        </Alert> : null}
        {query.data ? <Stack spacing={1.5} sx={{ width: "100%", maxWidth: 1100, mx: "auto" }}>
          {compactFocus&&focusRecord}

          <Alert severity={stateCounts.attention ? "warning" : stateCounts.active ? "info" : "success"} icon={false} sx={{ py: 0.75 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography variant="body2" fontWeight={800}>
                  {stateCounts.attention
                    ? `${stateCounts.attention} workflow${stateCounts.attention === 1 ? " needs" : "s need"} attention`
                    : synthesisPendingCount
                      ? `${synthesisPendingCount} workflow${synthesisPendingCount === 1 ? " has" : "s have"} child results ready and synthesis pending`
                    : stateCounts.active
                      ? `${stateCounts.active} workflow${stateCounts.active === 1 ? " is" : "s are"} still active`
                      : "No unresolved workflow problems in this evidence window"}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  Expand a workflow to see what started it, what ran, and where it stopped.
                </Typography>
              </Box>
              {query.isFetching ? <CircularProgress size={18} aria-label="Refreshing Diagnostics" /> : null}
            </Stack>
          </Alert>



          {!compactFocus&&focusRecord}

          {query.data.chatChanges ? <Box component="section" aria-labelledby="chat-changes">
            <Typography id="chat-changes" variant="overline" color="text.secondary">Chat Changes</Typography>
            <Stack spacing={1}>
              {query.data.chatChanges.truncated ? <Typography variant="caption" color="text.secondary">Showing recent Chat changes. Older events remain preserved.</Typography> : null}
              {query.data.chatChanges.items.length === 0 ? <Typography variant="body2" color="text.secondary">No recorded Chat changes in this window.</Typography> : null}
              {query.data.chatChanges.items.map(change => <Box key={change.id} sx={{ border: 1, borderColor: "divider", borderRadius: 1, p: 1.25, overflowWrap: "anywhere" }}>
                <Typography variant="body2" fontWeight={700}>{change.titleChange ? "Chat renamed" : "Chat settings changed"}</Typography>
                <Typography variant="caption" color="text.secondary">{new Date(change.createdAt).toLocaleString()}</Typography>
                <Typography variant="body2">Previous title: {change.titleChange?.previousTitle ?? "Not recorded"}</Typography>
                <Typography variant="body2">New title: {change.titleChange?.title ?? "Not recorded"}</Typography>
                <Typography variant="body2">Changed by: {change.titleChange?.actor.kind === "operator_api" ? "Operator request" : change.titleChange?.actor.kind === "system" ? "System automatic title" : "Not recorded"}</Typography>
                <Box component="details" sx={{ mt: 0.5 }}><Box component="summary" sx={{ cursor: "pointer", typography: "caption" }}>Technical details</Box>
                  <Typography variant="caption" component="div">Workspace event: {change.id}</Typography>
                  <Typography variant="caption" component="div">Origin: {change.titleChange?.origin === "operator_request" ? "Operator API request" : change.titleChange?.origin === "automatic_title" ? "Automatic title generation" : "Not recorded"}</Typography>
                  <Typography variant="caption" component="div">Request ID: {change.titleChange?.requestId ?? "Not recorded"}</Typography>
                </Box>
              </Box>)}
            </Stack>
          </Box> : null}

          <Box component="section" aria-labelledby="diagnostic-workflows">
            <Typography id="diagnostic-workflows" variant="overline" color="text.secondary">Workflows</Typography>
            {orderedTraces.length === 0 ? <Alert severity="info">No diagnostic records are available for this scope.</Alert> : null}
          {orderedTraces.map((trace) => {
            const traceItems = trace.itemIds
              .map((id) => items.get(id))
              .filter((item): item is AgentWorkItemDto => Boolean(item))
              .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
            return <Accordion
              key={trace.id}
              expanded={expandedTraceId === trace.id}
              onChange={(_, expanded) => setExpandedTraceId(expanded ? trace.id : undefined)}
              disableGutters
              sx={{
                bgcolor: "transparent",
                borderTop: 1,
                borderColor: "divider",
                boxShadow: "none",
                "&:before": { display: "none" },
                "&:last-of-type": { borderBottom: 1, borderColor: "divider" },
              }}
            >
              <AccordionSummary
                expandIcon={<ExpandMoreIcon />}
                aria-label={`${expandedTraceId === trace.id ? "Collapse" : "Expand"} ${trace.title}`}
                sx={{ minWidth: 0, px: 1.5, minHeight: 64, "& .MuiAccordionSummary-content": { minWidth: 0, my: 1.25 } }}
              >
                <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ width: "100%", minWidth: 0, alignItems: { xs: "flex-start", sm: "center" } }}>
                  <Chip
                    size="small"
                    color={trace.coordinationRecovery ? "warning" : trace.state === "attention" ? "warning" : trace.state === "active" ? "info" : "default"}
                    label={trace.coordinationRecovery?.state === "synthesis_pending"
                      ? "Synthesis Pending"
                      : trace.coordinationRecovery ? "Provider Blocked"
                        : trace.state === "attention" ? "Needs Attention" : trace.state === "active" ? "Active" : "Finished"}
                  />
                  <Box sx={{ flex: 1, width: { xs: "100%", sm: "auto" }, minWidth: 0 }}>
                    <Typography variant="subtitle2" fontWeight={750} noWrap sx={{ whiteSpace: { xs: "normal", sm: "nowrap" }, overflowWrap: "anywhere" }}>{trace.title}</Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>{trace.summary}</Typography>
                    {trace.coordinationRecovery ? <Typography variant="caption" color="warning.main">
                      Retry eligible · next retry {new Date(trace.coordinationRecovery.nextRetryAt).toLocaleString()}. Changing this Agent’s engine or model resumes the retained wake-up immediately.
                    </Typography> : null}
                  </Box>
                  <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" sx={{ flexShrink: 0 }}>
                    <Typography variant="caption" color="text.secondary">{traceItems.length} records</Typography>
                    <Typography variant="caption" color="text.secondary">{new Date(trace.updatedAt).toLocaleString()}</Typography>
                  </Stack>
                </Stack>
              </AccordionSummary>
              <AccordionDetails sx={{ pt: 0, px: 1 }}>
                <Stack spacing={0} sx={{ borderLeft: 2, borderColor: "divider", ml: 1, mb: 1 }}>
                  {traceItems.map((item) => {
                    const focused = item.id === focusedItemId;
                    if (item.kind === "request" && item.recipientAgentId) {
                      return <Box
                        key={item.id}
                        id={`agent-work-${item.id}`}
                        tabIndex={focused ? -1 : undefined}
                        sx={{
                          position: "relative",
                          minWidth: 0,
                          ml: 1.5,
                          mb: 1.25,
                          outline: focused ? 2 : 0,
                          outlineColor: "primary.main",
                          borderRadius: 1.5,
                        }}
                      >
                        <Box sx={{ position: "absolute", width: 10, height: 10, borderRadius: "50%", bgcolor: "text.secondary", left: -21, top: 18 }} />
                        <RequestLifecycleCard
                          projectId={projectId}
                          conversationId={conversationId}
                          requestId={item.recordId}
                          state={item.state}
                          requesterAgentId={item.requesterAgentId}
                          recipientAgentId={item.recipientAgentId}
                          requestText={item.summary}
                          hasUpdates={item.state !== "open"}
                          hasResult={["completed", "blocked", "failed", "outcome_unknown"].includes(item.state)}
                          updatedAt={item.updatedAt}
                          agentTitle={agentTitle}
                          defaultExpanded={focused}
                        />
                      </Box>;
                    }
                    return <Box key={item.id} id={`agent-work-${item.id}`} tabIndex={focused ? -1 : undefined} sx={{ position: "relative", minWidth: 0, ml: 1.5, mb: 1.25, p: 1.25, borderRadius: 1.5, bgcolor: focused ? "action.selected" : "action.hover", outline: focused ? 2 : 0, outlineColor: "primary.main" }}>
                      <Box sx={{ position: "absolute", width: 10, height: 10, borderRadius: "50%", bgcolor: "text.secondary", left: -21, top: 18 }} />
                      <Box sx={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) auto", gap: 0.75, alignItems: "start" }}>
                        <Chip size="small" variant="outlined" label={kindLabel(item.kind)} />
                        <Typography variant="subtitle2" sx={{ minWidth: 0, overflowWrap: "anywhere" }}>{item.title}</Typography>
                        <Chip size="small" label={agentWorkStateLabel(item.state)} />
                      </Box>
                      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75, overflowWrap: "anywhere" }}>{item.summary}</Typography>
                      <Typography variant="caption" color="text.secondary">{new Date(item.createdAt).toLocaleString()}</Typography>
                      <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                        <Typography variant="caption" color="text.secondary" sx={{ flex: 1 }}>ID {item.recordId}</Typography>
                        <CopyRecordId id={item.recordId} />
                      </Stack>
                      <AgentWorkTechnicalDetails projectId={projectId} conversationId={conversationId} item={item} />
                    </Box>;
                  })}
                </Stack>
              </AccordionDetails>
            </Accordion>;
          })}
          </Box>

          <Box component="section" aria-labelledby="execution-history">
            <Typography id="execution-history" variant="overline" color="text.secondary">Execution History</Typography>
            <Stack spacing={0.75}>
              {executionItems.map((item) => <Accordion key={item.id} disableGutters variant="outlined" sx={{ "&:before": { display: "none" } }}>
                <AccordionSummary expandIcon={<ExpandMoreIcon />}><Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ alignItems: { xs: "stretch", sm: "center" }, width: "100%", minWidth: 0 }}>
                  <Typography variant="subtitle2" sx={{ flex: 1, minWidth: 0, whiteSpace: "normal", overflowWrap: "anywhere" }}>{item.title}</Typography>
                  <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: { xs: "wrap", sm: "nowrap" }, flexShrink: { sm: 0 }, minWidth: 0 }}>
                    <Chip size="small" label={agentWorkStateLabel(item.state)} />
                    <Typography variant="caption" color="text.secondary" sx={{ minWidth: 0, overflowWrap: "anywhere" }}>{new Date(item.createdAt).toLocaleString()}</Typography>
                  </Stack>
                </Stack></AccordionSummary>
                <AccordionDetails><TechnicalRecord projectId={projectId} conversationId={conversationId} item={item} /></AccordionDetails>
              </Accordion>)}
              {executionItems.length === 0 ? <Typography variant="body2" color="text.secondary">No execution records in this window.</Typography> : null}
            </Stack>
          </Box>

          <Accordion
            component="section"
            disableGutters
            variant="outlined"
            sx={{ "&:before": { display: "none" } }}
          >
            <AccordionSummary expandIcon={<ExpandMoreIcon />} aria-controls="advanced-technical-model-content" id="advanced-technical-model-header">
              <Box>
                <Typography variant="subtitle2">Advanced Technical Model</Typography>
                <Typography variant="caption" color="text.secondary">
                  Inspect Requests, Joins, Activations, Runs, and Decisions.
                </Typography>
              </Box>
            </AccordionSummary>
            <AccordionDetails id="advanced-technical-model-content">
              <Stack spacing={0.75}>
                {technicalKinds.map((kind) => {
                  const records = orderedItems.filter((item) => item.kind === kind);
                  return <Accordion key={kind} disableGutters variant="outlined" sx={{ "&:before": { display: "none" } }}>
                    <AccordionSummary expandIcon={<ExpandMoreIcon />}><Typography variant="subtitle2">{kindLabel(kind)} records · {records.length}</Typography></AccordionSummary>
                    <AccordionDetails><Stack spacing={1}>{records.length ? records.map((item) => <TechnicalRecord key={item.id} projectId={projectId} conversationId={conversationId} item={item} />) : <Typography variant="body2" color="text.secondary">No records in this window.</Typography>}</Stack></AccordionDetails>
                  </Accordion>;
                })}
              </Stack>
            </AccordionDetails>
          </Accordion>
        </Stack> : null}
      </Box>
      <ScrollToLatestButton
        visible={showScrollToLatest}
        label="Jump To Latest Workflow"
        onClick={() => {
          const region = scrollRegionRef.current;
          if (!region) return;
          scrollChatToBottom(region);
          setShowScrollToLatest(false);
        }}
      />
  </Stack>;
}
