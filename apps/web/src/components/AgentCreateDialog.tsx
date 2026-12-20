import { effortLabel } from "./ComposerRuntimeSelector";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import { publishCreatedAgent } from "../conversationAgentCache";
import UploadFileOutlinedIcon from "@mui/icons-material/UploadFileOutlined";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Button,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import type { SelectChangeEvent } from "@mui/material/Select";
import type { AgentDto, ConversationDto, EngineDto, ProjectDto, CreateAgentRequest } from "@ponderosa/core";
import { normalizeAgentRole } from "@ponderosa/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import { ApiRequestError } from "../api/types";
import { createClientId } from "../clientId";
import {
  effortSelectionIsCompatible,
  engineUnavailableReason,
  engineIsAvailable,
  enginesWithModelCatalog,
  modelSelectionIsCompatible,
  soleAvailableEngineId,
  resolveRuntimeSelection,
  resolveConversationEngine,
  runtimeModelUnavailableReason,
} from "../conversationEngine";
import { useAgentPresets, useConversation, useWorkspacePreferences } from "../hooks/queries";
import { useProjectAgents, useProjectConversations } from "../hooks/useProjectCollections";
import { useEngineModelCatalogs } from "../hooks/useEngineModelCatalogs";
import { pickAgentName } from "../parkNames";
import { queryKeys } from "../queryKeys";
import { fixedCreateConversationMatchesProject } from "../routeRegistry";
import { EngineModelEffortFields } from "./ProjectRuntimeFields";
import { ImportAgentForm } from "./ImportAgentDialog";
import { retainIdempotentAttempt, type IdempotentAttempt } from "./idempotentAttempt";
import {
  reconcileAgentCreateOwnership,
  type AgentCreateOwnership,
} from "./agentCreateOwnership";

const UNSET = "";

type WorkflowAgentAttempt = {
  target: string;
  destination: { projectId: string; id: string };
  options: Omit<CreateAgentRequest, "conversationId">;
};

function readWorkflowAgentAttempt(key: string): WorkflowAgentAttempt | undefined {
  const stored = window.localStorage.getItem(key);
  if (stored === null) return undefined;
  const attempt = JSON.parse(stored) as WorkflowAgentAttempt;
  if (!attempt?.destination?.id || !attempt.destination.projectId || !attempt.options?.idempotencyKey || !attempt.target)
    throw new Error("The saved Agent request could not be read.");
  return attempt;
}

export interface AgentCreateFormProps {
  projects: ProjectDto[];
  engines: EngineDto[];
  initialProjectId?: string;
  fixedProjectId?: string;
  fixedConversationId?: string;
  initialManagerAgentId?: string;
  initialEngine?: string;
  initialModel?: string;
  initialEffort?: string;
  initialName?: string;
  onCancel(): void;
  onCreated(projectId: string, agent: AgentDto): void;
  onPendingChange?(pending: boolean): void;
  stickyActions?: boolean;
  /** Configure a reusable worker without dispatching an opening task. */
  workflowSetup?: boolean;
  workflowDestination?: {
    ready: boolean;
    attemptKey: string;
    target: string;
    chat?: ConversationDto;
    providerFeedback?: ReactNode;
    chatFeedback?: ReactNode;
    prepare(engine: CreateAgentRequest["engine"]): Promise<{ projectId: string; id: string }>;
  };
}

export interface AgentCreateSurfaceProps extends AgentCreateFormProps {
  onImported(projectId: string, agentId: string): void;
  onImportSubmitted?(): void;
}

