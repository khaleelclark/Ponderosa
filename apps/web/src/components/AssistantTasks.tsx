import { assistantTaskTitle } from '@ponderosa/core';
import type {AssistantTaskListDto, AssistantTaskAction as TaskAction, AssistantTaskState as TaskState, AssistantTaskSummary as TaskSummary} from '@ponderosa/core';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ChecklistIcon from '@mui/icons-material/Checklist';
import {
  Alert, Box, Button, ButtonBase, Chip, Dialog, DialogActions, DialogContent, DialogTitle,
  IconButton, Link, Paper, Stack, TextField, Tooltip, Typography,
} from '@mui/material';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {requestJson} from '../api/real';
import {createClientId} from '../clientId';
import {availabilityFailure, errorDetail} from '../workspaceAvailability';
import {ChatMessageBody} from './chat/ChatMessages';
import {DestructiveConfirmDialog} from './ConfirmationDialogs';

const endpoint = '/api/branches/assistant/tasks';
const stateLabels: Record<TaskState, string> = {
  open: 'Saved', waiting: 'Waiting', paused: 'Paused', cancelled: 'Cancelled', completed: 'Complete',
};

const phaseLabels: Record<NonNullable<TaskSummary['phase']>, string> = {
  saved: 'Saved', capacity: 'Waiting for capacity', waiting: 'Waiting', running: 'In progress',
  review: 'In independent review', decision: 'Needs your decision', result_ready: 'Result ready for follow-up', delivered: 'Complete',
};

export function assistantTaskStatus(task: TaskSummary): string {
  if (task.phase === 'delivered' && task.publishedAt && task.state !== 'completed') return 'Result published';
  if (task.phase) return phaseLabels[task.phase];
  if (task.dispatch === 'working') return phaseLabels.running;
  if (task.dispatch === 'queued') return phaseLabels.saved;
  return stateLabels[task.state];
}

