import { useManagedBrowserOff } from "./ProjectBrowserContext";
import { useWorkspacePreferences } from "../hooks/queries";
import FolderOutlinedIcon from "@mui/icons-material/FolderOutlined";
import { Alert, Box, Button, CircularProgress, Popover, Stack, Typography } from "@mui/material";
import type { ConversationDto, CreateProjectRequest, EngineDto, WorkspacePreferencesDto } from "@ponderosa/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { chatStateKey, readChatState, writeChatState } from "../chatState";
import { pickAgentName } from "../parkNames";
import { Composer, ComposerSubmissionReported } from "./chat/Composer";
import { ChatComposerDock } from "./chat/ChatComposerDock";
import { ChatSurface } from "./chat/ChatSurface";
import { composerSurfaceWidth } from "./chat/Composer.styles";
import { ComposerRuntimeSelector } from "./ComposerRuntimeSelector";
import { useNewChatDraft } from "./useNewChatDraft";
import { ConfirmDialog } from "./ConfirmationDialogs";
import { selectComposerFiles } from "./chat/composerUtils";
import { useReloadBlocker } from "../reloadSafety";
import { ConversationHeader, EmptyChatMessage } from "./ConversationView.parts";
import type { ComposerDraftSnapshot } from "./chat/Composer.types";
import { NEW_AGENT_DESTINATION_HANDLE, removeComposerDestinations } from "./chat/composerDestination";
import { buildMarkdownTranscript } from "../chatTranscript";
import { createClientId } from "../clientId";
import { useRuntimeControls } from "../hooks/useRuntimeControls";
import { chatCreationFiles } from "./chatCreationFiles";
import { ApiRequestError } from "../api/types";
import { definitiveSubmissionStatus } from "./idempotentAttempt";
import { engineIsAvailable, engineUnavailableReason, resolveConversationEngine, resolveRuntimeSelection, type RuntimeSelection } from "../conversationEngine";
import { queryKeys } from "../queryKeys";
import { captureRetainedCreationDraft, discardCreationCapture, ensureCreationAttemptPersisted, prepareCreationAttempt, mayRecordCreationReceipt, mayRetryCreationAttempt, readDurableChatAttempts, saveCreationAttempts, sameCreationOwner, sameCreationAttempt, keepChatOpeningAsDraft, moveCreationDraft, settleCreationContinuation, settleCreationDraft, submitChatOpening, submitCreationAttempt, withChatCreationReceipt, type ChatCreationAttempt, type ChatCreationContinuation, type ChatCreationOwner } from "./chatCreationAttempts";

type NewChatSettings = { folder?: string; runtime?: { engineId: string; selection: RuntimeSelection } };

function readNewChatSettings(key: string | undefined): NewChatSettings {
  try {
    const settings = JSON.parse((key && readChatState(key)) || "{}");
    const runtime = settings?.runtime;
    return {
      folder: typeof settings?.folder === "string" ? settings.folder : undefined,
      runtime: typeof runtime?.engineId === "string" &&
        typeof runtime.selection?.model === "string" &&
        typeof runtime.selection?.effort === "string" &&
        (runtime.selection.speed === undefined || typeof runtime.selection.speed === "string")
        ? runtime : undefined,
    };
  } catch { return {}; }
}