export function AgentCreateForm({
  projects,
  engines: registeredEngines,
  initialProjectId,
  fixedProjectId,
  fixedConversationId,
  initialManagerAgentId,
  initialEngine,
  initialModel,
  initialEffort,
  initialName,
  onCancel,
  onCreated,
  onPendingChange,
  stickyActions = false,
  workflowSetup = false,
  workflowDestination,
}: AgentCreateFormProps): JSX.Element {
  const queryClient = useQueryClient();
  const preferences = useWorkspacePreferences();
  const [selectedProjectId, setProjectId] = useState(
    fixedProjectId ??
      (projects.some(project => project.id === initialProjectId)
        ? initialProjectId!
        : projects[0]?.id ?? ""),
  );
  const deferredWorkflowChat = Boolean(workflowDestination);
  const projectId = workflowDestination ? workflowDestination.chat?.projectId ?? "" : selectedProjectId;
  const { catalogs } = useEngineModelCatalogs(projectId || undefined, registeredEngines);
  const engines = useMemo(() => enginesWithModelCatalog(registeredEngines, catalogs, Boolean(projectId)), [registeredEngines, catalogs, projectId]);
  const project = projects.find(candidate => candidate.id === projectId);
  const fixedConversationRequested = Boolean(
    fixedConversationId && projectId === (fixedProjectId ?? initialProjectId),
  );
  const fixedConversationQuery = useConversation(
    fixedConversationRequested && !workflowDestination ? fixedConversationId : undefined,
    1,
  );
  const verifiedFixedConversation = workflowDestination?.chat ?? (fixedCreateConversationMatchesProject(
    projectId,
    fixedConversationId,
    fixedConversationQuery.data?.conversation,
  ) ? fixedConversationQuery.data!.conversation : undefined);
  const effectiveFixedConversationId = verifiedFixedConversation?.id;
  const fixedConversationLoading = !workflowDestination && fixedConversationRequested && fixedConversationQuery.isPending;
  const fixedConversationInvalid = fixedConversationRequested && !fixedConversationLoading && !verifiedFixedConversation;
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.project(projectId),
    queryFn: () => api.listAgents(projectId),
    enabled: Boolean(projectId),
  });
  const chatsQuery = useQuery({
    queryKey: queryKeys.conversations.project(projectId),
    queryFn: () => api.listConversations(projectId),
    enabled: Boolean(projectId),
  });
  const presetsQuery = useAgentPresets(projectId || undefined);
  const agents = agentsQuery.data ?? [];
  const chats = chatsQuery.data ?? [];
  const fixedConversation = verifiedFixedConversation;
  const presets = presetsQuery.data ?? [];
  const attemptKey = workflowDestination?.attemptKey;
  const [savedAttempt] = useState(() => {
    try { return attemptKey ? readWorkflowAgentAttempt(attemptKey) : undefined; }
    catch { return undefined; }
  });
  const [title, setTitle] = useState(savedAttempt?.options.title ?? initialName ?? "");
  const [engine, setEngine] = useState(UNSET);
  const [model, setModel] = useState(UNSET);
  const [effort, setEffort] = useState(UNSET);
  const [ownership, setOwnership] = useState<AgentCreateOwnership>({
    conversationId: fixedConversationId ?? UNSET,
    managerAgentId: UNSET,
  });
  const { conversationId, managerAgentId } = ownership;
  const [presetId, setPresetId] = useState(UNSET);
  const [initialMessage, setInitialMessage] = useState("");
  const [role, setRole] = useState(savedAttempt?.options.role ?? "");
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false);
  const titleEditedRef = useRef(Boolean(initialName));
  const conversationEditedRef = useRef(false);
  const managerEditedRef = useRef(false);
  const pendingRef = useRef(false);
  const [phase, setPhase] = useState<"prepare" | "create">();
  const workflowAttempt = useRef(savedAttempt);
  const createAttemptRef = useRef<IdempotentAttempt<undefined> | undefined>(undefined);
  const initializedRef = useRef(false);
  const previousProjectIdRef = useRef(projectId);

  useEffect(() => {
    if (!projects.length) return;
    setProjectId(current => {
      if (projects.some(candidate => candidate.id === current)) return current;
      if (fixedProjectId && projects.some(candidate => candidate.id === fixedProjectId)) {
        return fixedProjectId;
      }
      if (initialProjectId && projects.some(candidate => candidate.id === initialProjectId)) {
        return initialProjectId;
      }
      return projects[0]!.id;
    });
  }, [fixedProjectId, initialProjectId, projects]);

  useEffect(() => {
    if (initializedRef.current) {
      if (previousProjectIdRef.current === projectId) return;
      const previousProjectId = previousProjectIdRef.current;
      previousProjectIdRef.current = projectId;
      conversationEditedRef.current = false;
      managerEditedRef.current = false;
      setOwnership({
        conversationId: effectiveFixedConversationId ?? UNSET,
        managerAgentId: UNSET,
      });
      setPresetId(UNSET);
      if (!previousProjectId && !deferredWorkflowChat) {
        setEngine(
          initialEngine ??
            project?.defaultEngine ??
            soleAvailableEngineId(engines) ??
            UNSET,
        );
        setModel(initialModel ?? (workflowSetup ? UNSET : project?.defaultModel) ?? UNSET);
        setEffort(initialEffort ?? (workflowSetup ? UNSET : project?.defaultEffort) ?? UNSET);
      }
      return;
    }
    initializedRef.current = true;
    previousProjectIdRef.current = projectId;
    titleEditedRef.current = Boolean(savedAttempt || initialName);
    conversationEditedRef.current = false;
    managerEditedRef.current = false;
    setTitle(savedAttempt?.options.title ?? initialName ?? pickAgentName([]));
    setEngine(
      savedAttempt?.options.engine ?? initialEngine ??
        (deferredWorkflowChat ? "" : project?.defaultEngine) ??
        soleAvailableEngineId(engines) ??
        UNSET,
    );
    setModel(savedAttempt?.options.model ?? initialModel ?? (workflowSetup ? UNSET : project?.defaultModel) ?? UNSET);
    setEffort(savedAttempt?.options.effort ?? initialEffort ?? (workflowSetup ? UNSET : project?.defaultEffort) ?? UNSET);
    setOwnership({
      conversationId: fixedConversationId ?? UNSET,
      managerAgentId: UNSET,
    });
    setPresetId(UNSET);
    setInitialMessage("");
    setRole(savedAttempt?.options.role ?? "");
  }, [
    engines,
    effectiveFixedConversationId,
    fixedConversationId,
    initialEffort,
    initialEngine,
    initialModel,
    initialName,
    savedAttempt,
    workflowSetup,
    deferredWorkflowChat,
    project?.defaultEffort,
    project?.defaultEngine,
    project?.defaultModel,
    projectId,
  ]);

  useEffect(() => {
    if (!agentsQuery.isSuccess) return;
    const loadedAgents = agentsQuery.data ?? [];
    if (
      !titleEditedRef.current &&
      !pendingRef.current &&
      !createAttemptRef.current
    ) {
      setTitle(pickAgentName(loadedAgents.map(agent => agent.title)));
    }
  }, [agentsQuery.data, agentsQuery.isSuccess, initialManagerAgentId]);

  useEffect(() => {
    setOwnership(current => {
      const next = reconcileAgentCreateOwnership(current, {
        agents,
        agentsResolved: agentsQuery.isSuccess,
        chats,
        chatsResolved: chatsQuery.isSuccess,
        initialManagerAgentId,
        requiredInitialManagerConversationId:
          fixedConversationRequested ? fixedConversationId : undefined,
        fixedConversationId: effectiveFixedConversationId,
        conversationEdited: conversationEditedRef.current,
        managerEdited: managerEditedRef.current,
      });
      return next.conversationId === current.conversationId && next.managerAgentId === current.managerAgentId ? current : next;
    });
  }, [
    agents,
    agentsQuery.isSuccess,
    chats,
    chatsQuery.isSuccess,
    effectiveFixedConversationId,
    fixedConversationId,
    fixedConversationRequested,
    initialManagerAgentId,
  ]);

  const destinationDefault = engines.find(candidate => candidate.id === workflowDestination?.chat?.defaultEngine && engineIsAvailable(candidate))?.id;
  const selectedEngine = engine || (workflowDestination ? resolveConversationEngine(destinationDefault, engines) ?? UNSET : UNSET);
  const activeEngine = engines.find(candidate => candidate.id === selectedEngine);
  const conversationAvailable = Boolean(
    effectiveFixedConversationId ||
    chats.some(chat => chat.id === conversationId && !chat.deletedAt),
  );
  let normalizedRole: string | undefined, roleError: string | undefined;
  if (workflowSetup) {
    try { normalizedRole = normalizeAgentRole(role); }
    catch (error) { roleError = (error as Error).message; }
  }
  const settleWorkflowAttempt = () => {
    const attempt = workflowAttempt.current;
    if (attemptKey && attempt) {
      try {
        if (readWorkflowAgentAttempt(attemptKey)?.options.idempotencyKey === attempt.options.idempotencyKey)
          window.localStorage.removeItem(attemptKey);
      } catch { /* A retained key still replays the same request. */ }
    }
    workflowAttempt.current = undefined;
  };
  const create = useMutation({
    mutationFn: async () => {
      const saved = attemptKey ? readWorkflowAgentAttempt(attemptKey) : undefined;
      if (saved) {
        if (saved.target !== workflowDestination?.target)
          throw new Error("Return this step to its original Agent target to retry its saved request.");
        workflowAttempt.current = saved;
        const { destination, options } = saved;
        setPhase("create");
        return { agent: await api.createAgent(destination.projectId, destination.id, options), projectId: destination.projectId };
      }
      if (workflowAttempt.current) throw new Error("This saved request has been settled. Return to step settings and check the Agent picker.");
      if (roleError) throw new Error(roleError);
      if (modelUnavailable) throw new Error(modelUnavailable);
      const options = {
        title: title.trim(),
        engine: selectedEngine,
        model: modelSelectionIsCompatible(activeEngine, model)
          ? model || undefined
          : undefined,
        effort: effortSelectionIsCompatible(activeEngine, model, effort)
          ? effort || undefined
          : undefined,
        presetId: presetId || undefined,
        managerAgentId: managerAgentId || undefined,
        ...(workflowSetup ? { role: normalizedRole } : { initialMessage: initialMessage.trim() || undefined }),
      };
      if (workflowDestination) setPhase("prepare");
      const destination = workflowDestination
        ? await workflowDestination.prepare(options.engine)
        : { projectId, id: conversationId };
      createAttemptRef.current = retainIdempotentAttempt(
        createAttemptRef.current,
        JSON.stringify({ projectId: destination.projectId, conversationId: destination.id, ...options }),
        () => createClientId("agent-create-"),
        () => undefined,
      );
      const payload = { ...options, idempotencyKey: createAttemptRef.current.idempotencyKey };
      if (workflowDestination) {
        const key = workflowDestination.attemptKey;
        if (readWorkflowAgentAttempt(key)) throw new Error("An Agent request is already saved for this step. Retry to resume it.");
        const attempt = { target: workflowDestination.target, destination: { id: destination.id, projectId: destination.projectId }, options: payload };
        window.localStorage.setItem(key, JSON.stringify(attempt));
        workflowAttempt.current = attempt;
        setPhase("create");
      }
      return { agent: await api.createAgent(destination.projectId, destination.id, payload), projectId: destination.projectId };
    },
    onSuccess: ({ agent, projectId }) => {
      createAttemptRef.current = undefined;
      if ("recovering" in agent) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.agents.project(projectId),
        });
        return;
      }
      publishCreatedAgent(queryClient, agent);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.agents.project(projectId),
      });
      if (agent.conversationId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.conversations.detailPrefix(agent.conversationId),
        });
      }
      onCreated(projectId, agent);
      settleWorkflowAttempt();
    },
    onError: error => {
      if (workflowAttempt.current && error instanceof ApiRequestError && [400, 422].includes(error.status)) {
        settleWorkflowAttempt();
        createAttemptRef.current = undefined;
      }
    },
    onSettled: result => {
      if (workflowDestination && result && "recovering" in result.agent) return;
      setPhase(undefined);
      pendingRef.current = false;
      onPendingChange?.(false);
    },
  });

  const recoveringId = workflowSetup && create.data && "recovering" in create.data.agent ? create.data.agent.agentId : undefined;
  const recovered = useQuery({ queryKey: ["agent-create-recovery", recoveringId], queryFn: () => api.getAgent(recoveringId!, 1), enabled: Boolean(recoveringId), retry: false, refetchInterval: query => query.state.data ? false : 1000 });
  const deliveredRecovery = useRef<string>();
  useEffect(() => {
    const agent = recovered.data?.agent;
    if (!agent || agent.id !== recoveringId || deliveredRecovery.current === agent.id) return;
    deliveredRecovery.current = agent.id;
    publishCreatedAgent(queryClient, agent);
    void queryClient.invalidateQueries({ queryKey: queryKeys.agents.project(agent.projectId) });
    pendingRef.current = false;
    onPendingChange?.(false);
    onCreated(agent.projectId, agent);
    settleWorkflowAttempt();
  }, [recoveringId, recovered.data, queryClient, onCreated, onPendingChange]);

  const workflowFieldsLocked = Boolean(workflowDestination && (create.isPending || workflowAttempt.current));
  const inheritedOwner = fixedConversation?.defaultEngine ? { defaultEngine: fixedConversation.defaultEngine, defaultModel: fixedConversation.defaultModel, defaultEffort: fixedConversation.defaultEffort } : project;
  const inheritedDefaults = resolveRuntimeSelection(activeEngine, preferences.data, inheritedOwner);
  const resolvedDefaults = resolveRuntimeSelection(activeEngine, preferences.data, inheritedOwner, { model: model || undefined });
  const modelUnavailable = runtimeModelUnavailableReason(activeEngine, resolvedDefaults.model);
  const settingsEngine = workflowSetup && activeEngine ? { ...activeEngine,
    efforts: activeEngine.efforts.map(option => ({ ...option, label: effortLabel(option)! })),
    models: activeEngine.models.map(option => ({ ...option, efforts: option.efforts?.map(effort => ({ ...effort, label: effortLabel(effort)! })) })),
  } : activeEngine;
  const inheritedEffort = settingsEngine?.models.find(option => option.id === resolvedDefaults.model)?.efforts?.find(option => option.id === resolvedDefaults.effort) ?? settingsEngine?.efforts.find(option => option.id === resolvedDefaults.effort);
  const inheritedEffortLabel = effortLabel(inheritedEffort ?? { id: resolvedDefaults.effort, label: resolvedDefaults.effort }) || "Unavailable";
  const runtimeFields = <>
      <FormControl fullWidth size="small" disabled={workflowFieldsLocked}>
        <InputLabel id="create-agent-engine-label">Engine</InputLabel>
        <Select
          labelId="create-agent-engine-label"
          label="Engine"
          value={selectedEngine}
          onChange={(event: SelectChangeEvent) => {
            setEngine(event.target.value);
            setModel(UNSET);
            setEffort(UNSET);
          }}
        >
          {engines.map(option => (
            <MenuItem
              key={option.id}
              value={option.id}
              disabled={!engineIsAvailable(option)}
            >
              {option.displayName}
              {engineIsAvailable(option) ? "" : ` — ${engineUnavailableReason(option)}`}
            </MenuItem>
          ))}
        </Select>
      </FormControl>
      <EngineModelEffortFields
        engine={settingsEngine}
        disabled={workflowFieldsLocked || !engineIsAvailable(activeEngine)}
        selection={{ model, effort }}
        optionSelection={workflowSetup ? resolvedDefaults : undefined}
        onChange={selection => {
          setModel(selection.model);
          setEffort(selection.effort);
        }}
        modelLabel="Model"
        effortLabel={workflowSetup ? "Reasoning Effort" : "Effort"}
        modelLabelId="create-agent-model-label"
        effortLabelId="create-agent-effort-label"
        modelEmptyLabel={workflowSetup ? `Default — ${activeEngine?.models.find(option => option.id === inheritedDefaults.model)?.label ?? (inheritedDefaults.model || "Unavailable")}` : "Engine Default"}
        effortEmptyLabel={workflowSetup ? `Default — ${inheritedEffortLabel}` : "Engine Default"}
        size="small"
        runtimeSpacing={2}
        hideModelWhenEmpty={!workflowSetup}
        hideEffortWhenEmpty
      />
      {modelUnavailable && <Alert severity="warning">{modelUnavailable}</Alert>}
  </>;

  if (create.data && "recovering" in create.data.agent) {
    return (
      <Stack spacing={2.25}>
        <Alert severity="info">
          {workflowDestination ? "Creating Agent…" : "Agent creation is committed and recovery is finishing. It will appear when ready."}
        </Alert>
        {workflowDestination ? recovered.error && <Alert severity="error" action={<Button onClick={() => void recovered.refetch()}>Retry</Button>}>{recovered.error.message}</Alert> : <Stack direction="row" sx={{ justifyContent: "flex-end" }}>
          <Button onClick={onCancel}>Close</Button>
        </Stack>}
      </Stack>
    );
  }

  return (
    <Stack spacing={2.25} sx={{ "& .MuiInputLabel-root": { transition: "none" } }}>
      {phase && workflowDestination && <Typography role="status">{phase === "prepare" ? "Preparing workflow Chat…" : "Creating Agent…"}</Typography>}
      {!fixedProjectId && !workflowDestination ? (
        <FormControl fullWidth>
          <InputLabel id="create-agent-project-label">Project</InputLabel>
          <Select
            labelId="create-agent-project-label"
            label="Project"
            value={projectId}
            onChange={event => setProjectId(event.target.value)}
          >
            {projects.map(option => (
              <MenuItem key={option.id} value={option.id}>
                {option.label}
              </MenuItem>
            ))}
          </Select>
        </FormControl>
      ) : null}
      {!workflowSetup ? <FormControl fullWidth size="small">
        <InputLabel id="create-agent-preset-label">Preset (Optional)</InputLabel>
        <Select
          labelId="create-agent-preset-label"
          label="Preset (Optional)"
          value={presetId}
          onChange={(event: SelectChangeEvent) => {
            const id = event.target.value;
            setPresetId(id);
            const preset = presets.find(candidate => candidate.id === id);
            if (preset) {
              setEngine(preset.engine);
              setModel(preset.model ?? UNSET);
              setEffort(preset.effort ?? UNSET);
            }
          }}
        >
          <MenuItem value={UNSET}>Custom</MenuItem>
          {presets
            .filter(preset => preset.enabled)
            .map(preset => (
              <MenuItem key={preset.id} value={preset.id}>
                {preset.name} — {preset.description}
              </MenuItem>
            ))}
        </Select>
      </FormControl> : null}
      <TextField
        label={workflowSetup ? "Agent Name" : "Name"}
        value={title}
        onChange={event => {
          titleEditedRef.current = true;
          setTitle(event.target.value);
        }}
        disabled={workflowFieldsLocked}
        autoFocus
        fullWidth
      />
      {workflowSetup ? <>
        <TextField label="Agent Role" placeholder="Describe This Agent’s Standing Responsibilities" multiline minRows={3} disabled={workflowFieldsLocked} value={role} error={Boolean(roleError)} helperText={roleError} onChange={event => setRole(event.target.value)} />
        <Accordion disableGutters expanded={aiSettingsOpen || Boolean(activeEngine && !engineIsAvailable(activeEngine))} onChange={(_, open) => setAiSettingsOpen(open)}><AccordionSummary expandIcon={<ExpandMoreIcon />}>AI Settings</AccordionSummary><AccordionDetails><Stack spacing={2}>{runtimeFields}</Stack></AccordionDetails></Accordion>
        {workflowDestination?.providerFeedback}
      </> : runtimeFields}
      {fixedConversationInvalid ? (
        <Alert
          severity="warning"
          action={fixedConversationQuery.isError ? (
            <Button color="inherit" size="small" onClick={() => void fixedConversationQuery.refetch()}>
              Retry
            </Button>
          ) : undefined}
        >
          The requested Chat is not available. Choose another Chat.
        </Alert>
      ) : null}
      {workflowDestination ? <TextField label="Chat" value={fixedConversation?.title ?? (workflowDestination.ready ? "New workflow Chat" : "Checking Chat…")} InputProps={{ readOnly: true }} size="small" /> : !fixedConversationRequested || fixedConversationInvalid ? (
        <FormControl fullWidth size="small">
          <InputLabel id="create-agent-chat-label">
            Chat
          </InputLabel>
          <Select
            labelId="create-agent-chat-label"
            label="Chat"
            value={conversationId}
            onChange={(event: SelectChangeEvent) => {
              const nextConversationId = event.target.value;
              conversationEditedRef.current = true;
              managerEditedRef.current = true;
              setOwnership(current => ({
                conversationId: nextConversationId,
                managerAgentId: agents.some(agent =>
                  agent.id === current.managerAgentId && agent.conversationId === nextConversationId)
                  ? current.managerAgentId
                  : UNSET,
              }));
            }}
          >
            {chats
              .filter(chat => !chat.deletedAt)
              .map(chat => (
                <MenuItem key={chat.id} value={chat.id}>
                  {chat.title}
                </MenuItem>
              ))}
          </Select>
        </FormControl>
      ) : (
        <TextField
          label="Chat"
          value={fixedConversation?.title ?? "Checking Chat…"}
          helperText="This Agent will join the Chat where creation was started."
          InputProps={{ readOnly: true }}
          fullWidth
          size="small"
        />
      )}
      {workflowDestination?.chatFeedback}
      {(!workflowDestination || fixedConversation) && <FormControl fullWidth size="small" disabled={workflowFieldsLocked}>
        <InputLabel id="create-agent-manager-label">{workflowSetup ? "Delegated Under" : "Delegated Under"}</InputLabel>
        <Select
          labelId="create-agent-manager-label"
          label={workflowSetup ? "Delegated Under" : "Delegated Under"}
          value={managerAgentId}
          onChange={(event: SelectChangeEvent) => {
            managerEditedRef.current = true;
            setOwnership(current => ({
              ...current,
              managerAgentId: event.target.value,
            }));
          }}
        >
          <MenuItem value={UNSET}>User / Top Level</MenuItem>
          {agents
            .filter(agent => agent.conversationId === conversationId)
            .map(agent => (
              <MenuItem key={agent.id} value={agent.id}>
                {agent.title}
              </MenuItem>
            ))}
        </Select>
      </FormControl>}
      {!workflowSetup ? <TextField
        label="Initial Message (Optional)"
        helperText="Give the Agent a task, role, or introduction—or leave it idle."
        value={initialMessage}
        onChange={event => setInitialMessage(event.target.value)}
        multiline
        minRows={3}
      /> : null}
      {!projects.length && !workflowDestination ? (
        <Alert severity="info">
          Create a Chat before creating an Agent.
        </Alert>
      ) : null}
      {create.isError ? (
        <Alert severity="error">{String(create.error)}{workflowAttempt.current && " Retry will use the original Agent details."}</Alert>
      ) : savedAttempt && !create.isPending && !recoveringId ? (
        <Alert severity="info">Retry to confirm the earlier Agent request using the original details.</Alert>
      ) : null}
      <Stack direction="row" spacing={1} sx={{
        justifyContent: "flex-end",
        ...(stickyActions ? {
          position: "absolute",
          zIndex: 2,
          bottom: 0,
          left: 0,
          right: 0,
          px: { xs: 2, sm: 3 },
          py: 1.5,
          bgcolor: "background.paper",
          borderTop: 1,
          borderColor: "divider",
        } : {}),
      }}>
        <Button
          disabled={create.isPending}
          onClick={() => {
            if (!pendingRef.current) onCancel();
          }}
        >
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={
            create.isPending || (!workflowAttempt.current && (
              (workflowDestination ? !workflowDestination.ready : !projectId || !conversationId || !conversationAvailable || fixedConversationLoading) ||
              !title.trim() || Boolean(roleError || modelUnavailable) || !engineIsAvailable(activeEngine)
            ))
          }
          onClick={() => {
            if (pendingRef.current) return;
            pendingRef.current = true;
            onPendingChange?.(true);
            create.mutate();
          }}
        >
          {create.isPending ? "Creating…" : workflowDestination && (create.isError || workflowAttempt.current) ? "Retry Create Agent" : "Create Agent"}
        </Button>
      </Stack>
    </Stack>
  );
}

