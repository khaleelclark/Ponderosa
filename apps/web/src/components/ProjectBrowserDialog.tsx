import { ComputerUseViewer } from "./ComputerUse";
import { BrowserObservations } from "./browser/BrowserObservations";
import CloseIcon from "@mui/icons-material/Close";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ArrowForwardIcon from "@mui/icons-material/ArrowForward";
import RefreshIcon from "@mui/icons-material/Refresh";
import MoreHorizIcon from "@mui/icons-material/MoreHoriz";
import { Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, IconButton, Menu, MenuItem, Select, Stack, TextField, Tooltip, Typography } from "@mui/material";
import { SAVED_BROWSER_SCOPE_ID, chatBrowserOwnerId, type ChromeBrowserGrantMode } from "@ponderosa/core";
import { BrowserWindow } from "./browser/BrowserWindow";
import { browserAddress } from "./browser/browserAddress";
import { LocalBrowserSetup } from "./browser/LocalBrowserSetup";
import { HostedManualBrowser } from "./browser/HostedManualBrowser";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { queryKeys } from "../queryKeys";
import { BrowserViewport } from "./browser/BrowserViewport";
import { BrowserPageStrip } from "./browser/BrowserPageStrip";
import { BrowserArtifactUpload } from "./browser/BrowserArtifactUpload";
import { projectBrowserAdapter, agentBrowserAdapter, type BrowserSession, type BrowserEndpointAdapter } from "./browser/browserAdapters";
import { useBrowserController } from "./browser/useBrowserController";
import { FeatureErrorBoundary } from "./FeatureErrorBoundary";
import { useBrowserSurfaceFocus } from "./browser/useBrowserSurfaceFocus";
import type { ProjectBrowserRequest } from "./ProjectBrowserContext";