/** Ordinary Chats choose their working folder before the first saved action. */
export function NewChatComposer({ creationKey, engines, enginesLoaded = true, onCreated, onCancel, onConfigureProvider, onPendingChange, owner, preferences, inline = false }: {
  creationKey?: string;
  owner?: ChatCreationOwner; inline?: boolean;
  engines: EngineDto[]; enginesLoaded?: boolean; preferences?: WorkspacePreferencesDto;
  onCreated(projectId: string, conversationId: string, continuation?: ChatCreationContinuation): boolean | void;
  onCancel?(): void;
  onConfigureProvider?(): void;
  onPendingChange?(pending: boolean): void;
}) {
  const queryClient = useQueryClient();
  const workspacePreferences = useWorkspacePreferences();
  const browserOff = useManagedBrowserOff(workspacePreferences.data?.managedBrowserEnabled);
  const browserAllowed = Boolean(workspacePreferences.data) && !browserOff;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [retryNeeded, setRetryNeeded] = useState(false);
  const [browserRecovery, setBrowserRecovery] = useState<ChatCreationAttempt>();
  const [rejectedOpening, setRejectedOpening] = useState<ChatCreationAttempt>();
  const snapshotRef = useRef<() => ComposerDraftSnapshot>(null);
  const draftKey = creationKey ? chatStateKey("draft", `new-chat.${creationKey}`) : undefined;
  const settingsKey = !owner && draftKey ? `${draftKey}.settings` : undefined;
  const [initialSettings] = useState(() => readNewChatSettings(settingsKey));
  const [runtimeChoice, setRuntimeChoice] = useState(initialSettings.runtime);
  const [folder, setFolder] = useState(initialSettings.folder);
  const [settingsError, setSettingsError] = useState<string>();
  const localDraft = useNewChatDraft(owner ? undefined : draftKey);
  const [discarding, setDiscarding] = useState(false);
  const [showDiscard, setShowDiscard] = useState(false);
  const [discardError, setDiscardError] = useState<string>();
  const [draftIncarnation, setDraftIncarnation] = useState(0);
  useReloadBlocker(`new-chat-draft.${creationKey}`, localDraft.saving);
  const saveSettings = (settings: NewChatSettings) => {
    setSettingsError(settingsKey && !writeChatState(settingsKey, JSON.stringify(settings))
      ? "New Chat settings could not be saved. Keep this page open and retry." : undefined);
  };
  const changeRuntime = (next: NonNullable<NewChatSettings["runtime"]>) => {
    setRuntimeChoice(next);
    saveSettings({ runtime: next, folder });
  };
  const chooseFolder = (next?: string) => {
    setFolder(next);
    saveSettings({ runtime: runtimeChoice, folder: next });
  };
  const selectedEngineId = runtimeChoice?.engineId ?? resolveConversationEngine(undefined, engines);
  const selectedEngine = engines.find(engine => engine.id === selectedEngineId);
  const runtime = useRuntimeControls({
    engine: selectedEngine,
    preferences,
    selection: runtimeChoice?.selection ?? resolveRuntimeSelection(selectedEngine, preferences),
    onChange: selection => {
      if (selectedEngineId) changeRuntime({ engineId: selectedEngineId, selection });
    },
  });
  const chooseEngine = (engineId: string) => changeRuntime({
    engineId,
    selection: resolveRuntimeSelection(engines.find(engine => engine.id === engineId), preferences),
  });
  const [folderAnchor, setFolderAnchor] = useState<HTMLElement | null>(null);
  const [browsePath, setBrowsePath] = useState<string>();
  const folders = useQuery({
    queryKey: ["new-chat-working-folders", browsePath],
    queryFn: () => api.browseProjectFolders(browsePath),
    enabled: Boolean(folderAnchor),
    retry: false,
  });
  const locked = useRef(false);
  const autoStarted = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { onPendingChange?.(busy); }, [busy, onPendingChange]);
  const retire = (attempt:ChatCreationAttempt):boolean => {
    try {
      const journal=readDurableChatAttempts();
      if(!mayRetryCreationAttempt(journal,attempt))return false;
      return saveCreationAttempts(journal.filter(item=>!sameCreationAttempt(item,attempt)));
    }catch{return false;}
  };
  const open = (chat: Pick<ConversationDto, "id" | "projectId">, attempt?: ChatCreationAttempt, skipBrowser = false) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all }).catch(() => {});
    void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceDirectory.all }).catch(() => {});
    if (!mounted.current) return;
    if (onCreated(chat.projectId, chat.id, skipBrowser ? undefined : attempt?.continuation) === false) {
      setError("Chat was saved. Retry to open the same Chat when navigation is available.");
    } else if (attempt?.continuation) {
      settleCreationContinuation(attempt, chat);
    }
  };
  const moveLocalDraft = (chat: Pick<ConversationDto, "id">, text: string | undefined) => {
    if (!text) return;
    const key = chatStateKey("draft", `conversation.${chat.id}.main`);
    const existing = readChatState(key);
    if ((existing && existing !== text) || !writeChatState(key, text))
      throw new Error("The draft could not be moved. Copy it before opening the Chat.");
  };
  const create = async (retry?: ChatCreationAttempt, request?: { text: string } | ChatCreationContinuation, recoverBrowser = false) => {
    if (locked.current || !creationKey) return;
    let journal: ChatCreationAttempt[];
    try { journal = readDurableChatAttempts(); }
    catch { setError("Chat creation storage is unavailable or unreadable. Preserve browser data and recover the earlier request."); return; }
    const saved = retry ?? journal.find(item => item.key === creationKey && sameCreationOwner(item.owner, owner));
    if (!browserAllowed && request && "initialAction" in request && request.initialAction === "browser") return;
    const retainedBrowser = saved?.continuation && "initialAction" in saved.continuation &&
      saved.continuation.initialAction === "browser" ? saved : undefined;
    if (retainedBrowser && !browserAllowed && (!recoverBrowser || !browserOff)) {
      setBrowserRecovery(retainedBrowser);
      return;
    }
    const recovering = browserOff && recoverBrowser ? retainedBrowser : undefined;
    if (recoverBrowser && !recovering) return;
    const engineId = owner ? resolveConversationEngine(undefined, engines) : selectedEngineId;
    if (!saved && !engineId) {
      setError("No provider is configured. Configure a provider, then open a new Chat.");
      return;
    }
    if (saved?.origin) {
      setError(saved.origin === "import_destination" ? "Use Recover import destination to review this saved request." : "Open New Agent to resume this workflow Chat request.");
      return;
    }
    const captureRecoveryDraft = recovering && !recovering.draft && localDraft.hasContent ? recovering : undefined;
    const snapshot = (!saved && request) || captureRecoveryDraft ? snapshotRef.current?.() : undefined;
    if (captureRecoveryDraft && (!snapshot || localDraft.saving || localDraft.error || localDraft.conflict)) return;
    if (!saved && request && (!snapshot || localDraft.saving || localDraft.error || settingsError)) return;
    const capturedFiles = snapshot ? [
      ...snapshot.files,
      ...(snapshot.pastedText ? [new File([snapshot.pastedText], "Pasted Text.txt", { type: "text/plain" })] : []),
    ] : [];
    const invalidAttachments = capturedFiles.length
      ? selectComposerFiles([], capturedFiles, queryClient.getQueryData(queryKeys.assetLimits.all)).error
      : undefined;
    if (invalidAttachments) {
      setError(invalidAttachments);
      return;
    }
    const fileCapture = capturedFiles.length ? {
      key: createClientId(),
      count: capturedFiles.length,
      ...(snapshot?.pastedText ? { pastedTextIndex: snapshot.files.length } : {}),
    } : undefined;
    const openingText = request && "text" in request ? request.text : undefined;
    let current: ChatCreationAttempt = saved ?? {
      key: creationKey, ...(owner ? {owner} : {}),
      input: {
        label: "New Chat",
        defaultEngine: engineId as CreateProjectRequest["defaultEngine"],
        ...(!owner && runtime.model ? { defaultModel: runtime.model } : {}),
        ...(!owner && runtime.effort ? { defaultEffort: runtime.effort } : {}),
        ...(!owner && runtime.speed ? { defaultSpeed: runtime.speed } : {}),
        ...(folder ? { hostPath: folder } : {}),
      },
      ...(snapshot ? { draft: {
        ...(snapshot.text === openingText ? {} : { text: snapshot.text }),
        ...(snapshot.rawText.trim() === snapshot.text ? {} : { rawText: snapshot.rawText }),
        ownerId: snapshot.ownerId,
        ...(fileCapture ? { files: fileCapture } : {}),
      } } : {}),
      ...(request && ("text" in request
        ? { opening: { text: request.text, title: pickAgentName([]) } }
        : { continuation: request })),
    };
    if (captureRecoveryDraft && snapshot) {
      current = { ...current, draft: {
        text: snapshot.text,
        rawText: snapshot.rawText,
        ownerId: snapshot.ownerId,
        ...(fileCapture ? { files: fileCapture } : {}),
      } };
    }
    locked.current = true;
    setBusy(true);
    setError(undefined);
    setRejectedOpening(undefined);
    setRetryNeeded(true);
    let completed: ChatCreationAttempt | undefined;
    let persisted = Boolean(saved) && !captureRecoveryDraft;
    try {
      if (snapshot && current.draft) {
        current.draft.sourceRevision = await localDraft.captureRevision();
        current = await prepareCreationAttempt(current);
      }
      if (fileCapture) await chatCreationFiles("write", fileCapture.key, capturedFiles);
      const custodySaved = captureRecoveryDraft
        ? captureRetainedCreationDraft(captureRecoveryDraft, current)
        : ensureCreationAttemptPersisted(current);
      if (!custodySaved) {
        if (snapshot) await discardCreationCapture(current).catch(() => {});
        setRetryNeeded(Boolean(saved));
        setError("Browser storage is unavailable. Enable it so an unconfirmed Chat creation can be retried safely.");
        return;
      }
      persisted = true;
      const knownDestination = recovering && current.chat;
      const createdChat = knownDestination ? undefined : await submitCreationAttempt(current);
      const chat = createdChat ?? knownDestination!;
      // Refresh the original owner even if navigation or the receipt write fails.
      if (owner) void queryClient.invalidateQueries({ queryKey: ["branch-chats", owner.branchId] }).catch(() => {});
      // History/settings can revisit a committed key even after navigation.
      // Keep its exact original input and a completion receipt, not a new tuple.
      let journal:ChatCreationAttempt[];
      try { journal=readDurableChatAttempts(); }
      catch { if (mounted.current) setError("Chat was saved, but its local receipt could not be saved. The original request is retained."); return; }
      if (!mayRecordCreationReceipt(journal, current, chat)) {
        throw new Error("Destination receipt conflicts with saved information. The original evidence is retained.");
      }
      const receipt = createdChat ? withChatCreationReceipt(current, createdChat) : current;
      if (!saveCreationAttempts([...journal.filter(item => !sameCreationAttempt(item, current)), receipt])) {
        // The already-persisted original attempt remains safe for exact replay.
        if (mounted.current) setError("Chat was saved, but its local receipt could not be saved. Retry to open the same Chat.");
        return;
      }
      completed = receipt;
      if (recovering && mounted.current) setBrowserRecovery(receipt);
      if (completed.opening) await submitChatOpening(completed, chat);
      else if (completed.draft) completed = await moveCreationDraft(completed, chat);
      if (!owner) localDraft.markTransferred();
      open(chat, completed, Boolean(recovering));
      return true;
    } catch (failure) {
      const definite = current.origin !== "import_destination" && failure instanceof ApiRequestError && definitiveSubmissionStatus(failure.status, failure.message) &&
        !(failure.status === 409 && /reused|replay conflict|memory setup/iu.test(failure.message));
      const retired = !recovering && definite && !completed && !current.chat &&
        // On reload the captured copy may be the only copy of the files.
        (!current.draft?.files || Boolean(snapshot)) && retire(current);
      if ((retired && current.draft) || (snapshot && !persisted)) {
        await discardCreationCapture(current).catch(() => {});
      }
      if (mounted.current) {
        setRetryNeeded(!retired && persisted);
        let expired = false;
        if (completed?.opening) {
          try {
            const saved = readDurableChatAttempts().find(item => sameCreationAttempt(item, current));
            expired = saved?.opening?.attachmentsExpired === true;
            if (expired || (failure instanceof ApiRequestError && failure.status === 400)) setRejectedOpening(saved);
          } catch { /* Keep exact retry available if the receipt cannot be read. */ }
        }
        const next = !persisted ? "" : retired ? " Correct the settings and try again."
          : expired ? " Retry to upload the retained attachments again, or open the Chat with the draft."
          : completed?.opening ? " Retry the same opening message."
          : completed ? " The Chat is saved. Retry to continue the same action."
          : " Creation is unconfirmed. Retry to open the same Chat if it was created.";
        setError(`${failure instanceof Error ? failure.message : String(failure)}${next}`);
      }
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  useEffect(() => {
    if (!creationKey || !enginesLoaded || autoStarted.current) return;
    if (owner) {
      autoStarted.current = true;
      void create();
      return;
    }
    try {
      const saved = readDurableChatAttempts().find(item => item.key === creationKey && sameCreationOwner(item.owner, owner));
      if (saved?.continuation && "initialAction" in saved.continuation &&
          saved.continuation.initialAction === "browser" && !workspacePreferences.data) return;
      autoStarted.current = true;
      if (saved) {
        const input = saved.input;
        setFolder(input.hostPath);
        setRuntimeChoice({
          engineId: input.defaultEngine,
          selection: resolveRuntimeSelection(engines.find(engine => engine.id === input.defaultEngine), preferences, undefined, {
            model: input.defaultModel,
            effort: input.defaultEffort,
            speed: input.defaultSpeed,
          }),
        });
        void create(saved);
      }
    } catch { setError("Chat creation storage is unavailable or unreadable. Preserve browser data and recover the earlier request."); }
  }, [creationKey, enginesLoaded, engines, owner, workspacePreferences.data]);
  if (owner) return <Stack spacing={2} alignItems="center" sx={{ p: inline ? 1 : 2 }}>
    {error ? <>
      <Alert severity="error">{error}</Alert>
      <Stack direction="row" spacing={1}>
        <Button disabled={busy || !enginesLoaded} onClick={() => void create()}>Retry</Button>
        {onConfigureProvider && <Button disabled={busy} onClick={onConfigureProvider}>Provider Settings</Button>}
      </Stack>
    </> : <CircularProgress size={24} aria-label="Opening New Chat" />}
    {onCancel && <Button color="inherit" variant="text" disabled={busy} onClick={onCancel}>Back</Button>}
  </Stack>;

  const canCreate = Boolean(creationKey && enginesLoaded && engineIsAvailable(selectedEngine));
  const needsBrowserRecovery = browserOff && Boolean(browserRecovery);
  const actionsDisabled = busy || retryNeeded || needsBrowserRecovery || !canCreate || !localDraft.initial || localDraft.saving || Boolean(localDraft.error || localDraft.conflict || settingsError) || discarding;
  const closeFolder = () => setFolderAnchor(null);
  const recoverDraft = async (attempt: ChatCreationAttempt) => {
    if (!attempt.chat || locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      setRejectedOpening(undefined);
      if (attempt.draft) await keepChatOpeningAsDraft(attempt, attempt.chat);
      else {
        moveLocalDraft(attempt.chat, attempt.opening?.text);
        settleCreationDraft(attempt, attempt.chat);
      }
      localDraft.markTransferred();
      open(attempt.chat);
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const discardDraft = async () => {
    if (locked.current || retryNeeded) return;
    locked.current = true;
    setDiscarding(true);
    setDiscardError(undefined);
    try {
      if (readDurableChatAttempts().some(attempt => attempt.key === creationKey && sameCreationOwner(attempt.owner, owner))) {
        setDiscardError("A Chat creation request is already saved. Recover that request before clearing the draft.");
        return;
      }
      const cleared = await localDraft.clear();
      setShowDiscard(false);
      if (!cleared) return;
      setDraftIncarnation(value => value + 1);
      setError(undefined);
    } catch {
      setDiscardError("The New Chat draft could not be discarded. Retry to clear the saved draft.");
    } finally {
      locked.current = false;
      setDiscarding(false);
    }
  };
  return <Box sx={{
    height: "100%", minHeight: 0, minWidth: 0, display: "grid",
    gridTemplateRows: "auto minmax(0, 1fr) auto",
    "& > [data-workspace-header] h1.MuiTypography-h6": { fontSize: "1.25rem" },
    "& > [data-workspace-header] h1.MuiTypography-body2": { fontSize: "0.8125rem" },
  }}>
    <ConversationHeader activeView="main" actionsDisabled={actionsDisabled} showBrowserAction={browserAllowed}
      transcriptMarkdown={() => buildMarkdownTranscript("New Chat", [])}
      onAction={initialAction => void create(undefined, { initialAction })}
      setActiveView={view => {
        if (view !== "main" && !actionsDisabled) void create(undefined, { view });
      }} />
    <Box id="chat-workspace-main-panel" role="tabpanel" aria-labelledby="chat-workspace-main-tab" sx={{ minHeight: 0 }}>
      <ChatSurface layoutKey="new-chat" layout="project" label="Chat Messages">
        <Box sx={{ mb: 2 }}><EmptyChatMessage /></Box>
      </ChatSurface>
    </Box>
    <ChatComposerDock>
      <Stack spacing={0.5} alignItems="center" sx={{ mx: "auto", width: composerSurfaceWidth, mb: 0.5 }}>
        {needsBrowserRecovery && <Alert severity="info" sx={{ alignSelf: "stretch" }}
          action={<Button disabled={busy || !localDraft.initial || localDraft.saving || Boolean(localDraft.error || localDraft.conflict)}
            onClick={() => void create(undefined, undefined, true)}>
            {browserRecovery?.chat ? "Open Saved Chat" : "Recover Chat Without Browser"}
          </Button>}>
          {browserRecovery?.chat
            ? "This Chat was saved. Open it to continue your draft."
            : "The earlier Chat creation is unconfirmed. Recover the same request to continue your draft without Browser."}
        </Alert>}
        {error && <Alert severity="error" sx={{ alignSelf: "stretch" }}>{error}</Alert>}
        {localDraft.conflict && <Alert severity="warning" sx={{ alignSelf: "stretch" }}
          action={<Button disabled={localDraft.saving || Boolean(localDraft.error)} onClick={() => window.location.reload()}>Reload Draft</Button>}>
          {localDraft.conflict}
        </Alert>}
        {(localDraft.error || settingsError) && <Alert severity="error" sx={{ alignSelf: "stretch" }}
          action={<Button onClick={() => {
            localDraft.retry();
            if (settingsError) saveSettings({ runtime: runtimeChoice, folder });
          }}>Retry Saving Draft</Button>}>
          {localDraft.error ?? settingsError}
        </Alert>}
        {!retryNeeded && !needsBrowserRecovery && !localDraft.conflict && (localDraft.hasContent || localDraft.error) &&
          <Button size="small" color="inherit" disabled={busy || localDraft.saving || discarding}
            onClick={() => { setDiscardError(undefined); setShowDiscard(true); }}>Discard Draft</Button>}
        {enginesLoaded && !canCreate && onConfigureProvider &&
          <Button size="small" onClick={onConfigureProvider}>Provider Settings</Button>}
        {retryNeeded && !needsBrowserRecovery && <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap">
          <Button size="small" disabled={busy || !enginesLoaded} onClick={() => void create()}>Retry</Button>
          {rejectedOpening?.chat && <Button size="small" disabled={busy} onClick={() => void recoverDraft(rejectedOpening)}>
            Open Chat With Draft
          </Button>}
        </Stack>}
        <Button variant="text" size="small" color="inherit" startIcon={<FolderOutlinedIcon />}
          aria-label={`Choose working folder: ${folder ?? "Automatic working folder"}`}
          aria-haspopup="dialog" aria-expanded={Boolean(folderAnchor)}
          title={folder ?? "Automatic working folder"} disabled={busy || retryNeeded}
          sx={{ minWidth: 0, maxWidth: "100%", textTransform: "none" }}
          onClick={event => setFolderAnchor(event.currentTarget)}>
          <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {folder ?? "Automatic working folder"}
          </Box>
        </Button>
      </Stack>
      {!localDraft.initial && !localDraft.error && <CircularProgress size={20} aria-label="Restoring New Chat draft" />}
      {localDraft.initial && <Composer
        key={draftIncarnation}
        disabled={discarding || busy || retryNeeded || (needsBrowserRecovery && Boolean(browserRecovery?.draft))}
        localDraft={{
          ...localDraft.initial,
          onChange: localDraft.updateAttachments,
          onTextChange: localDraft.updateText,
        }}
        running={busy || retryNeeded}
        submissionDisabled={actionsDisabled}
        destinationMode="project-chat"
        enableVoiceDictation
        placeholder="Write a message…"
        draftStorageKey={draftKey}
        draftSnapshotRef={snapshotRef}
        controls={<ComposerRuntimeSelector
          engine={selectedEngineId ?? ""}
          engines={engines.map(engine => ({
            id: engine.id, label: engine.displayName,
            disabled: !engineIsAvailable(engine), detail: engineUnavailableReason(engine),
          }))}
          model={runtime.model} models={runtime.models}
          effort={runtime.effort} efforts={runtime.efforts}
          speed={runtime.speed} speeds={runtime.speeds}
          selectionKey={creationKey ?? "new-chat"}
          loading={!enginesLoaded} disabled={busy || retryNeeded}
          onEngineChange={chooseEngine}
          onReset={() => { if (selectedEngineId) chooseEngine(selectedEngineId); }}
          onModelChange={runtime.selectModel}
          onEffortChange={runtime.selectEffort}
          onSpeedChange={runtime.selectSpeed}
        />}
        onSend={async (text, _files, _ids, _owner, context) => {
          const opening = context?.newAgentRequested
            ? removeComposerDestinations(text, [NEW_AGENT_DESTINATION_HANDLE]).trim()
            : text;
          if (!await create(undefined, { text: opening })) throw new ComposerSubmissionReported("Your message is still here.");
        }}
      />}
    </ChatComposerDock>
    <ConfirmDialog open={showDiscard} title="Discard this New Chat draft?"
      confirmLabel="Discard Draft" pending={discarding} error={discardError}
      onConfirm={discardDraft} onCancel={() => setShowDiscard(false)}>
      <Typography>Remove the message, pasted text, and files from this draft.</Typography>
    </ConfirmDialog>
    <Popover open={Boolean(folderAnchor)} anchorEl={folderAnchor} onClose={closeFolder}
      anchorOrigin={{ vertical: "top", horizontal: "center" }} transformOrigin={{ vertical: "bottom", horizontal: "center" }}
      slotProps={{ paper: { role: "dialog", "aria-label": "Choose working folder", sx: { p: 1.5, width: 360, maxWidth: "calc(100vw - 32px)" } } }}>
      <Stack spacing={1} alignItems="flex-start">
        <Button size="small" onClick={() => { chooseFolder(); closeFolder(); }}>Use automatic folder</Button>
        {folders.isPending && <CircularProgress size={20} aria-label="Loading host folders" />}
        {folders.error && <Alert severity="error" action={<Button onClick={() => void folders.refetch()}>Retry</Button>}>{folders.error.message}</Alert>}
        {folders.data && <>
          <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>{folders.data.path}</Typography>
          <Stack direction="row" useFlexGap flexWrap="wrap">
            <Button onClick={() => { chooseFolder(folders.data.path); closeFolder(); }}>Use this folder</Button>
            {folders.data.parentPath && <Button color="inherit" variant="text" onClick={() => setBrowsePath(folders.data.parentPath)}>Parent folder</Button>}
          </Stack>
          <Stack sx={{ maxHeight: "min(240px, 34dvh)", overflow: "auto", width: "100%" }} alignItems="flex-start">
            {folders.data.folders.map(entry => <Button color="inherit" variant="text" key={entry.hostPath} sx={{ overflowWrap: "anywhere" }} onClick={() => setBrowsePath(entry.hostPath)}>{entry.name}</Button>)}
          </Stack>
        </>}
      </Stack>
    </Popover>
  </Box>;
}
