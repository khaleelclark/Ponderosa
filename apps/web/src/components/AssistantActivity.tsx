import CloseIcon from "@mui/icons-material/Close";
import { Alert, Box, Dialog, DialogContent, DialogTitle, IconButton, Stack, Typography } from "@mui/material";
import { assistantTaskTitle, type AgentRunDto, type AssistantTaskSummary, type MessageDto, type ResponseFileActivityDto } from "@ponderosa/core";
import { useQuery } from "@tanstack/react-query";
import { useId, useMemo } from "react";
import { api } from "../api";
import { buildActivityStream, groupActivityByRun, type ActivityStreamEntry } from "./activity/activityStream";
import { assistantTaskStatus, useAssistantTasks } from "./AssistantTasks";
import { AgentWorkReceipt } from "./chat/AgentWorkReceipt";
import { LiveAgentProgress } from "./chat/LiveAgentProgress";

function runLabel(run: AgentRunDto): string {
  return `Run · ${new Date(run.startedAt).toLocaleString()}`;
}

function taskActivitySummary(task: AssistantTaskSummary): string | undefined {
  if ((task.publishedAt || task.state === "completed")) return task.result;
  return task.waitingOn ?? task.progress ?? task.result;
}

function AssignmentActivity({ task, agentId, projectId, conversationId }: {
  task: AssistantTaskSummary;
  agentId: string;
  projectId?: string;
  conversationId?: string;
}) {
  const query = useQuery({
    queryKey: ["assistant-assignment-activity", projectId, conversationId, agentId],
    queryFn: () => api.getAgent(agentId, 30),
    refetchInterval: task.dispatch === "working" ? 2500 : false,
  });
  const detail = query.data?.agent.id === agentId && query.data.agent.projectId === projectId &&
    query.data.agent.conversationId === conversationId ? query.data : undefined;
  const runs = detail?.runs.filter(run => task.workerRunIds?.includes(run.id));
  const entries = useMemo(() => detail ? groupActivityByRun(buildActivityStream({
    activity: detail.activity, runOutput: detail.runOutput, runs: detail.runs, messages: detail.messages,
  })) : undefined, [detail]);
  const summary = task.publishedAt || task.state === "completed" ? task.result : task.waitingOn;
  return <Stack spacing={.5} component="section">
    <Typography component="h3" variant="subtitle2" dir="auto" sx={{overflowWrap: "anywhere"}}>{assistantTaskTitle(task.outcome)}</Typography>
    <Typography variant="body2">{assistantTaskStatus(task)}</Typography>
    {summary && <Typography variant="body2">{summary}</Typography>}
    {query.isError && <Alert severity="warning">Assignment activity could not be refreshed.</Alert>}
    {query.isPending && <Typography variant="body2" role="status">Loading assignment activity…</Typography>}
    {runs?.slice().sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(run => <AgentWorkReceipt key={run.id} run={run} agentName="Assignment worker"
      active={run.status === "running" || run.status === "compacting"} entries={entries?.get(run.id) ?? []}
      projectId={projectId} activityLabel={runLabel(run)} assistantMessages inline />)}
  </Stack>;
}

export function AssistantActivity({ agentId, agentName, projectId, conversationId, runs, activityByRun, chatMessages,
  pendingDecisions, pausedRunId, focusRunId, projectRoot, onOpenFile, onOpenAgent, onClose }: {
  agentId: string;
  agentName: string;
  projectId?: string;
  conversationId?: string;
  runs: AgentRunDto[];
  activityByRun: ReadonlyMap<string, ActivityStreamEntry[]>;
  chatMessages: MessageDto[];
  pendingDecisions: number;
  pausedRunId?: string;
  focusRunId?: string;
  projectRoot?: string;
  onOpenFile?(file: ResponseFileActivityDto): void;
  onOpenAgent?(agentId: string): void;
  onClose(): void;
}) {
  const titleId = useId();
  const tasks = useAssistantTasks(agentId, true);
  const assignments = tasks.data?.tasks ?? [];
  const active = assignments.filter(task => task.state === "open" || task.state === "waiting");
  const recent = assignments.filter(task => !active.includes(task)).slice(0, 4);
  const orderedRuns = [...runs].sort((a, b) =>
    Number(b.id === focusRunId) - Number(a.id === focusRunId) || b.startedAt.localeCompare(a.startedAt));
  return <Dialog open onClose={onClose} aria-labelledby={titleId} fullWidth maxWidth="sm"
    slotProps={{paper:{sx:{m:{xs:1,sm:4},width:{xs:"calc(100% - 16px)",sm:undefined}}}}}>
    <DialogTitle id={titleId} sx={{display:"flex",justifyContent:"space-between",alignItems:"center",py:.5}}>
      Activity
      <IconButton aria-label="Close Activity" onClick={onClose} sx={{width:44,height:44}}><CloseIcon fontSize="small"/></IconButton>
    </DialogTitle>
    <DialogContent dividers>
      <Stack spacing={1.5}>
        {pausedRunId && <Alert severity="info">Assistant work is paused.</Alert>}
        {pendingDecisions > 0 && <Alert severity="warning">{pendingDecisions === 1 ? "A question needs your answer in chat." : `${pendingDecisions} questions need answers in chat.`}</Alert>}
        {tasks.isError && <Alert severity="warning">Assignment activity could not be loaded.</Alert>}
        {!orderedRuns.length && !assignments.length && !tasks.isPending && <Typography color="text.secondary">No recent activity.</Typography>}
        {orderedRuns.map(run => <Box key={run.id} data-assistant-activity-run={run.id}>
          <AgentWorkReceipt run={run} agentName={agentName} paused={run.id === pausedRunId}
            active={run.status === "running" || run.status === "compacting"} entries={activityByRun.get(run.id) ?? []}
            projectId={projectId} projectRoot={projectRoot} onOpenFile={onOpenFile} focusId={focusRunId} activityLabel={runLabel(run)} assistantMessages inline />
          {chatMessages.filter(message => message.role === "user" &&
            message.deliveryReceipts?.some(receipt => receipt.executionId === run.id && receipt.liveProgress)).map(message =>
              <LiveAgentProgress key={message.id} receipts={message.deliveryReceipts?.filter(receipt => receipt.executionId === run.id)}
                onOpenAgent={onOpenAgent} />)}
        </Box>)}
        {[...active, ...recent].map(task => task.workerAgentId
          ? <AssignmentActivity key={task.id} task={task} agentId={task.workerAgentId}
            projectId={projectId} conversationId={conversationId}/>
          : <Box component="section" key={task.id}>
            <Typography component="h3" variant="subtitle2" dir="auto" sx={{overflowWrap: "anywhere"}}>{assistantTaskTitle(task.outcome)}</Typography>
            <Typography variant="body2">{assistantTaskStatus(task)}</Typography>
            {taskActivitySummary(task) && <Typography variant="body2">{taskActivitySummary(task)}</Typography>}
          </Box>)}
      </Stack>
    </DialogContent>
  </Dialog>;
}