export function ProjectBrowserDialog({ projectId, conversationId, agent, open, request, onRequestHandled, onClose, onDockWidth, embedded = false, assistant = false, backLabel, workspaceControls, windowOptions, workspaceLabel }: {
  projectId?: string;
  conversationId?: string;
  agent?: { id: string; runId: string };
  open: boolean;
  request?: ProjectBrowserRequest;
  onRequestHandled?(requestId: number): void;
  onClose(): void;
  onDockWidth?(width: number): void;
  embedded?: boolean;
  assistant?: boolean;
  backLabel?: string;
  workspaceControls?: React.ReactNode;
  workspaceLabel?: string;
  windowOptions?: import("./browser/BrowserWindow").BrowserWindowOptions;
}): JSX.Element {
  const browserSurface = useBrowserSurfaceFocus(open, true);
  const [desktopOpen, setDesktopOpen] = useState(false);
  const [view, setView] = useState<"chat" | "saved">("chat");
  const [watchedChrome, setWatchedChrome] = useState<string>();
  const [takeover, setTakeover] = useState<{ sessionId: string; agentId: string; runId: string; kind: "chat" | "saved"; browser?: ChromeBrowserGrantMode }>();
  const queryClient = useQueryClient();
  const agentIdentity = useQuery({
    queryKey: queryKeys.agents.detail(agent?.id, 1),
    queryFn: () => api.getAgent(agent!.id, 1),
    enabled: Boolean(open && projectId && agent && !conversationId),
  });
  const chatId = conversationId ?? (agentIdentity.data?.agent.projectId === projectId ? agentIdentity.data?.agent.conversationId : undefined);
  const chatOwnerId = chatId ? chatBrowserOwnerId(chatId) : undefined;
  const locationKey = ["agent-browser-location", chatOwnerId, agent?.id, agent?.runId];
  const agentLocation = useQuery({ queryKey: locationKey, queryFn: () => api.getAgentBrowserLocation(chatOwnerId!, agent!.id), enabled: Boolean(open && chatOwnerId && agent), refetchInterval: browserSurface.visible ? 2_000 : false, refetchOnMount: "always" });
  const reportedKind = agentLocation.data?.runId && agentLocation.data.runId !== agent?.runId ? "none" : agentLocation.data?.kind;
  const taken = takeover && agent?.id === takeover.agentId && agent.runId === takeover.runId ? takeover : undefined;
  const agentBrowserKind = reportedKind === "none" && taken ? taken.kind : reportedKind;
  const ownerId = agentBrowserKind === "saved" || (!agent && view === "saved") ? SAVED_BROWSER_SCOPE_ID : chatOwnerId;
  const [promoteOpen, setPromoteOpen] = useState(false);
  const saved = useQuery({ queryKey: ["saved-browser"], queryFn: () => api.getSavedBrowser(), enabled: Boolean(open && !agent) });
  const savedAccess = useQuery({ queryKey: ["saved-browser-access", chatOwnerId], queryFn: () => api.getSavedBrowserAccess(chatOwnerId!), enabled: Boolean(open && !agent && chatOwnerId && view === "saved"), refetchInterval: browserSurface.focused ? 3_000 : false });
  const adapter = useMemo<BrowserEndpointAdapter<BrowserSession>>(() => agent && agentBrowserKind === "run"
    ? agentBrowserAdapter(projectId ?? "", agent.id, agentLocation.data?.runId ?? agent.runId)
    : projectBrowserAdapter(ownerId ?? "", projectId), [ownerId, projectId, agent?.id, agent?.runId, agentBrowserKind, agentLocation.data?.runId]);
  const browser = useBrowserController<BrowserSession>({ adapter, enabled: Boolean(ownerId && open && (!agent || (agentBrowserKind && agentBrowserKind !== "none"))), pollingEnabled: browserSurface.focused });
  useEffect(() => {
    if (agent && open) void agentLocation.refetch();
  }, [open, agent?.id, agent?.runId, browser.session?.id, browser.session?.status, browser.session?.controlEpoch,
    browser.session && "controllerAgentId" in browser.session ? browser.session.controllerAgentId : undefined]);
  useEffect(() => {
    if (!open && agent) queryClient.removeQueries({ queryKey: locationKey, exact: true });
  }, [open, chatOwnerId, agent?.id, agent?.runId, queryClient]);
  const [address, setAddress] = useState("");
  const [addressError, setAddressError] = useState<string>();
  const [observationsOpen, setObservationsOpen] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [fastPreview, setFastPreview] = useState(true);
  const localPairing = useQuery({
    queryKey: ["local-browser-pairing", chatOwnerId],
    queryFn: () => api.getLocalBrowserPairing(chatOwnerId!),
    enabled: Boolean(open && !agent && chatOwnerId && view === "chat"),
  });
  const [localSetup, setLocalSetup] = useState<"chrome" | "isolated" | false>(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const connectionAttempts = useRef(new Set<string>());
  const [rememberSignIns, setRememberSignIns] = useState<boolean | undefined>(undefined);
  const [agentMenu, setAgentMenu] = useState<HTMLElement | null>(null);
  const [chromeChoice, setChromeChoice] = useState<ChromeBrowserGrantMode>();
  const [keyboardTarget, setKeyboardTarget] = useState<HTMLDivElement | null>(null);
  const preferences = useQuery({ queryKey: ["chat-browser-preferences", ownerId], queryFn: () => api.getChatBrowserPreferences(ownerId!), enabled: Boolean(ownerId && open && !agent) });
  useEffect(() => { setRememberSignIns(undefined); }, [chatOwnerId]);
  const handledRequest = useRef(0);
  const holdingSharedBrowser = taken && browser.session?.id === taken.sessionId && browser.session.controlOwner === "operator";
  const agentSharedBrowserChanged = Boolean(!holdingSharedBrowser && agent && (agentBrowserKind === "saved" || agentBrowserKind === "chat") &&
    browser.session?.status === "ready" && (!("controllerAgentId" in browser.session) || browser.session.controllerAgentId !== agent.id || browser.session.controllerRunId !== agent.runId));
  const session = agent && (!agentBrowserKind || agentBrowserKind === "none" || agentSharedBrowserChanged) ? undefined : browser.session;
  const failed = session?.status === "failed";
  const local = session?.location === "local";
  const wholeChrome = local && session.localActionUncertain !== undefined;
  const showingPine = ownerId === SAVED_BROWSER_SCOPE_ID;
  const grantMode = session && "browser" in session ? session.browser : undefined;
  const browserName = local ? "This Chrome" : showingPine ? "Browser on Pine" : agentBrowserKind === "run" ? "Agent Browser" : "Chat Browser";
  const watchedRun = agent ? JSON.stringify([agent.id, agent.runId]) : undefined;
  const watchingChrome = local && session?.status === "ready" && session.controlOwner === "agent";
  useEffect(() => {
    if (open && watchingChrome && watchedRun) setWatchedChrome(watchedRun);
  }, [open, watchingChrome, watchedRun]);
  const [reopenConfirm, setReopenConfirm] = useState(false);
  const manual = session?.status === "ready" && Boolean(session.manualControl && session.manualControl !== "automation");
  const nativeDisplay = Boolean(session?.status === "ready" && session.capabilities?.nativeDisplay);
  const operator = session?.status === "ready" && session.controlOwner === "operator" && !session.localPaused && !manual;
  const manualControl = useMutation({
    mutationFn: (action: "open" | "pause" | "resume" | "connect") => api.hostedBrowserControl(ownerId!, action, session?.id, session?.controlEpoch),
    onSettled: () => { void browser.query.refetch(); },
  });
  useEffect(() => {
    if (!open || agent || !session || localSetup || nativeDisplay) return;
    if (session.manualControl === "automation") connectionAttempts.current.delete(session.id);
    if (session.status !== "ready" || session.manualControl !== "manual" || session.privateSignIn || manualControl.isPending || connectionAttempts.current.has(session.id)) return;
    // One attempt per disconnection, not per poll. Chrome approval failures
    // remain in the usable native browser instead of creating a retry loop.
    connectionAttempts.current.add(session.id);
    manualControl.mutate("connect");
  }, [open, agent, localSetup, nativeDisplay, session?.id, session?.status, session?.manualControl, session?.privateSignIn, manualControl.isPending]);
  const openHosted = useMutation({
    mutationFn: () => api.openProjectBrowser(ownerId!, undefined, view === "saved" ? undefined : rememberSignIns),
    onSettled: () => { void browser.query.refetch(); },
  });
  const reopen = useMutation({
    mutationFn: () => api.openProjectBrowser(ownerId!),
    onSuccess: () => { setReopenConfirm(false); browser.resetMutations(); browser.resumeInput(); manualControl.reset(); handoff.reset(); openHosted.reset(); },
    onSettled: () => { void browser.query.refetch(); },
  });
  const handoff = useMutation({
    mutationFn: async ({ agentId, mode }: { agentId: string; mode?: ChromeBrowserGrantMode }) => {
      if (!session || !ownerId || !chatOwnerId) throw new Error("Open the browser in this Chat first.");
      if (!agent && (showingPine || mode === "chrome_with_pine_fallback")) await api.setSavedBrowserAccess(chatOwnerId, agentId, true);
      const connected = session.manualControl === "manual"
        ? await api.hostedBrowserControl(ownerId!, "resume", session.id, session.controlEpoch)
        : session;
      return api.setProjectBrowserControl(ownerId, { owner: "agent", agentId, controllerProjectId: chatOwnerId, currentOrNext: !agent, expectedControlEpoch: connected.controlEpoch, browser: mode });
    },
    onSettled: () => { void browser.query.refetch(); void savedAccess.refetch(); void queryClient.invalidateQueries({ queryKey: ["agent-browser-location", chatOwnerId] }); },
  });
  const revokeSavedAccess = useMutation({
    mutationFn: (agentId: string) => api.setSavedBrowserAccess(chatOwnerId!, agentId, false),
    onSettled: () => { void savedAccess.refetch(); void browser.query.refetch(); void queryClient.invalidateQueries({ queryKey: ["agent-browser-location", chatOwnerId] }); },
  });
  const agents = useQuery({ queryKey: ["browser-chat-agents", chatId], queryFn: () => api.listConversationMembers(chatId!), enabled: Boolean(chatId && open) });
  const controllingAgent = session?.controlOwner === "agent"
    ? ("controllerAgentTitle" in session ? session.controllerAgentTitle : undefined)
      ?? (agents.data ?? []).find(member => member.id === agent?.id)?.title
      ?? agentIdentity.data?.agent.title
    : undefined;
  const promote = useMutation({
    mutationFn: () => api.promoteBrowser(chatOwnerId!, session!.id, session!.controlEpoch),
    onSuccess: async () => { setPromoteOpen(false); await saved.refetch(); setView("saved"); void browser.query.refetch(); },
  });
  useEffect(() => {
    if (!open || !ownerId || !request || agentSharedBrowserChanged || request.requestId === handledRequest.current) return;
    handledRequest.current = request.requestId;
    onRequestHandled?.(request.requestId);
    if (request.url) browser.open.mutate(request.url);
  }, [open, ownerId, request?.requestId, view, agentSharedBrowserChanged]);
  const viewedPage = session?.pages.find(page => page.id === browser.viewedPageId);
  const viewedUrl = viewedPage?.url ?? session?.url;
  useEffect(() => { setAddress(viewedUrl === "about:blank" ? "" : viewedUrl ?? ""); }, [viewedUrl]);
  const navigate = () => {
    const value = address.trim();
    if (!value || !projectId) return;
    let url: string;
    try { url = browserAddress(value); setAddressError(undefined); } catch (error) { setAddressError((error as Error).message); return; }
    if (!session || session.status === "closed" || browser.missing) browser.open.mutate(url);
    else browser.navigate.mutate(url);
  };
  const content = (windowControls?: React.ReactNode) => <FeatureErrorBoundary feature="Browser">
    <Stack ref={browserSurface.root} tabIndex={-1} sx={{ height: "100%", minHeight: 0, minWidth: 0, overflow: "hidden" }}>
      {!chatOwnerId && !agent && view === "chat" ? <Alert severity="info">Choose a Chat from Browser workspaces to open its browser.</Alert> : null}
      <Stack data-browser-drag direction="row" alignItems="center" spacing={.25} sx={{ width: "100%", boxSizing: "border-box", px: .5, height: assistant ? 44 : 26, flexShrink: 0, borderBottom: 1, borderColor: "divider", userSelect: "none", "& .MuiIconButton-root": { p: .25 }, "& .MuiSvgIcon-root": { fontSize: 16 }, "& .MuiButton-root": { minWidth: 0, py: 0, px: .75, fontSize: 12, lineHeight: "24px" } }}>
        {assistant && <IconButton aria-label={backLabel} onClick={onClose} sx={{width:44,height:44,flexShrink:0}}><ArrowBackIcon/></IconButton>}
        {workspaceControls}
        {!agent ? <Select size="small" value={view} onChange={event => { setLocalSetup(false); setView(event.target.value as "chat" | "saved"); }} inputProps={{ "aria-label": "Browser To View" }} sx={{ minWidth: 70, maxWidth: 130, fontSize: 12, ".MuiSelect-select": { py: 0, pl: .5 }, ".MuiOutlinedInput-notchedOutline": { border: 0 } }}>
          <MenuItem value="chat">{local ? "This Chrome" : workspaceLabel ?? "This Chat"}</MenuItem>
          <MenuItem value="saved" disabled={!saved.data?.browser}>Browser on Pine</MenuItem>
        </Select> : <Typography id="project-browser-title" noWrap sx={{ fontWeight: 600, flex: 1,minWidth:0 }}>{browserName}</Typography>}
        {session?.status === "ready" ? (session.localPaused ? <Typography variant="caption">Paused</Typography> :
          !manual && !operator ? <Button color="inherit" variant="text" size="small" aria-label={assistant ? "Take Control" : "Use Myself"} disabled={browser.control.isPending} onClick={() => {
            browser.control.mutate({ owner: "operator" }, { onSuccess: next => {
              if (agent && (agentBrowserKind === "chat" || agentBrowserKind === "saved")) {
                setTakeover({ sessionId: next.id, agentId: agent.id, runId: agent.runId, kind: agentBrowserKind, browser: grantMode });
              }
            } });
          }}>Take Control</Button> :
          agent && (agentBrowserKind === "run" || holdingSharedBrowser) ? <Button color="inherit" variant="text" size="small"
            disabled={browser.control.isPending || handoff.isPending} onClick={() => {
              if (agentBrowserKind === "run") browser.control.mutate({ owner: "agent" });
              else handoff.mutate({ agentId: agent.id, mode: taken?.browser });
            }}>Return To Agent</Button> :
          !agent ? <Button color="inherit" variant="text" size="small" aria-label="Let Agent Work"
            disabled={session.manualControl === "connecting" || handoff.isPending} onClick={event => { setChromeChoice(undefined); setAgentMenu(event.currentTarget); }}>Agent</Button> : null) : null}
        <Box ref={setKeyboardTarget} sx={{ display: "flex", alignItems: "center", flexShrink: 0 }} />
        <Tooltip title="Browser Options"><IconButton size="small" aria-label="Browser Options" onClick={event => setMenu(event.currentTarget)}><MoreHorizIcon /></IconButton></Tooltip>
        {assistant && !operator && session?.status === "ready" && <Button size="small" aria-pressed={browser.followAgent}
          onClick={() => browser.setFollowAgent(!browser.followAgent)} sx={{lineHeight:1.1,textTransform:"none"}}>
          {browser.followAgent ? "Stop following" : "Follow agent"}
        </Button>}
        {windowControls}
        <Box sx={{ flexGrow: 1, minWidth: 0 }} />
        {!assistant && <Tooltip title={embedded && backLabel ? backLabel : "Close Panel (Keep Browser Running)"}><IconButton size="small"
          aria-label={embedded && backLabel ? backLabel : "Close Browser Panel"} onClick={onClose} sx={{ flexShrink: 0 }}>
          {embedded && backLabel ? <ArrowBackIcon /> : <CloseIcon />}
        </IconButton></Tooltip>}
      </Stack>
      {session && !localSetup ? <Typography role="status" variant="caption" noWrap sx={{ px: 1, py: .25 }}>
        {browserName}{session.status === "ready" && !session.localPaused ? ` · ${session.controlOwner === "operator" ? "You have control" : `${controllingAgent ?? "Agent"} has control`}` : ""}
        {session.status === "ready" && grantMode === "chrome_with_pine_fallback" ? " · Pine fallback allowed" : ""}
      </Typography> : null}
      {showingPine && watchedRun && watchedChrome === watchedRun && session?.controlOwner === "agent" && session.status === "ready" ?
        <Alert severity="info">This Run moved from Chrome to Pine. Check the Pine tabs before continuing.</Alert> : null}
      {open && desktopOpen ? <ComputerUseViewer onClose={() => setDesktopOpen(false)} /> : null}
      <Menu anchorEl={menu} open={Boolean(menu)} onClose={() => setMenu(null)}>
        {assistant && <MenuItem onClick={() => {setMenu(null); setObservationsOpen(true);}}>Console &amp; Recording</MenuItem>}
        {!agent && localPairing.data?.wholeChrome ? <MenuItem onClick={() => { setMenu(null); setView("chat"); setLocalSetup("chrome"); }}>Connect This Chrome</MenuItem> : null}
        <MenuItem onClick={() => { setMenu(null); setDesktopOpen(true); }}>Computer Use Viewer</MenuItem>
        {session?.manualControl ? <MenuItem disabled={manualControl.isPending || (!manual && !operator)} onClick={() => { setMenu(null); manualControl.mutate("pause"); }}>Browser Controls & Sign-In</MenuItem> : null}
        <MenuItem disabled>{session?.profileMode === "trusted" ? "Sign-Ins Remembered" : "Temporary Browsing"}</MenuItem>
        {!agent && view === "chat" && localPairing.data?.enabled && (!localPairing.data.wholeChrome || localPairing.data.desktop) ? <MenuItem onClick={() => { setMenu(null); setLocalSetup("isolated"); }}>{localPairing.data.desktop ? session?.location === "local" ? "Reconnect Local Browser" : "Open Locally" : "Pair Isolated Local Chrome"}</MenuItem> : null}
        <MenuItem onClick={() => { setMenu(null); setHelpOpen(true); }}>Browser Help</MenuItem>
        {session?.status === "ready" && session.location !== "local" ? <MenuItem onClick={() => { setFastPreview(current => !current); setMenu(null); }}>{fastPreview ? "Use Compatibility Preview" : "Use Faster Preview"}</MenuItem> : null}
        {session?.status === "ready" && operator ? <MenuItem onClick={() => { setMenu(null); browser.control.mutate({ owner: "operator" }); }}>Use Myself</MenuItem> : null}
        {!agent && view === "chat" ? <MenuItem disabled={!session || session.status !== "ready" || session.controlOwner !== "operator" || Boolean(saved.data?.browser)} onClick={() => { setMenu(null); setPromoteOpen(true); }}>Save Browser Across Chats…</MenuItem> : null}
        {!agent && session?.manualControl === "automation" ? <MenuItem disabled={manualControl.isPending} onClick={() => { setMenu(null); manualControl.mutate("pause"); }}>Sign In Privately (Disconnect Agent Access)</MenuItem> : null}
        {session?.nextRunAgentId ? <MenuItem onClick={() => { browser.control.mutate({ owner: "operator", nextRun: true }); setMenu(null); }}>Cancel Next-Run Access</MenuItem> : null}
        {view === "saved" ? (agents.data ?? []).filter(candidate => savedAccess.data?.agentIds.includes(candidate.id)).map(candidate => <MenuItem key={candidate.id} disabled={revokeSavedAccess.isPending} onClick={() => { setMenu(null); revokeSavedAccess.mutate(candidate.id); }}>Revoke {candidate.title}'s Saved-Browser Access</MenuItem>) : null}
        <MenuItem disabled={!session || Boolean(session.manualControl) || session.location === "local" || browser.reconnect.isPending || browser.inputPending} onClick={() => { if (window.confirm("Restart this browser? Unsaved page input may be lost.")) browser.reconnect.mutate(); setMenu(null); }}>Restart Browser…</MenuItem>
        <MenuItem disabled={!session || browser.close.isPending || browser.inputPending} onClick={() => { if (window.confirm(session?.location === "local" ? "Disconnect This Chrome? Your tabs will stay open in Chrome." : "End this browser session? Unsaved page input will be lost.")) browser.close.mutate(); setMenu(null); }}>{session?.location === "local" ? "Disconnect This Chrome" : "End Browser Session"}</MenuItem>
      </Menu>
      <Dialog open={helpOpen} onClose={() => setHelpOpen(false)} maxWidth="xs" fullWidth><DialogTitle>Browser Controls</DialogTitle><DialogContent><Stack spacing={1}><Typography>Agent access: choose an Agent</Typography><Typography>Closing the panel: tabs stay open</Typography>{session?.manualControl ? <Typography>Private sign-in: Agent access paused until Done signing in</Typography> : session ? <Typography>Native sign-in controls: Linux</Typography> : null}</Stack></DialogContent><DialogActions><Button onClick={() => setHelpOpen(false)}>Done</Button></DialogActions></Dialog>
      <Dialog open={promoteOpen} onClose={() => { if (!promote.isPending) setPromoteOpen(false); }} maxWidth="xs" fullWidth>
        <DialogTitle>Save This Browser Across Chats?</DialogTitle>
        <DialogContent><Stack spacing={1}><Typography>Saved tabs and sign-ins: available to all operators</Typography><Typography>Agent access: permission required</Typography><Typography>Remember sign-ins: must be enabled</Typography><Typography>{session?.capabilities?.retainedAcrossAppRestart ? "App restarts: tabs survive · browser or host shutdown: tabs close" : "App restarts: live tabs close · browser is not independently supervised"}</Typography></Stack>{promote.error ? <Alert severity="error" sx={{ mt: 1 }}>{promote.error.message}</Alert> : null}</DialogContent>
        <DialogActions><Button disabled={promote.isPending} onClick={() => setPromoteOpen(false)}>Cancel</Button><Button variant="contained" disabled={promote.isPending} onClick={() => promote.mutate()}>Save Browser</Button></DialogActions>
      </Dialog>
      <Menu anchorEl={agentMenu} open={Boolean(agentMenu)} onClose={() => setAgentMenu(null)}>
        {wholeChrome && !chromeChoice ? [
          <MenuItem key="chrome" onClick={() => setChromeChoice("chrome")}>This Chrome</MenuItem>,
          <MenuItem key="fallback" disabled={!saved.data?.browser} onClick={() => setChromeChoice("chrome_with_pine_fallback")}>This Chrome with Pine fallback</MenuItem>,
        ] : (agents.data ?? []).map(candidate => <MenuItem key={candidate.id} onClick={() => {
          setAgentMenu(null);
          handoff.mutate({ agentId: candidate.id, mode: wholeChrome ? chromeChoice : undefined });
        }}>{showingPine && !savedAccess.data?.agentIds.includes(candidate.id)
          ? `Allow ${candidate.title} to Use Pine Until Revoked`
          : `Give Control to ${candidate.title}`}</MenuItem>)}
        {chromeChoice === "chrome_with_pine_fallback" ? <Typography role="status" variant="caption" component="li" sx={{ px: 2, maxWidth: 300, whiteSpace: "normal" }}>
          Grants Pine access until revoked. This Run can move to Pine if Chrome goes offline and its last action is confirmed.
        </Typography> : null}
        {(!wholeChrome || chromeChoice) && !agents.data?.length ? <MenuItem disabled>No Agents In This Chat</MenuItem> : null}
      </Menu>
      {localSetup && projectId ? <LocalBrowserSetup projectId={chatOwnerId!} desktop={localSetup === "isolated" ? localPairing.data?.desktop : undefined} wholeChrome={localSetup === "chrome"} session={session} onClose={() => setLocalSetup(false)} onConnected={() => { setLocalSetup(false); void browser.query.refetch(); }} /> : null}
      {!failed && manualControl.error ? <Alert severity="error" action={nativeDisplay || session?.privateSignIn
        ? <Button onClick={() => { manualControl.reset(); void browser.query.refetch(); }}>Refresh State</Button>
        : <Button onClick={() => manualControl.mutate("resume")}>Retry Connection</Button>} onClose={() => manualControl.reset()}>{manualControl.error.message}</Alert> : null}
      {!failed && handoff.error ? <Alert severity="error" onClose={() => handoff.reset()}>{handoff.error.message}</Alert> : null}
      {revokeSavedAccess.error ? <Alert severity="error" onClose={() => revokeSavedAccess.reset()}>{revokeSavedAccess.error.message}</Alert> : null}
      {view === "saved" && savedAccess.error ? <Alert severity="warning" action={<Button onClick={() => void savedAccess.refetch()}>Retry</Button>}>Saved-browser permissions could not be loaded.</Alert> : null}
      {!failed && openHosted.error ? <Alert severity="error">{openHosted.error.message}</Alert> : null}
      {addressError ? <Alert severity="warning" onClose={() => setAddressError(undefined)}>{addressError}</Alert> : null}
      {failed && local && !localSetup ? <Alert severity="warning" action={!agent && localPairing.data?.wholeChrome
        ? <Button onClick={() => setLocalSetup("chrome")}>Connect This Chrome</Button> : undefined}>
        {session.localDisconnectReason === "stopped" ? "Chrome sharing stopped." : "This Chrome is offline."}
        {session.localActionUncertain ? " Check the last Chrome action before continuing." : session.localFallbackEligible
          ? " An eligible Run with Pine fallback and Pine access can move to Pine." : " Check Chrome before resuming Agent work."}
      </Alert> : null}
      {failed && !local ? <Alert severity="warning" action={!agent && session.location !== "local" ? <Button onClick={() => { reopen.reset(); setReopenConfirm(true); }}>{view === "saved" ? "Reopen Saved Browser" : "Reopen Browser"}</Button> : undefined}>Browser or display unavailable · no replacement opened · unsaved forms may be lost</Alert> : null}
      <Dialog open={reopenConfirm} onClose={() => { if (!reopen.isPending) setReopenConfirm(false); }} maxWidth="xs" fullWidth>
        <DialogTitle>{view === "saved" ? "Reopen Saved Browser?" : "Reopen Browser?"}</DialogTitle>
        <DialogContent><Stack spacing={1}><Typography>Failed session: replaced</Typography><Typography>Remaining browser window: closed</Typography><Typography>Existing sign-in profile: reused when available · sites may require sign-in again</Typography><Typography>Unsaved forms and open tabs: may not return</Typography></Stack>{reopen.error ? <Alert severity="error" sx={{ mt: 1 }}>{reopen.error.message}</Alert> : null}</DialogContent>
        <DialogActions><Button disabled={reopen.isPending} onClick={() => setReopenConfirm(false)}>Cancel</Button><Button variant="contained" disabled={reopen.isPending} onClick={() => reopen.mutate()}>{reopen.isPending ? "Reopening…" : "Reopen"}</Button></DialogActions>
      </Dialog>
      {view === "saved" && !agent && savedAccess.data?.agentIds.length ? <Typography role="status" variant="caption" sx={{ px: 1.5, py: .5 }}>Saved-browser access: {savedAccess.data.agentIds.map(id => (agents.data ?? []).find(item => item.id === id)?.title ?? "an agent").join(", ")}. Access survives Runs until revoked.</Typography> : null}
      {session?.nextRunAgentId ? <Typography role="status" variant="caption" sx={{ px: 1.5, py: .5 }}>Ready for {(agents.data ?? []).find(item => item.id === session.nextRunAgentId)?.title ?? "the selected agent"}’s next run only.</Typography> : null}
      {manual && projectId && session && !localSetup ? <>
        {manual && !manualControl.error && !handoff.error ? <Stack direction="row" alignItems="center" sx={{ px: 1, minHeight: 32 }}><Typography role="status" variant="caption" sx={{ flex: 1 }}>{session.manualControl === "connecting" ? "Approve the connection if Chrome asks." : session.privateSignIn ? "Private sign-in · agent access disconnected" : "Chrome is not connected for agent use. Your tabs remain open."}</Typography>{session.manualControl === "connecting" ? <Button size="small" onClick={() => manualControl.mutate("pause")}>Cancel</Button> : <Button variant="contained" size="small" disabled={manualControl.isPending} onClick={() => manualControl.mutate("resume")}>{session.privateSignIn ? "Done Signing In" : "Connect For Agent"}</Button>}</Stack> : null}
        <HostedManualBrowser projectId={ownerId!} sessionId={session.id} epoch={session.controlEpoch} responsive={nativeDisplay} readOnly={session.controlOwner !== "operator"} connectionSetup={manual} keyboardTarget={keyboardTarget} />
      </> : null}
      {session?.status === "ready" && session.localPaused && !localSetup ? <Alert severity="info" sx={{ m: 2 }}>Chrome sharing is paused. Choose <strong>Resume sharing</strong> in the Chrome Sharing extension to restore access.</Alert> : null}
      {agent && (agentIdentity.isError || agentLocation.isError) ? <Alert severity="error">This Agent’s browser location could not be loaded.</Alert> : null}
      {agent && !agentBrowserKind && !agentIdentity.isError && !agentLocation.isError ? <Typography role="status" sx={{ m: 2 }}>Finding this agent's browser…</Typography> : null}
      {agent && agentBrowserKind === "none" ? <Alert severity="info" sx={{ m: 2 }}>No browser open · next Run can open a temporary browser · saved browser access requires permission</Alert> : null}
      {agentSharedBrowserChanged ? <Alert severity="info" sx={{ m: 2 }}>Agent no longer controls this browser · locating its current browser…</Alert> : null}
      <Stack sx={{ flex: 1, minHeight: 0, display: (agent && (!agentBrowserKind || agentBrowserKind === "none" || agentSharedBrowserChanged)) || failed || localSetup || session?.localPaused || manual ? "none" : "flex" }}>
      <Box sx={{ px: 1, pt: .75 }}><BrowserPageStrip scrollTabs={assistant} pages={manual ? [] : session?.pages ?? []} activePageId={browser.viewedPageId} agentPageId={!operator ? session?.activePageId : undefined} loadingPageId={browser.navigate.isPending ? browser.viewedPageId : undefined} canManage={operator} busy={browser.inputPending || browser.navigate.isPending || browser.activatePage.isPending || browser.closePage.isPending || browser.newPage.isPending} onActivate={browser.viewPage} onClose={id => browser.closePage.mutate(id)} onNew={session?.capabilities?.multiPage ? () => browser.newPage.mutate() : undefined} /></Box>
      {!assistant && !operator && session?.status === "ready" ? <Button size="small" aria-pressed={browser.followAgent} onClick={() => browser.setFollowAgent(!browser.followAgent)} sx={{ alignSelf: "flex-start", mx: 1 }}>{browser.followAgent ? "Stop Following" : "Follow Agent"}</Button> : null}
      <Stack component="form" direction="row" spacing={.25} sx={{ px: .5, py: .25, alignItems: "center", "& .MuiIconButton-root": { p: .5 }, "& .MuiSvgIcon-root": { fontSize: 16 }, "& input": { py: .5, px: 1, fontSize: 12 } }} onSubmit={event => { event.preventDefault(); navigate(); }}>
        <Tooltip title="Back"><span><IconButton aria-label="Browser Back" disabled={!operator || Boolean(browser.inputError)} onClick={() => browser.sendInput({ kind: "key", key: "BrowserBack" })}><ArrowBackIcon /></IconButton></span></Tooltip>
        <Tooltip title="Forward"><span><IconButton aria-label="Browser Forward" disabled={!operator || Boolean(browser.inputError)} onClick={() => browser.sendInput({ kind: "key", key: "BrowserForward" })}><ArrowForwardIcon /></IconButton></span></Tooltip>
        <Tooltip title="Reload Page"><span><IconButton aria-label="Reload Page" disabled={!operator || Boolean(browser.inputError)} onClick={() => browser.sendInput({ kind: "key", key: "BrowserRefresh" })}><RefreshIcon /></IconButton></span></Tooltip>
        <TextField size="small" fullWidth placeholder="Search or enter a URL" inputProps={{ "aria-label": "Website Address", autoCapitalize: "none", spellCheck: false }} value={manual ? "" : address} onChange={event => setAddress(event.target.value)} onFocus={event => event.target.select()} disabled={manual || session?.controlOwner === "agent"} />
      </Stack>
      <BrowserObservations adapter={adapter} session={session} pageId={browser.viewedPageId} dialogOpen={assistant ? observationsOpen : undefined} onDialogClose={assistant ? () => setObservationsOpen(false) : undefined} busy={!open || manual || failed || Boolean(localSetup) || browser.inputPending || browser.navigate.isPending || browser.activatePage.isPending || browser.control.isPending}/>
      <Box sx={{ flex: 1, minHeight: 0, overflow: "auto", display: "grid" }}>
        <BrowserViewport adapter={adapter} session={manual || failed ? undefined : session} viewedPageId={browser.viewedPageId} active={open && !failed && !localSetup && !session?.localPaused && !manual} pollingEnabled={browserSurface.focused || (browserSurface.visible && browser.followAgent && session?.controlOwner === "agent")} agentName={controllingAgent} operatorControl={operator && !browser.inputError} sendInput={browser.sendInput} refreshFrame={browser.refreshFrame} preferBinary={fastPreview} accent="divider" keyboardTarget={keyboardTarget} empty={browser.queryError ? <Alert severity="error">Browser could not be loaded. <Button onClick={() => void browser.query.refetch()}>Retry</Button></Alert> : <Stack alignItems="center" spacing={1}><Typography color="text.secondary">{view === "saved" ? "Saved browser profile · previous unsaved tabs are not restored" : "Open a website to get started."}</Typography>{!agent && view === "chat" ? <FormControlLabel control={<Checkbox checked={rememberSignIns ?? preferences.data?.rememberSignIns ?? false} onChange={(_, checked) => setRememberSignIns(checked)} />} label="Remember Sign-Ins In This Chat" /> : null}{!agent && view === "chat" && localPairing.data?.wholeChrome ? <Button onClick={() => setLocalSetup("chrome")}>Connect This Chrome</Button> : null}<Button disabled={!ownerId || openHosted.isPending || (!agent && preferences.isPending)} onClick={() => agent ? browser.open.mutate(undefined) : openHosted.mutate()}>{showingPine ? "Open Browser on Pine" : "Open Chat Browser"}</Button></Stack>} />
      </Box>
      {session?.pendingFileChooser && projectId ? <Box sx={{ p: 1 }}>{view === "saved" && !agent ? <Alert severity="info" action={operator ? <Button onClick={() => browser.cancelFileChooser.mutate()}>Cancel Upload</Button> : undefined}>Saved-browser uploads currently require an explicitly authorized agent using files from its chat.</Alert> : <BrowserArtifactUpload projectId={projectId} conversationId={chatId} disabled={browser.upload.isPending} pending={browser.upload.isPending} chooser={session.pendingFileChooser} controlOwner={session.controlOwner} pageUrl={session.url} onUpload={artifactId => browser.upload.mutate({ artifactId })} onCancel={() => browser.cancelFileChooser.mutate()} />}</Box> : null}
      {browser.inputError ? <Alert severity="warning" action={<Button onClick={browser.resumeInput}>Continue</Button>}>{browser.inputError.message}</Alert> : null}
      {browser.error ? <Alert severity="error">{String(browser.error instanceof Error ? browser.error.message : browser.error)}</Alert> : null}
      </Stack>
    </Stack>
  </FeatureErrorBoundary>;
  if (embedded) return <Box sx={{ height: "100%", minHeight: 0 }}>{content()}</Box>;
  return open ? <BrowserWindow {...windowOptions} onClose={onClose} onDockWidth={onDockWidth}>{content}</BrowserWindow> : <></>;
}