function evidenceHref(href: string): string | undefined {
  try {
    const url = new URL(href, window.location.origin);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function TaskCard({task, expanded, environment, disabled, onToggle, onAction, onCorrect}: {
  task: TaskSummary;
  expanded: boolean;
  environment?: AssistantTaskListDto['environment'];
  disabled: boolean;
  onToggle(button: HTMLElement): void;
  onAction(action: TaskAction): void;
  onCorrect(): void;
}): JSX.Element {
  const outcomeId = useId();
  const historical = task.state === 'completed' || Boolean(task.publishedAt);
  const fields = [
    [historical ? 'Earlier progress' : 'Progress', task.progress],
    [historical ? 'Earlier blocker' : 'Waiting on', task.waitingOn],
    [historical ? 'Earlier next action' : 'Next action', task.nextAction],
    [task.resultRevision === undefined ? 'Result' : `Result · Revision ${task.resultRevision}`, task.result],
  ] as const;
  const correction = task.corrections?.at(-1);
  const correctionStatuses = {
    queued_for_handoff: 'Queued for next handoff',
    delivered_to_worker: 'Delivered to worker',
    worker_acknowledged: 'Worker acknowledged',
    not_applied: 'Not applied',
  };
  const transition = task.state === 'paused' ? 'resume' : 'pause';
  const transitionLabel = task.watchDetails?.length
    ? transition === 'pause' ? 'Pause watch' : 'Resume watch'
    : transition === 'pause' ? 'Pause task' : 'Resume task';
  const open = task.state === 'open' || task.state === 'waiting' || task.state === 'paused';
  const links = expanded ? (task.evidenceLinks ?? []).flatMap(link => {
    const href = evidenceHref(link.href);
    return href ? [{...link, href}] : [];
  }) : [];
  const title = assistantTaskTitle(task.outcome);
  const description = task.outcome.trim().split(/\r?\n/).slice(1).find(line => line.trim());
  return (
    <Paper component="article" aria-labelledby={outcomeId} variant="outlined" sx={{overflowWrap: 'anywhere'}}>
      <ButtonBase id={outcomeId} data-task-disclosure={task.id} aria-expanded={expanded} aria-controls={`${outcomeId}-details`}
        onClick={event => onToggle(event.currentTarget)}
        sx={{width: '100%', minHeight: 48, display: 'flex', px: 1.25, py: .5, gap: 1, textAlign: 'left', borderRadius: 1,
          '&.Mui-focusVisible': {outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2}}}>
        <Box component="span" sx={{minWidth: 0, flex: 1}}>
          <Typography component="span" variant="body2" fontWeight={650} dir="auto" sx={{display: 'block'}}>{title}</Typography>
          {(task.projectStatus || description) && <Typography component="span" variant="caption" color="text.secondary" noWrap sx={{display: 'block'}}>{task.projectStatus || description?.trim()}</Typography>}
        </Box>
        <Chip size="small" component="span" label={assistantTaskStatus(task)} sx={{maxWidth: '46%', height:'auto', minHeight:24, '& .MuiChip-label':{whiteSpace:'normal', textAlign:'center', py:.25}}} />
        <ExpandMoreIcon fontSize="small" sx={{flexShrink: 0, transform: expanded ? 'rotate(180deg)' : undefined}} />
      </ButtonBase>
      <Box id={`${outcomeId}-details`} hidden={!expanded}>
      {expanded && <Stack spacing={1.5} sx={{p: 1.5, borderTop: 1, borderColor: 'divider'}}>
        <Stack direction="row" alignItems="baseline" justifyContent="space-between">
          <Typography variant="caption" color="text.secondary">Revision {task.revision}</Typography>
          <Link href={`#assistant-task=${encodeURIComponent(task.id)}`} variant="caption">Link to task</Link>
        </Stack>
        {task.ownerLabel && <Box>
          <Typography component="h4" variant="subtitle2">Owner</Typography>
          <Typography variant="body2">{task.ownerLabel}</Typography>
        </Box>}
        <Box>
          <Typography component="h4" variant="subtitle2">Outcome</Typography>
          <Typography variant="body2" sx={{whiteSpace: 'pre-wrap'}}>{task.outcome}</Typography>
        </Box>
        {Boolean(task.watchDetails?.length) && <Box>
          <Typography component="h4" variant="subtitle2">What wakes this task</Typography>
          {task.watchDetails?.map(watch => <Box key={watch.id}>
            <Typography variant="body2">{watch.label}</Typography>
            {watch.lastCheckedAt && <Typography variant="caption" display="block">
              Last successful check {new Date(watch.lastCheckedAt).toLocaleString()}
            </Typography>}
            {watch.lastNotificationAt && <Typography variant="caption" display="block">
              Last update {new Date(watch.lastNotificationAt).toLocaleString()}
            </Typography>}
          </Box>)}
        </Box>}
        {task.scheduledWatches?.map(watch => <Box key={watch.id}>
          <Typography component="h4" variant="subtitle2">Scheduled watch</Typography>
          <Typography variant="body2">Next check {new Intl.DateTimeFormat(undefined,{
            dateStyle:'medium',timeStyle:'short',timeZone:watch.timezone,
          }).format(new Date(watch.nextCheckAt))}{watch.timezone ? ` · ${watch.timezone}` : ''}</Typography>
        </Box>)}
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
          <ChatMessageBody text={value} compactMarkdown collapseLongMessage={false}/>
        </Box>)}
        {correction && <Box>
          <Typography component="h4" variant="subtitle2">Correction · Revision {correction.revision}</Typography>
          <Typography variant="body2">{correctionStatuses[correction.status]}</Typography>
          {correction.reason && <Typography variant="body2">{correction.reason}</Typography>}
        </Box>}
        {links.length > 0 && <Box>
          <Typography component="h4" variant="subtitle2">Work trace</Typography>
          <Box component="ul" sx={{my: 0, pl: 2.5}}>
            {links.map(({label, href}, index) => (
              <Typography component="li" variant="body2" key={index}>
                <Link href={href} target="_blank" rel="noopener noreferrer">{label}</Link>
              </Typography>
            ))}
          </Box>
        </Box>}
        {environment && <Box>
          <Typography component="h4" variant="subtitle2">Environment</Typography>
          <Typography variant="body2">{environment.host}</Typography>
          {environment.workingDirectory && <Typography component="div" variant="body2"><code>{environment.workingDirectory}</code></Typography>}
        </Box>}
        {(open || task.state === 'completed') && <Stack direction="row" spacing={1} flexWrap="wrap">
          {task.state !== 'paused' && <Button size="small" disabled={disabled} onClick={onCorrect} sx={{minHeight:44}}>Add correction</Button>}
          {open && <>
          <Button size="small" disabled={disabled} onClick={() => onAction(transition)} sx={{minHeight: 44}}>{transitionLabel}</Button>
          <Button size="small" color="error" disabled={disabled} onClick={() => onAction('cancel')} sx={{minHeight: 44}}>Cancel task</Button>
          </>}
        </Stack>}
      </Stack>}
      </Box>
    </Paper>
  );
}

