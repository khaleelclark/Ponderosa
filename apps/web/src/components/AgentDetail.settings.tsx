import { useProjectBrowser } from "./ProjectBrowserContext";
import { AttachmentStorage } from "./AttachmentStorage";
import {createClientId} from "../clientId";
import {productApiPath} from "../api/productScope";
import {WorkspaceQueryError} from "./WorkspaceQueryError";
import {workspaceRead} from "../workspaceAvailability";
import { NativeRuntimeControls } from "./NativeRuntimeControls";
import { NativeTaskControls } from "./NativeTaskControls";
import { NativeHistoryControls } from "./NativeHistoryControls";
import { chatBrowserOwnerId, normalizeAgentRole } from "@ponderosa/core";
import AccountTreeOutlinedIcon from "@mui/icons-material/AccountTreeOutlined";
import RestartAltIcon from "@mui/icons-material/RestartAlt";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  FormControlLabel,
  FormControl,
  IconButton,
  InputLabel,
  Link,
  MenuItem,
  Paper,
  Stack,
  Switch,
  Select,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import type {
  AgentDto,
  AgentDetailDto,
  AgentWorkingCopyMode,
  AgentManagementPermissionsDto,
  BrowserProfileDto,
  ConversationDto,
  EngineDto,
} from "@ponderosa/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { ApiRequestError } from "../api/types";
import { publishUpdatedAgent } from "../conversationAgentCache";
import { queryKeys } from "../queryKeys";
import { AgentRoleField } from "./AgentRoleField";
import { HostPathPresentation } from "./HostPathPresentation";
import { ResourceNotificationSettings } from "./ResourceNotificationSettings";
import { useMutationNotification, MutationErrorDetails } from "./MutationNotifications";

// Explicit Agent-settings mutations share feedback, never their retry authority.
function useAgentSettingsFeedback(agentId:string){
  const notify=useMutationNotification();
  return async<T,>(operation:string,title:string,work:()=>Promise<T>,owner=agentId):Promise<T>=>{
    const key=JSON.stringify([productApiPath("/api/agents"),owner,operation]),incident=createClientId("agent-settings-feedback-");
    try{const result=await work();notify({key,message:"",dismiss:true});return result;}
    catch(error){notify({key,incident,severity:"error",message:title,description:"Review the original Agent settings and retained recovery controls before retrying.",details:error instanceof Error?error.message:String(error)});throw error;}
  };
}

