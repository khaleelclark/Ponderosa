import type {AssistantTaskListDto, AssistantTaskAction as TaskAction, AssistantTaskState as TaskState, AssistantTaskSummary as TaskSummary} from '@ponderosa/core';
import ChecklistIcon from '@mui/icons-material/Checklist';
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle,
  IconButton, Link, Paper, Stack, Tooltip, Typography,
} from '@mui/material';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {useId, useRef, useState} from 'react';
import {requestJson} from '../api/real';
import {availabilityFailure, errorDetail} from '../workspaceAvailability';
import {DestructiveConfirmDialog} from './ConfirmationDialogs';

const endpoint = '/api/branches/assistant/tasks';
const stateLabels: Record<TaskState, string> = {
  open: 'Open', waiting: 'Waiting', paused: 'Paused', cancelled: 'Cancelled', completed: 'Completed',
};
const actionLabels: Record<TaskAction, string> = {pause: 'Pause', resume: 'Resume', cancel: 'Cancel'};

function evidenceHref(href: string): string | undefined {
  try {
    const url = new URL(href, window.location.origin);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function TaskCard({task, disabled, onAction}: {
  task: TaskSummary;
  disabled: boolean;
  onAction(action: TaskAction): void;
}): JSX.Element {
  const outcomeId = useId();
  const fields = [
    ['Progress', task.progress],
    ['Waiting on', task.waitingOn],
    ['Next action', task.nextAction],
    ['Result', task.result],
  ] as const;
  const transition = task.state === 'paused' ? 'resume' : 'pause';
  const open = task.state === 'open' || task.state === 'waiting' || task.state === 'paused';
  const links = (task.evidenceLinks ?? []).flatMap(link => {
    const href = evidenceHref(link.href);
    return href ? [{...link, href}] : [];
  });
  return (
    <Paper component="article" aria-labelledby={outcomeId} variant="outlined" sx={{p: 2, overflowWrap: 'anywhere'}}>
      <Stack spacing={1.5}>
        <Stack direction="row" justifyContent="space-between" alignItems="flex-start" spacing={1}>
          <Typography id={outcomeId} component="h3" variant="subtitle1" sx={{minWidth: 0}}>{task.outcome}</Typography>
          <Chip size="small" label={stateLabels[task.state]} sx={{flexShrink: 0}}/>
        </Stack>
        {task.acceptanceCriteria.length > 0 && <Box>
          <Typography component="h4" variant="subtitle2">Acceptance criteria</Typography>
          <Box component="ul" sx={{my: 0, pl: 2.5}}>
            {task.acceptanceCriteria.map((criterion, index) => (
              <Typography component="li" variant="body2" key={index}>{criterion}</Typography>
            ))}
          </Box>
        </Box>}
        {fields.map(([label, value]) => value && <Box key={label}>
          <Typography component="h4" variant="subtitle2">{label}</Typography>
          <Typography variant="body2" sx={{whiteSpace: 'pre-wrap'}}>{value}</Typography>
        </Box>)}
        {links.length > 0 && <Box>
          <Typography component="h4" variant="subtitle2">Evidence</Typography>
          <Box component="ul" sx={{my: 0, pl: 2.5}}>
            {links.map(({label, href}, index) => (
              <Typography component="li" variant="body2" key={index}>
                <Link href={href} target="_blank" rel="noopener noreferrer">{label}</Link>
              </Typography>
            ))}
          </Box>
        </Box>}
        {open && <Stack direction="row" spacing={1}>
          <Button size="small" disabled={disabled} onClick={() => onAction(transition)} sx={{minHeight: 44}}>{actionLabels[transition]}</Button>
          <Button size="small" color="error" disabled={disabled} onClick={() => onAction('cancel')} sx={{minHeight: 44}}>Cancel task</Button>
        </Stack>}
      </Stack>
    </Paper>
  );
}

export function AssistantTasks({agentId}: {agentId: string}): JSX.Element {
  const titleId = useId();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [cancelId, setCancelId] = useState<string>();
  const inFlight = useRef(false);
  const tasks = useQuery({
    queryKey: ['assistant-tasks', agentId],
    enabled: open,
    staleTime: 0,
    retry: false,
    queryFn: ({signal}) => requestJson<AssistantTaskListDto>(endpoint, {signal, headers: {'x-ponderosa-assistant': agentId}}),
    refetchInterval: query => query.state.status === 'success' ? 15_000 : false,
  });
  const action = useMutation({
    retry: false,
    mutationFn: ({id, revision, action}: {id: string; revision: number; action: TaskAction}) =>
      requestJson(`${endpoint}/${encodeURIComponent(id)}`, {
        method: 'PATCH', headers: {'x-ponderosa-assistant': agentId}, body: JSON.stringify({action, revision}),
      }),
    onSettled: () => client.invalidateQueries({queryKey: ['assistant-tasks', agentId]}),
  });
  const apply = async (task: TaskSummary, operation: TaskAction) => {
    if (inFlight.current || tasks.isError) return;
    inFlight.current = true;
    setCancelId(undefined);
    try {
      await action.mutateAsync({id: task.id, revision: task.revision, action: operation});
    } catch {
      // Keep the mutation error visible inside the dialog after reconciliation.
    } finally {
      inFlight.current = false;
    }
  };
  const cancelTask = tasks.data?.tasks.find(task => task.id === cancelId);
  const close = () => {
    if (!inFlight.current) action.reset();
    setOpen(false);
  };
  return (
    <>
      <Tooltip title="Assistant tasks">
        <IconButton aria-label="Assistant tasks" aria-haspopup="dialog" onClick={() => setOpen(true)} sx={{width: 44, height: 44}}>
          <ChecklistIcon sx={{fontSize: 21}}/>
        </IconButton>
      </Tooltip>
      <Dialog open={open} onClose={close} aria-labelledby={titleId} fullWidth maxWidth="sm" scroll="paper"
        slotProps={{paper: {sx: {m: {xs: 1, sm: 4}, width: {xs: 'calc(100% - 16px)', sm: 'calc(100% - 64px)'}}}}}>
        <DialogTitle id={titleId}>Assistant tasks</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={1.5} sx={{overflowWrap: 'anywhere'}}>
            {tasks.data?.environment && <Typography variant="body2" color="text.secondary">
              {tasks.data.environment.host}
              {tasks.data.environment.workingDirectory && <> · {tasks.data.environment.workingDirectory}</>}
            </Typography>}
            {tasks.isPending && <Typography role="status" color="text.secondary">Loading tasks…</Typography>}
            {tasks.isError && (
              <Alert severity="error" action={<Button color="inherit" disabled={tasks.isFetching} onClick={() => void tasks.refetch()}>Retry</Button>}>
                Could not load current tasks. {errorDetail(tasks.error)}
              </Alert>
            )}
            {action.isPending && <Typography role="status">Updating task…</Typography>}
            {action.isError && <Alert severity="error">
              {availabilityFailure(action.error) ? 'The task update could not be confirmed.' : 'Could not update the task.'} {errorDetail(action.error)}
            </Alert>}
            {tasks.isSuccess && tasks.data.tasks.length === 0 && <Typography color="text.secondary">No Assistant tasks yet.</Typography>}
            {tasks.data?.tasks.map(task => (
              <TaskCard key={task.id} task={task} disabled={action.isPending || tasks.isError} onAction={operation => {
                if (operation === 'cancel') setCancelId(task.id);
                else void apply(task, operation);
              }}/>
            ))}
          </Stack>
        </DialogContent>
        <DialogActions><Button onClick={close}>Close</Button></DialogActions>
      </Dialog>
      {cancelTask && <DestructiveConfirmDialog open title="Cancel this task?"
        confirmLabel="Cancel task" cancelLabel="Keep task" focusCancel
        confirmDisabled={tasks.isError || cancelTask.state === 'completed' || cancelTask.state === 'cancelled'}
        onCancel={() => setCancelId(undefined)} onConfirm={() => apply(cancelTask, 'cancel')}>
        <Typography variant="body2" sx={{overflowWrap: 'anywhere'}}>The Assistant will stop following up on “{cancelTask.outcome}”.</Typography>
      </DestructiveConfirmDialog>}
    </>
  );
}