export function useAssistantTasks(agentId: string, enabled: boolean, taskId?: string) {
  return useQuery({
    queryKey: ['assistant-tasks', agentId, taskId],
    enabled,
    staleTime: 0,
    retry: false,
    queryFn: ({signal}) => requestJson<AssistantTaskListDto>(taskId ? `${endpoint}?taskId=${encodeURIComponent(taskId)}` : endpoint, {signal, headers: {'x-ponderosa-assistant': agentId}}),
    refetchInterval: query => {
      if (query.state.status !== 'success') return false;
      return query.state.data?.tasks.some(task => task.dispatch) ? 1_500 : 15_000;
    },
  });
}
function linkedTaskId(): string | undefined {
  const taskId = new URLSearchParams(window.location.hash.slice(1)).get('assistant-task');
  return taskId && /^[A-Za-z0-9_.:/-]{1,255}$/u.test(taskId) ? taskId : undefined;
}

export function AssistantTasks({agentId}: {agentId: string}): JSX.Element {
  const titleId = useId();
  const client = useQueryClient();
  const [open, setOpen] = useState(() => Boolean(linkedTaskId()));
  const [taskLinkId, setTaskLinkId] = useState(linkedTaskId);
  const [expandedId, setExpandedId] = useState(linkedTaskId);
  useEffect(() => {
    const followTaskLink = () => {
      const id = linkedTaskId();
      setTaskLinkId(id);
      if (id) {
        setExpandedId(id);
        setOpen(true);
      }
    };
    window.addEventListener('hashchange',followTaskLink);
    return () => window.removeEventListener('hashchange',followTaskLink);
  }, []);
  const contentRef = useRef<HTMLDivElement>(null);
  const correctionRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{id: string; offset: number}>();
  const rememberRow = (button?: HTMLElement) => {
    const content = contentRef.current;
    if (!content) return;
    const top = content.getBoundingClientRect().top;
    const row = button ?? [...content.querySelectorAll<HTMLElement>('[data-task-disclosure]')]
      .find(element => element.getBoundingClientRect().bottom > top || element.parentElement!.getBoundingClientRect().bottom > top);
    anchor.current = row ? {id: row.dataset.taskDisclosure!, offset: row.getBoundingClientRect().top - top} : undefined;
  };
  const [cancelId, setCancelId] = useState<string>();
  const [correctionDraft, setCorrectionDraft] = useState('');
  const [correctionTarget, setCorrectionTarget] = useState<{id:string; revision:number}>();
  const correctionId = correctionTarget?.id;
  const [acknowledgement, setAcknowledgement] = useState('');
  const correctionAttempt = useRef<{text: string; idempotencyKey: string; taskId: string; revision: number} | null>(null);
  const savingCorrection = useRef(false);
  const inFlight = useRef(false);
  const tasks = useAssistantTasks(agentId, open, taskLinkId);
  useLayoutEffect(() => {
    const content = contentRef.current, saved = anchor.current;
    if (!open || !content || !saved) return;
    const row = [...content.querySelectorAll<HTMLElement>('[data-task-disclosure]')]
      .find(element => element.dataset.taskDisclosure === saved.id);
    if (row) content.scrollTop += row.getBoundingClientRect().top - content.getBoundingClientRect().top - saved.offset;
  }, [open, tasks.data, expandedId]);
  useLayoutEffect(() => {
    if (correctionId) correctionRef.current?.querySelector('textarea')?.focus();
  }, [correctionId]);
  const submitCorrection = useMutation({
    retry: false,
    mutationFn: ({taskId, ...draft}: {text: string; idempotencyKey: string; taskId: string; revision: number}) =>
      requestJson<{task: TaskSummary}>(endpoint + '/' + encodeURIComponent(taskId) + '/feedback', {
        method: 'POST', headers: {'x-ponderosa-assistant': agentId}, body: JSON.stringify(draft),
      }),
    onSuccess: () => {
      setCorrectionDraft('');
      correctionAttempt.current = null;
      setAcknowledgement('Correction saved to this task.');
      setCorrectionTarget(undefined);
      void client.invalidateQueries({queryKey: ['assistant-tasks', agentId]});
    },
  });
  const saveCorrection = () => {
    const text = correctionDraft.trim();
    if (!correctionTarget || savingCorrection.current || !text || new TextEncoder().encode(text).length > 4096) return;
    const attempt = correctionAttempt.current?.text === text && correctionAttempt.current.taskId === correctionId &&
      correctionAttempt.current.revision === correctionTarget.revision
      ? correctionAttempt.current : {text, taskId:correctionTarget.id, revision:correctionTarget.revision, idempotencyKey:createClientId('assistant-assignment-')};
    correctionAttempt.current = attempt;
    setAcknowledgement('');
    savingCorrection.current = true;
    submitCorrection.mutate(attempt, {onSettled: () => { savingCorrection.current = false; }});
  };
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
  const correcting = tasks.data?.tasks.find(task => task.id === correctionId);
  const list = tasks.data?.tasks ?? [];
  const linked = list.find(task => task.id === taskLinkId);
  const recent = linked ? list.filter(task => task.id !== linked.id) : list;
  const completed = recent.filter(task => task.state === 'completed');
  const active = recent.filter(task => task.state === 'waiting' || task.state === 'open' && task.dispatch !== 'queued');
  const queued = recent.filter(task => task.state === 'open' && task.dispatch === 'queued');
  const other = recent.filter(task => task.state === 'paused' || task.state === 'cancelled');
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
        <DialogContent ref={contentRef} dividers onScroll={() => rememberRow()} sx={{overflowAnchor: 'none'}}>
          <Stack spacing={.75} sx={{overflowWrap: 'anywhere'}}>
            {correcting && <Box component="form" ref={correctionRef} onSubmit={event => {event.preventDefault(); saveCorrection();}}>
              <Stack spacing={1}>
                <Typography variant="body2">Correction for {assistantTaskTitle(correcting.outcome)} · Revision {correctionTarget?.revision}</Typography>
                <TextField label="Task correction" value={correctionDraft} onChange={event => setCorrectionDraft(event.target.value)}
                  fullWidth multiline minRows={2} disabled={submitCorrection.isPending}/>
                <Button type="submit" disabled={submitCorrection.isPending || !correctionDraft.trim() ||
                  new TextEncoder().encode(correctionDraft.trim()).length > 4096}>Save correction</Button>
                <Button disabled={submitCorrection.isPending} onClick={() => {setCorrectionTarget(undefined); setCorrectionDraft('');}}>Cancel correction</Button>
                {submitCorrection.isError && <Alert severity="error">{errorDetail(submitCorrection.error)}</Alert>}
              </Stack>
            </Box>}
            {acknowledgement && <Typography role="status">{acknowledgement}</Typography>}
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
            {tasks.isSuccess && taskLinkId && !linked && <Alert severity="warning">Assistant task unavailable.</Alert>}
            {[...(linked ? [linked] : []), ...active, ...queued, ...other, ...completed].flatMap(task => [
              ...(task === completed[0] ? [<Typography key="completed-heading" component="h3" variant="subtitle2">Completed</Typography>] : []),
              <TaskCard key={task.id} task={task} expanded={expandedId === task.id} environment={tasks.data?.environment}
                disabled={action.isPending || submitCorrection.isPending || tasks.isError}
                onToggle={button => {rememberRow(button); setExpandedId(current => current === task.id ? undefined : task.id);}}
                onCorrect={() => {setCorrectionTarget({id:task.id,revision:task.revision}); setCorrectionDraft(''); setAcknowledgement(''); submitCorrection.reset();}}
                onAction={operation => {
                  if (operation === 'cancel') setCancelId(task.id);
                  else void apply(task, operation);
                }}/>,
            ])}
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