export function AgentCreateSurface(props: AgentCreateSurfaceProps): JSX.Element {
  const scopedProjectId = props.fixedProjectId ?? (props.fixedConversationId ? props.initialProjectId : undefined);
  const projects = scopedProjectId ? props.projects.filter(project => project.id === scopedProjectId) : props.projects;
  const queries = useProjectConversations(projects);
  const failedQueries = queries.filter(query => query.isError);
  const chatError = failedQueries.map(query => query.error?.message ?? "Chats could not be loaded.").join(" ");
  const retryChats = () => { for (const query of failedQueries) void query.refetch(); };
  const agentQueries = useProjectAgents(props.initialManagerAgentId ? projects : []);
  const manager = agentQueries.flatMap(query => query.data ?? []).find(agent => agent.id === props.initialManagerAgentId);
  const chats = projects.flatMap((project, index) =>
    (queries[index]?.data ?? []).filter(chat => !chat.deletedAt && (!props.fixedProjectId || project.id === props.fixedProjectId))
      .map(chat => ({ chat, projectId: project.id })),
  );
  const [selectedId, setSelectedId] = useState("");
  const [pending, setPending] = useState(false);
  const selected = selectedId ? chats.find(item => item.chat.id === selectedId)
    : (props.fixedConversationId ? chats.find(item => item.chat.id === props.fixedConversationId && (!props.initialProjectId || item.projectId === props.initialProjectId))
      : props.initialManagerAgentId ? chats.find(item => item.chat.id === manager?.conversationId)
      : chats.find(item => item.projectId === props.initialProjectId) ?? chats[0]);
  useEffect(() => { if (selected && !selectedId) setSelectedId(selected.chat.id); }, [selected?.chat.id, selectedId]);
  if (props.fixedProjectId && props.fixedConversationId) return <ScopedAgentCreateSurface {...props} />;
  if (props.fixedConversationId && selected) return <ScopedAgentCreateSurface {...props} fixedProjectId={selected.projectId} />;
  return <Stack spacing={2}>
    <FormControl fullWidth size="small" disabled={pending}>
      <InputLabel id="agent-destination-chat-label">Chat</InputLabel>
      <Select labelId="agent-destination-chat-label" label="Chat" value={selected?.chat.id ?? ""}
        onChange={event => setSelectedId(event.target.value)}>
        {chats.map(({chat}) => <MenuItem key={chat.id} value={chat.id}>{chat.title}</MenuItem>)}
      </Select>
    </FormControl>
    {selected && failedQueries.length > 0 ? <Alert severity="warning" action={<Button color="inherit" onClick={retryChats}>Retry</Button>}>{chatError} The last loaded Chats remain available.</Alert> : null}
    {selected ? <ScopedAgentCreateSurface key={selected.chat.id} {...props}
      fixedProjectId={selected.projectId} fixedConversationId={selected.chat.id}
      onPendingChange={value => { setPending(value); props.onPendingChange?.(value); }} />
      : queries.some(query => query.isPending) ? <Alert severity="info" role="status">Loading Chats…</Alert>
      : failedQueries.length > 0 ? <Alert severity="error" action={<Button color="inherit" onClick={retryChats}>Retry</Button>}>{chatError}</Alert>
      : <Alert severity="info">Create a Chat before adding an Agent.</Alert>}
  </Stack>;
}