/** Explicit standing-role editing, shared by Agent Settings and workflow setup. */
export function AgentRoleSettings({ agent, onSaved }: { agent: AgentDto; onSaved?(): void }): JSX.Element {
  const client = useQueryClient();
  const feedback = useAgentSettingsFeedback(agent.id);
  const notify = useMutationNotification();
  const [savedRole, setSavedRole] = useState(agent.role ?? null);
  const [draft, setDraft] = useState<{ value: string; baseline: string | null }>();
  const [conflict, setConflict] = useState(false);
  const pending = useRef(false), mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setSavedRole(agent.role ?? null); }, [agent.role]);
  let normalizedRole: string | undefined;
  let roleError: string | undefined;
  try { normalizedRole = normalizeAgentRole(draft?.value); }
  catch (error) { roleError = (error as Error).message; }

  const save = useMutation({
    mutationKey: ["agent-role", agent.id],
    mutationFn: ({ id, patch }: { id: string; patch?: { role: string | null; expectedRole: string | null } }) => patch
      ? feedback("role", "Agent Role Not Saved", () => api.updateAgent(id, patch), id)
      : feedback("role", "Saved Agent Role Not Loaded", async () => (await api.getAgent(id, 1)).agent, id),
    onSuccess: (updated, { patch }) => {
      publishUpdatedAgent(client, updated);
      if (patch) void client.invalidateQueries({ queryKey: ["branch-agents"] });
      if (mounted.current) {
        setSavedRole(updated.role ?? null);
        setDraft(undefined);
        setConflict(false);
        if (patch) {
          notify({key:JSON.stringify([productApiPath("/api/agents"),agent.id,"role"]),message:"Agent Role Saved"});
          onSaved?.();
        }
      }
    },
    onError: (error, { patch }) => {
      if (mounted.current && patch && error instanceof ApiRequestError && error.status === 409) setConflict(true);
    },
    onSettled: () => { pending.current = false; },
  });
  const needsReview = Boolean(draft && (conflict || draft.baseline !== savedRole));
  const submit = (patch?: { role: string | null; expectedRole: string | null }) => {
    if (pending.current) return;
    pending.current = true;
    save.mutate({ id: agent.id, patch });
  };
  return <Stack spacing={1.5}>
    <AgentRoleField label="Agent Role" value={draft?.value ?? savedRole ?? ""} disabled={save.isPending} error={roleError}
      onChange={value => {
        const baseline = draft ? draft.baseline : savedRole;
        setDraft(value === (baseline ?? "") && baseline === savedRole && !conflict ? undefined : { value, baseline });
      }} placeholder="Describe This Agent’s Standing Responsibilities" />
    <MutationErrorDetails title="Agent Role Needs Review" error={save.error}/>
    {needsReview && <Alert severity="warning">
      Review the current saved Role before saving again. Reloading replaces your draft in this editor.
      <Button color="inherit" disabled={save.isPending} onClick={() => submit()}>Reload Saved Role</Button>
    </Alert>}
    <Button variant="contained" disabled={save.isPending || conflict || !draft || Boolean(roleError)} onClick={() => {
      if (draft && !roleError) submit({ role: normalizedRole ?? null, expectedRole: draft.baseline });
    }}>{save.isPending ? (save.variables?.patch ? "Saving…" : "Reloading…") : "Save Agent Role"}</Button>
  </Stack>;
}

const workingCopyActionAlertSx={
  flexWrap:"wrap",
  "& .MuiAlert-message":{flex:"1 1 12rem",minWidth:0},
  "& .MuiAlert-action":{flex:"0 0 auto",m:0,p:0},
} as const;

export function AgentWorkingCopySettings({ agent }: { agent: AgentDto }): JSX.Element {
  const queryClient = useQueryClient();
  const notify = useMutationNotification();
  const feedback=useAgentSettingsFeedback(agent.id);
  const statusKey=["agent-working-folder-change",agent.id];
  const status=useQuery({queryKey:statusKey,queryFn:()=>api.agentWorkingCopyChange(agent.id),
    refetchInterval:query=>query.state.data?.workingCopyChange&&!["completed","held","kept_current"].includes(query.state.data.workingCopyChange.phase)?1000:false});
  const changeMode = useMutation({
    mutationFn: (workingCopyMode: AgentWorkingCopyMode) =>
      feedback("working-folder","Working Folder Change Needs Review",()=>api.updateAgent(agent.id, { workingCopyMode })),
    onSuccess: updated => {
      queryClient.setQueryData<AgentDto[]>(
        queryKeys.agents.project(agent.projectId),
        current => current?.map(candidate => candidate.id === updated.id ? updated : candidate),
      );
      queryClient.setQueriesData<AgentDetailDto>(
        { queryKey: queryKeys.agents.detailPrefix(agent.id) },
        current => current ? { ...current, agent: updated } : current,
      );
      queryClient.setQueryData(statusKey,updated);
      if(!updated.workingCopyChange||updated.workingCopyChange.phase==='completed')
        notify({ key: `agent-working-folder:${agent.id}`, message: "Agent working folder updated." });
    },
    onSettled:()=>{void queryClient.invalidateQueries({queryKey:statusKey});},
  });
  const keepFolder=useMutation({mutationFn:({id,freshContext}:{id:string;freshContext?:boolean})=>feedback(`keep-folder:${id}`,"Working Folder Recovery Needs Review",()=>api.keepCurrentWorkingCopy(agent.id,id,freshContext)),
    onSuccess:updated=>{queryClient.setQueryData(statusKey,updated);void queryClient.invalidateQueries({queryKey:queryKeys.agents.detailPrefix(agent.id)});},
    onSettled:()=>{void queryClient.invalidateQueries({queryKey:statusKey});}});
  const observed=status.data?.id===agent.id?status.data:changeMode.data?.id===agent.id?changeMode.data:agent;
  const workingCopy=observed.workingCopy,change=observed.workingCopyChange;
  const changing=Boolean(change&&!['completed','held','kept_current'].includes(change.phase));
  const label = workingCopy.mode === "separate_git" ? "Separate Git copy" : "Shared folder";
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" sx={{ alignItems: "center", mb: 0.75 }}>
        <Typography variant="subtitle1" fontWeight={650} sx={{ flex: 1 }}>Working Folder</Typography>
        <Chip
          size="small"
          color={change?.phase==='held'?'error':changing?'info':workingCopy.state === "ready" ? "success" : "error"}
          label={change?.phase==='held'?`${label} · Context Review`:changing?`${label} · Saving…`:workingCopy.state === "ready" ? `${label} · Ready` : `${label} · Needs Attention`}
        />
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        Shared folder or separate Git branch.
      </Typography>
      <Box sx={{ mb: 1.5 }}>
        <Typography variant="caption" color="text.secondary" display="block">
          {workingCopy.mode === "separate_git" ? "Agent working copy" : "Project Shared folder"}
        </Typography>
        <HostPathPresentation
          path={workingCopy.rootPath}
          label={workingCopy.mode === "separate_git" ? "Agent Working Copy" : "Project Shared Folder"}
        />
      </Box>
      <WorkspaceQueryError read={workspaceRead(`agent:${agent.id}`,"Working Folder Status",status)}/>
      <MutationErrorDetails title="Working Folder Recovery Needs Review" error={keepFolder.error}/>
      {change&&change.phase==='kept_current'?<Alert severity="success" sx={{mb:1.5}}>{change.freshContext?"The next Run starts a fresh session in the new working folder.":"Kept the current working folder and existing context."}</Alert>:null}
      {change&&!['completed','kept_current'].includes(change.phase)?<Alert severity={change.phase==='held'?'error':'info'} sx={{mb:1.5,...workingCopyActionAlertSx}}
        action={<Stack direction="row" spacing={0.5} useFlexGap flexWrap="wrap"><Button color="inherit" size="small" sx={{minHeight:44,whiteSpace:"nowrap"}} disabled={changeMode.isPending||keepFolder.isPending} onClick={()=>change.retryable?changeMode.mutate(change.mode):void status.refetch()}>{change.retryable?'Retry':'Check Status'}</Button>{change.canKeepCurrent?<Button color="inherit" size="small" sx={{minHeight:44,whiteSpace:"nowrap"}} disabled={keepFolder.isPending||changeMode.isPending} onClick={()=>keepFolder.mutate({id:change.rolloverId})}>Keep Current Folder</Button>:null}{change.canUseFreshContext?<Button color="inherit" size="small" disabled={keepFolder.isPending||changeMode.isPending}
          onClick={()=>{if(window.confirm("Start a fresh provider session in the new folder? Saved Chat history remains available."))keepFolder.mutate({id:change.rolloverId,freshContext:true});}}>Use New Folder With Fresh Context</Button>:null}</Stack>}>
        {change.phase==='held'?(change.message??'Inspect Activity before another change.'):change.phase==='handoff'?'Saving: preserving this Agent’s context before changing folders.':change.phase==='verifying'?'Folder changed; verifying preserved context before queued work.':'Saving: preparing the selected working folder.'}
      </Alert>:null}
      <FormControl fullWidth size="small" disabled={changeMode.isPending||changing||change?.phase==='held'}>
        <InputLabel id={`working-copy-${agent.id}`}>Working Folder</InputLabel>
        <Select
          labelId={`working-copy-${agent.id}`}
          label="Working Folder"
          value={changing&&change?change.mode:workingCopy.mode}
          onChange={event => {
            const nextMode = event.target.value as AgentWorkingCopyMode;
            if (workingCopy.mode === "separate_git" && nextMode === "shared" &&
                !window.confirm("Switch to the Shared folder? This removes the managed Git copy and starts a fresh provider session after preserving context.")) return;
            if (workingCopy.mode !== "separate_git" && nextMode === "separate_git" &&
                !window.confirm("Switch to a separate Git copy? This starts a fresh provider session after preserving context.")) return;
            changeMode.mutate(nextMode);
          }}
        >
          <MenuItem value="shared">Shared Folder</MenuItem>
          <MenuItem value="separate_git">Separate Git Copy</MenuItem>
        </Select>
      </FormControl>
      {workingCopy.mode === "separate_git" && workingCopy.state === "ready" ? (
        <Alert severity="info" sx={{ mt: 1.5 }}>
          Changes stay on this Agent's Git branch{workingCopy.branch ? ` (${workingCopy.branch})` : ""}. This separates work; it does not limit what the Agent can access on the host. Switching back to Shared permanently removes this managed copy and branch.
        </Alert>
      ) : null}
      {workingCopy.state === "unavailable" ? (
        <Alert
          severity="error"
          sx={{ mt: 1.5,...workingCopyActionAlertSx }}
          action={workingCopy.mode === "separate_git" ? (
            <Button
              color="inherit"
              size="small"
              sx={{minHeight:44,whiteSpace:"nowrap"}}
              disabled={changeMode.isPending}
              onClick={() => changeMode.mutate("separate_git")}
            >
              Retry
            </Button>
          ) : undefined}
        >
          {workingCopy.failure ?? "This working folder is unavailable."} Runs stay paused instead of using the Shared folder.
        </Alert>
      ) : null}
      <MutationErrorDetails title="Working Folder Change Needs Review" error={changeMode.error}/>
    </Paper>
  );
}