function ScopedAgentCreateSurface({
  projects,
  engines,
  initialProjectId,
  fixedProjectId,
  fixedConversationId,
  onCancel,
  onImported,
  onImportSubmitted,
  onPendingChange,
  stickyActions = false,
  ...createProps
}: AgentCreateSurfaceProps): JSX.Element {
  const [mode, setMode] = useState<"create" | "import">("create");
  const [pending, setPending] = useState(false);
  const updatePending = (nextPending: boolean) => {
    setPending(nextPending);
    onPendingChange?.(nextPending);
  };
  const [importProjectId, setImportProjectId] = useState(
    fixedProjectId ??
      (projects.some(project => project.id === initialProjectId)
        ? initialProjectId!
        : projects[0]?.id ?? ""),
  );
  const importConversations = useQuery({
    queryKey: queryKeys.conversations.project(importProjectId),
    queryFn: () => api.listConversations(importProjectId),
    enabled: mode === "import" && Boolean(importProjectId),
  });

  const busyStatus = pending ? (
    <Alert severity="info" role="status" aria-live="polite">
      {mode === "import"
        ? "Importing Agent… Keep this window open."
        : "Creating Agent… Keep this window open."}
    </Alert>
  ) : null;

  if (mode === "import") {
    const conversations =
      importConversations.data ??
      [];
    return (
      <Stack spacing={2}>
        {busyStatus}
        <Stack
          direction={{xs:"column",sm:"row"}}
          spacing={1}
          sx={{ alignItems: {xs:"flex-start",sm:"center"}, justifyContent: "space-between" }}
        >
          <div style={{minWidth:0}}>
            <Typography variant="h6">Import Agent Package</Typography>
            <Typography variant="body2" color="text.secondary">
              Import one Agent or an organization into a chat.
            </Typography>
          </div>
          <Button
            color="inherit"
            startIcon={<ArrowBackIcon />}
            sx={{flexShrink:0}}
            disabled={pending}
            onClick={() => setMode("create")}
          >
            Create New Agent
          </Button>
        </Stack>
        {!fixedProjectId ? (
          <FormControl fullWidth>
            <InputLabel id="import-agent-project-label">Project</InputLabel>
            <Select
              labelId="import-agent-project-label"
              label="Project"
              value={importProjectId}
              onChange={event => setImportProjectId(event.target.value)}
            >
              {projects.map(project => (
                <MenuItem key={project.id} value={project.id}>
                  {project.label}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        ) : null}
        {importProjectId ? (
          <ImportAgentForm
            key={importProjectId}
            projectId={importProjectId}
            engines={engines}
            conversations={conversations}
            fixedConversationId={fixedConversationId}
            requireDestinationSelection={!fixedConversationId}
            initialConversationId={
              fixedConversationId &&
              conversations.some(
                conversation => conversation.id === fixedConversationId,
              )
                ? fixedConversationId
                : undefined
            }
            onCancel={onCancel}
            onPendingChange={updatePending}
            onSubmitted={onImportSubmitted ?? onCancel}
            stickyActions={stickyActions}
          />
        ) : (
          <Alert severity="info">
            Create a Chat before importing an Agent.
          </Alert>
        )}
      </Stack>
    );
  }

  return (
    <Stack spacing={1.5}>
      {busyStatus}
      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: "center", justifyContent: "space-between" }}
      >
        <div>
          <Typography variant="h6">Create Agent</Typography>
          <Typography variant="body2" color="text.secondary">
            Create a managed Agent in a chat.
          </Typography>
        </div>
        <Button
          startIcon={<UploadFileOutlinedIcon />}
          disabled={pending}
          onClick={() => setMode("import")}
        >
          Import Agent Package
        </Button>
      </Stack>
      <AgentCreateForm
        projects={projects}
        engines={engines}
        initialProjectId={initialProjectId}
        fixedProjectId={fixedProjectId}
        fixedConversationId={fixedConversationId}
        onCancel={onCancel}
        onPendingChange={updatePending}
        stickyActions={stickyActions}
        {...createProps}
      />
    </Stack>
  );
}