function AgentBrowserProfileSettings({ agent }: { agent: AgentDto }): JSX.Element {
  const { managedBrowserOff } = useProjectBrowser();
  const queryClient = useQueryClient();
  const feedback=useAgentSettingsFeedback(agent.id);
  const [newProfileName, setNewProfileName] = useState("");
  const [profileToDelete, setProfileToDelete] = useState<BrowserProfileDto>();
  const profiles = useQuery({
    queryKey: queryKeys.agentBrowsers.profiles(chatBrowserOwnerId(agent.conversationId)),
    queryFn: () => api.listBrowserProfiles(chatBrowserOwnerId(agent.conversationId)),
  });
  const preference = useQuery({
    queryKey: queryKeys.agentBrowsers.preference(chatBrowserOwnerId(agent.conversationId), agent.id),
    queryFn: () => api.getBrowserAgentPreference(chatBrowserOwnerId(agent.conversationId), agent.id),
  });
  const updatePreference = useMutation({
    mutationFn: (value: string) => feedback(`browser-preference:${value}`,"Browser Preference Not Saved",()=>api.updateBrowserAgentPreference(
      chatBrowserOwnerId(agent.conversationId),
      agent.id,
      value === "disposable" ? { mode: "disposable" } : { mode: "trusted", profileId: value },
    )),
    onSuccess: value => queryClient.setQueryData(
      queryKeys.agentBrowsers.preference(chatBrowserOwnerId(agent.conversationId), agent.id),
      value,
    ),
  });
  const createProfile = useMutation({
    mutationFn: (name: string) => feedback(`create-browser-profile:${name}`,"Browser Profile Not Created",()=>api.createBrowserProfile(chatBrowserOwnerId(agent.conversationId), { name })),
    onSuccess: created => {
      setNewProfileName("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBrowsers.profiles(chatBrowserOwnerId(agent.conversationId)) });
      updatePreference.mutate(created.id);
    },
  });
  const deleteProfile = useMutation({
    mutationFn: (profileId: string) => feedback(`delete-browser-profile:${profileId}`,"Browser Profile Deletion Needs Review",()=>api.deleteBrowserProfile(chatBrowserOwnerId(agent.conversationId), profileId)),
    onSuccess: () => {
      setProfileToDelete(undefined);
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBrowsers.profiles(chatBrowserOwnerId(agent.conversationId)) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBrowsers.preference(chatBrowserOwnerId(agent.conversationId), agent.id) });
    },
  });
  const selected = preference.data?.mode === "trusted" && preference.data.profileId
    ? preference.data.profileId
    : "disposable";
  const error = updatePreference.error ?? createProfile.error ?? (profileToDelete?undefined:deleteProfile.error);
  if (managedBrowserOff) return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="subtitle1" fontWeight={650}>Hosted Browser</Typography>
      <Typography variant="body2">Ponderosa Browser is disabled on this Engine.</Typography>
      {profiles.data?.map(profile => <Typography key={profile.id} variant="body2">
        {profile.name}{profile.id === selected ? " · Assigned profile" : ""}
      </Typography>)}
      <WorkspaceQueryError read={workspaceRead(`agent:${agent.id}`,"Browser Profiles",profiles)}/>
      <WorkspaceQueryError read={workspaceRead(`agent:${agent.id}`,"Browser Preference",preference)}/>
    </Paper>
  );
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="subtitle1" fontWeight={650}>Hosted Browser</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        Trusted profiles keep sign-ins on this host.
      </Typography>
      <FormControl fullWidth size="small" disabled={preference.isLoading || updatePreference.isPending}>
        <InputLabel id={`browser-profile-${agent.id}`}>Browser Profile</InputLabel>
        <Select
          labelId={`browser-profile-${agent.id}`}
          label="Browser Profile"
          value={selected}
          onChange={event => updatePreference.mutate(event.target.value)}
        >
          <MenuItem value="disposable">Disposable · Clean Each Run</MenuItem>
          {(profiles.data ?? []).map(profile => (
            <MenuItem key={profile.id} value={profile.id}>Trusted · {profile.name}</MenuItem>
          ))}
        </Select>
      </FormControl>
      <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ mt: 1.5 }}>
        <TextField
          size="small"
          fullWidth
          label="New Trusted Profile"
          value={newProfileName}
          onChange={event => setNewProfileName(event.target.value)}
          inputProps={{ maxLength: 80 }}
        />
        <Button
          disabled={!newProfileName.trim() || createProfile.isPending}
          onClick={() => createProfile.mutate(newProfileName)}
        >
          Create And Use
        </Button>
      </Stack>
      {(profiles.data ?? []).length ? (
        <Stack spacing={0.5} sx={{ mt: 1.5 }}>
          {(profiles.data ?? []).map(profile => (
            <Stack key={profile.id} direction="row" alignItems="center" spacing={1}>
              <Typography variant="body2" sx={{ flex: 1 }}>{profile.name}</Typography>
              <IconButton
                size="small"
                aria-label={`Delete ${profile.name}`}
                disabled={deleteProfile.isPending}
                onClick={() => {
                  deleteProfile.reset();
                  setProfileToDelete(profile);
                }}
              >
                <DeleteOutlineIcon fontSize="small" />
              </IconButton>
            </Stack>
          ))}
        </Stack>
      ) : null}
      <MutationErrorDetails title="Browser Settings Need Review" error={error}/>
      <WorkspaceQueryError read={workspaceRead(`agent:${agent.id}`,"Browser Profiles",profiles)}/>
      <WorkspaceQueryError read={workspaceRead(`agent:${agent.id}`,"Browser Preference",preference)}/>
      <Dialog
        open={Boolean(profileToDelete)}
        onClose={() => !deleteProfile.isPending && setProfileToDelete(undefined)}
        aria-labelledby="delete-browser-profile-title"
      >
        <DialogTitle id="delete-browser-profile-title">
          Delete Trusted Profile “{profileToDelete?.name}”?
        </DialogTitle>
        <DialogContent>
          <DialogContentText component="div"><Stack spacing={1}><Typography>Cookies, logins and site storage: permanently deleted</Typography><Typography>Assigned Agents: return to disposable browser profiles</Typography></Stack></DialogContentText>
          <MutationErrorDetails title="Browser Profile Deletion Needs Review" error={deleteProfile.error}/>
        </DialogContent>
        <DialogActions>
          <Button disabled={deleteProfile.isPending} onClick={() => setProfileToDelete(undefined)}>Cancel</Button>
          <Button
            color="error"
            variant="contained"
            disabled={!profileToDelete || deleteProfile.isPending}
            onClick={() => profileToDelete && deleteProfile.mutate(profileToDelete.id)}
          >
            Delete “{profileToDelete?.name}”
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}

interface RuntimeModelChoice {
  id: string;
  label: string;
  detail?: string;
  disabled?: boolean;
  group?: string;
}

interface RuntimeEffortChoice {
  id: string;
  label: string;
}

export function AgentSettingsPane({
  agent,
  master,
  organizationalParent,
  managementPermissionsPending,
  managementPermissionsError,
  mcpSummary,
  configuredMcpCount,
  usableMcpCount,
  mcpToolCountLabel,
  steering,
  onStartFreshSession,
  freshSessionPending,
  freshSessionNotice,
  freshSessionError,
  onOpenMaster,
  onOpenAgent,
  onUpdateManagementPermissions,
  onChangeReportingLine,
}: {
  agent: AgentDto;
  engines: EngineDto[];
  modelCatalogLoading?: boolean;
  settingsEngine: string;
  settingsModel: string;
  settingsEffort: string;
  settingsEngineRegistration?: EngineDto;
  settingsModels: RuntimeModelChoice[];
  settingsEfforts: RuntimeEffortChoice[];
  runtimeSettingsDirty: boolean;
  runtimeSettingsPending: boolean;
  runtimeSettingsError?: unknown;
  recheckPending: boolean;
  master?: ConversationDto;
  organizationalParent?: AgentDto;
  managementPermissionsPending: boolean;
  managementPermissionsError?: unknown;
  mcpSummary: string;
  configuredMcpCount: number;
  usableMcpCount: number;
  mcpToolCountLabel: string;
  steering?: boolean;
  onSettingsEngineChange(value: string): void;
  onSettingsModelChange(value: string): void;
  onSettingsEffortChange(value: string): void;
  onSaveRuntimeSettings(): void;
  onRecheckEngine(): void;
  onStartFreshSession(): void;
  freshSessionPending?: boolean;
  freshSessionNotice?: string;
  freshSessionError?: string;
  onOpenMaster(conversationId: string): void;
  onOpenAgent(agentId: string): void;
  onUpdateManagementPermissions(value: AgentManagementPermissionsDto): void;
  onChangeReportingLine(): void;
}): JSX.Element {
  return (
    <Stack
      spacing={2}
      aria-label="Agent Settings"
      className="ponderosa-scroll"
      sx={{ p: { xs: 1.5, sm: 2.5 }, pb: 4, overflowY: "auto", minHeight: 0 }}
    >
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1.5}
        sx={{ alignItems: { sm: "center" } }}
      >
        <Box sx={{ flex: 1 }}>
          <Typography variant="h6">Agent Settings</Typography>
          <Typography variant="body2" color="text.secondary">
            Agent assignments, organization, permissions, and runtime
            capabilities.
          </Typography>
        </Box>
        <Button
          startIcon={<RestartAltIcon />}
          onClick={onStartFreshSession}
          disabled={freshSessionPending}
          sx={{ alignSelf: { xs: "stretch", sm: "center" } }}
        >
          {freshSessionPending ? "Scheduling Fresh Session…" : "Start Fresh Provider Session For Next Run"}
        </Button>
      </Stack>
      {freshSessionError ? <MutationErrorDetails title="Provider Session Needs Review" error={freshSessionError}/> : freshSessionNotice ? <Alert severity={freshSessionPending ? "info" : "success"} role="status">{freshSessionNotice}</Alert> : null}
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="subtitle1" fontWeight={650}>
          Works In Chat
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          {master ? (
            <>
              This Agent&apos;s context comes from{" "}
              <Link component="button" onClick={() => onOpenMaster(master.id)}>
                {master.title}
              </Link>
            </>
          ) : (
            "This Agent's owner Chat is unavailable."
          )}
        </Typography>
      </Paper>
      <Alert severity="info">Changing the model starts a fresh provider session on the next Run. Changing standing instructions or the provider tool configuration can require a fresh provider session. Saved Chat history remains available.</Alert>
      <Paper variant="outlined" sx={{ p: 2 }}><AgentRoleSettings key={agent.id} agent={agent} /></Paper>
      <NativeRuntimeControls key={agent.id} agentId={agent.id} />
      <AgentWorkingCopySettings agent={agent} />
      <AttachmentStorage id={agent.id} owner="agents" />
      <NativeHistoryControls agent={agent} onOpenAgent={onOpenAgent} />
      <NativeTaskControls agent={agent} />
      <Paper variant="outlined" sx={{ p: 2 }}><ResourceNotificationSettings kind="agent" id={agent.id} /></Paper>
      <AgentBrowserProfileSettings agent={agent} />
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="subtitle1" fontWeight={650}>
          Organization And Automatic Child Management
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          {organizationalParent ? (
            <>
              Delegated Under{" "}
              <Link
                component="button"
                onClick={() => onOpenAgent(organizationalParent.id)}
              >
                {organizationalParent.title}
              </Link>
            </>
          ) : (
            "Top-Level Agent"
          )}
        </Typography>
        <Stack spacing={1}>
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={
                  agent.managementPermissions.allowAutomaticDescendantDeletion
                }
                disabled={managementPermissionsPending}
                onChange={(_event, checked) =>
                  onUpdateManagementPermissions({
                    ...agent.managementPermissions,
                    allowAutomaticDescendantDeletion: checked,
                  })
                }
              />
            }
            label="Allow Automatic Descendant Deletion"
          />
          <Typography variant="caption" color="text.secondary" sx={{ pl: 6 }}>
            May cancel active work and permanently delete descendant branches
            without another Decision.
          </Typography>
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={
                  agent.managementPermissions
                    .allowAutomaticDescendantReorganization
                }
                disabled={managementPermissionsPending}
                onChange={(_event, checked) =>
                  onUpdateManagementPermissions({
                    ...agent.managementPermissions,
                    allowAutomaticDescendantReorganization: checked,
                  })
                }
              />
            }
            label="Allow Automatic Descendant Reorganization"
          />
          <Typography variant="caption" color="text.secondary" sx={{ pl: 6 }}>
            May rearrange reporting lines inside its subtree, but cannot detach
            or promote descendants.
          </Typography>
          <Button
            startIcon={<AccountTreeOutlinedIcon />}
            onClick={onChangeReportingLine}
          >
            Change Reporting Line
          </Button>
          <MutationErrorDetails title="Management Permissions Need Review" error={managementPermissionsError}/>
        </Stack>
      </Paper>
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="subtitle1" fontWeight={650}>
          Runtime Capabilities
        </Typography>
        <Tooltip
          title={<span style={{ whiteSpace: "pre-line" }}>{mcpSummary}</span>}
        >
          <Chip
            size="small"
            variant="outlined"
            color={usableMcpCount > 0 ? "success" : "default"}
            label={`${usableMcpCount}/${configuredMcpCount} MCPs · ${mcpToolCountLabel}${steering ? " · Steerable" : ""}`}
            sx={{ mt: 1 }}
          />
        </Tooltip>
      </Paper>
    </Stack>
  );
}
