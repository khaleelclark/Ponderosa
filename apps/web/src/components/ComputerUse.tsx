import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Paper, Stack, Switch, Typography, useMediaQuery } from "@mui/material";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { ComputerUseCursorState, ComputerUseInput, ComputerUseSession, ComputerUseStatus, MacDesktopPermission, MacDesktopPermissionStatus } from "@ponderosa/core";
import { productApiPath } from "../api/productScope";
import { requestJson } from "../api/real";
import { createBrowserInputQueue } from "../browserInputQueue";
import { decodeBrowserFrameSurface } from "../browserInteraction";
import { BrowserKeyboard } from "./browser/BrowserKeyboard";

const endpoint = "/api/computer-use";
const statusKey = ["computer-use"] as const;
const macPermissionKey = ["mac-desktop-permission"] as const;
const macPermissions = [
  { permission: "screenRecording", label: "Screen Recording", purpose: "Lets agents see supported app windows." },
  { permission: "accessibility", label: "Accessibility", purpose: "Lets agents click and type in supported apps." },
] as const;

function useComputerUseStatus() {
  return useQuery({
    queryKey: statusKey,
    queryFn: ({ signal }) => requestJson<ComputerUseStatus>(endpoint, { signal, cache: "no-store" }),
    retry: false,
    refetchInterval: 1_000,
  });
}

export function ComputerUseSettings({ managedBrowserOff = false }: { managedBrowserOff?: boolean }) {
  const status = useComputerUseStatus();
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: (body: { enabled: boolean; allowMacDesktop?: boolean }) => requestJson<ComputerUseStatus>(endpoint, {
      method: "PATCH", body: JSON.stringify(body),
    }),
    onSuccess: async next => {
      await client.cancelQueries({ queryKey: statusKey });
      client.setQueryData(statusKey, next);
    },
    onSettled: () => client.invalidateQueries({ queryKey: statusKey }),
  });
  const [open, setOpen] = useState(false);
  const enabled = status.data?.enabled === true;
  const macDesktop = status.data?.macDesktop;
  const checkMacPermission = enabled && macDesktop?.allowed === true;
  const permissionPath = `${endpoint}/mac-desktop/permission`;
  const requestPermission = useMutation({
    mutationFn: (permission: MacDesktopPermission) => requestJson<MacDesktopPermissionStatus>(permissionPath, {
      method: "POST", body: JSON.stringify({ permission }),
    }),
    onSettled: () => client.invalidateQueries({ queryKey: macPermissionKey }),
  });
  const permission = useQuery({
    queryKey: macPermissionKey,
    queryFn: ({ signal }) => requestJson<MacDesktopPermissionStatus>(permissionPath, { signal, cache: "no-store" }),
    enabled: checkMacPermission,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    refetchInterval: query => {
      const current = query.state.data;
      return requestPermission.isPending || (current?.code === "available" && current.screenRecording && current.accessibility)
        ? false : 3_000;
    },
    retry: false,
  });
  useEffect(() => {
    if (!checkMacPermission) return;
    // System Settings can take focus while the browser tab stays visible.
    const refreshPermission = () => void client.invalidateQueries({ queryKey: macPermissionKey }, { cancelRefetch: false });
    window.addEventListener("focus", refreshPermission);
    return () => window.removeEventListener("focus", refreshPermission);
  }, [checkMacPermission, client]);
  const permissionStatus = checkMacPermission && !permission.isError ? permission.data : undefined;
  const ready = permissionStatus?.code === "available" && permissionStatus.screenRecording && permissionStatus.accessibility;
  if (managedBrowserOff && status.data?.available !== true) return null;
  return <Paper component="section" variant="outlined" sx={{ p: 2.5 }}>
    <Typography variant="h6" component="h2">Computer Use</Typography>
    <FormControlLabel label="Allow Computer Use" control={<Switch checked={enabled}
      disabled={!status.data || change.isPending || (!enabled && !status.data.available)}
      onChange={(_, checked) => change.mutate({ enabled: checked })} />} />
    <Typography variant="body2" color="text.secondary">Agents with permission can use supported apps on this Engine. Turning this off stops the desktop.</Typography>
    {macDesktop && enabled ? <Stack spacing={1} alignItems="start" sx={{ my: 1 }}>
      <Typography variant="body2">Authorized agents can see and interact with supported Mac app windows while you use other apps.</Typography>
      <FormControlLabel label="Allow Mac Desktop Control" control={<Switch checked={macDesktop.allowed}
        disabled={change.isPending} onChange={(_, checked) => change.mutate({ enabled: true, allowMacDesktop: checked })} />} />
      {macDesktop.allowed && permission.isPending ? <Typography variant="body2" role="status">Checking macOS permissions…</Typography> : null}
      {permissionStatus?.code === "available" ? <>
        {macPermissions.map(({ permission, label, purpose }) => <Stack key={permission} spacing={0.5} alignItems="start">
          <Button disabled={permissionStatus[permission] || requestPermission.isPending}
            onClick={() => requestPermission.mutate(permission)}>Request {label}</Button>
          <Typography variant="body2" color="text.secondary">{purpose} {permissionStatus[permission] ? "Granted." : "Required."}</Typography>
        </Stack>)}
        {ready ? <Typography variant="body2" role="status">Mac Desktop is ready.</Typography> :
          <Typography variant="body2">If no macOS prompt appears, grant the permission for this Ponderosa app in System Settings → Privacy &amp; Security.</Typography>}
      </> : null}
      {permissionStatus?.code === "graphicalSession" ? <Typography variant="body2" role="status">Sign in to the Mac desktop to use Computer Use.</Typography> : null}
      {macDesktop.allowed && (permission.isError || permissionStatus?.code === "preflightFailed" || permissionStatus?.code === "helperUnavailable") ?
        <Alert severity="warning">Mac permission status is unavailable. Ponderosa will check again automatically.</Alert> : null}
      {macDesktop.allowed && !ready && requestPermission.error ? <Alert severity="error">{requestPermission.error.message}</Alert> : null}
    </Stack> : null}
    {status.data && !status.data.available ? <Alert severity="info">This Engine has no supported desktop driver.</Alert> : null}
    {status.isError ? <Alert severity="error">Computer Use status is unavailable. {status.error.message}</Alert> : null}
    {change.error ? <Alert severity="error">{change.error.message}</Alert> : null}
    {enabled ? <Button onClick={() => setOpen(true)}>Open Computer Use Viewer</Button> : null}
    {open ? <ComputerUseViewer managedBrowserOff={managedBrowserOff} onClose={() => setOpen(false)} /> : null}
  </Paper>;
}

const desktopKeys: Record<string, string> = {
  Backspace: "BackSpace", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  PageUp: "Page_Up", PageDown: "Page_Down", " ": "space",
};

function desktopInput(event: KeyboardEvent): ComputerUseInput | undefined {
  if (event.nativeEvent.isComposing) return;
  const { key, ctrlKey, altKey, metaKey, shiftKey } = event;
  if (key.length === 1 && !ctrlKey && !altKey && !metaKey) return { kind: "type", text: key };
  const target = desktopKeys[key] ?? key;
  if (!/^(?:[A-Za-z0-9]|Enter|Escape|Tab|space|BackSpace|Delete|Insert|Home|End|Page_Up|Page_Down|Left|Right|Up|Down|F(?:[1-9]|1[0-2]))$/u.test(target)) return;
  const modifiers = [ctrlKey && "Control", altKey && "Alt", metaKey && "Super", shiftKey && "Shift"].filter(Boolean);
  if (modifiers.length <= 3) return { kind: "key", key: [...modifiers, target].join("+") };
}

export function ComputerUseViewer({ onClose, managedBrowserOff = false }: { onClose(): void; managedBrowserOff?: boolean }) {
  const status = useComputerUseStatus();
  const client = useQueryClient();
  const phone = useMediaQuery("(max-width: 599px)");
  const [stopped, setStopped] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const stop = useMutation({
    mutationFn: (sessionId: string) => requestJson<ComputerUseStatus>(`${endpoint}/stop`, {
      method: "POST", body: JSON.stringify({ sessionId }),
    }),
    onSuccess: async next => {
      setStopped(true);
      await client.cancelQueries({ queryKey: statusKey });
      client.setQueryData(statusKey, next);
    },
    onSettled: () => client.invalidateQueries({ queryKey: statusKey }),
  });
  const foreground = useMutation({
    mutationFn: (approval: { sessionId: string; epoch: number }) => requestJson<ComputerUseStatus>(`${endpoint}/foreground`, {
      method: "POST", body: JSON.stringify(approval),
    }),
    onSettled: () => client.invalidateQueries({ queryKey: statusKey }),
  });
  const sessions = (status.data?.sessions ?? (status.data?.session ? [status.data.session] : []))
    .filter(session => !session.stopped && (!managedBrowserOff || session.app !== "browser"));
  const active = sessions.find(session => session.id === selectedId) ?? sessions[0];
  const epoch = active && "epoch" in active ? active.epoch : undefined;
  const approval = active?.awaitingForeground && typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0
    ? { sessionId: active.id, epoch }
    : undefined;
  return <Dialog open onClose={onClose} fullWidth fullScreen={phone} maxWidth="lg" aria-labelledby="computer-use-title">
    <DialogTitle id="computer-use-title">Computer Use Viewer</DialogTitle>
    {stop.error ? <Alert severity="error">{stop.error.message}</Alert> : null}
    {foreground.error ? <Alert severity="error">{foreground.error.message}</Alert> : null}
    {sessions.length > 1 ? <Box sx={{ px: 3, pb: 1 }}>
      <Stack component="label" spacing={0.5}>
        <Typography variant="body2">Desktop session</Typography>
        <Box component="select" value={active?.id} disabled={stop.isPending || foreground.isPending}
          onChange={event => {
            setSelectedId(event.currentTarget.value);
            foreground.reset();
            stop.reset();
          }} sx={{ maxWidth: "100%", font: "inherit" }}>
          {sessions.map(session => <option key={session.id} value={session.id}>
            {session.agentName} · {session.windowTitle || session.windowId || session.app}
          </option>)}
        </Box>
      </Stack>
    </Box> : null}
    {active ? <DesktopView key={JSON.stringify([active.id, active.windowId, active.width, active.height])} session={active}
      stopping={stop.isPending} approving={foreground.isPending}
      onApprove={approval && (() => foreground.mutate(approval))} onStop={() => stop.mutate(active.id)} onClose={onClose} /> : <>
      <DialogContent>
        {status.isError ? <Alert severity="error">{status.error.message}</Alert> : <Typography role="status">
          {stop.isPending ? "Stopping desktop…" : status.isPending ? "Loading desktop status…" :
            stopped || status.data?.session?.stopped ? "Desktop stopped." : status.data?.enabled ? "No Agent desktop is open." : "Computer Use is off."}
        </Typography>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close Viewer</Button></DialogActions>
    </>}
  </Dialog>;
}

function useMacCursor(sessionId: string, enabled: boolean, width: number, height: number) {
  const [view, setView] = useState<ComputerUseCursorState>();
  const streamEpoch = useRef<number>();
  useEffect(() => {
    streamEpoch.current = undefined;
    setView(undefined);
    if (!enabled) return;
    const url = productApiPath(`${endpoint}/cursor?sessionId=${encodeURIComponent(sessionId)}&stream=1`);
    const stream = new EventSource(url);
    let latestEpoch = -1;
    const clear = () => {
      streamEpoch.current = undefined;
      setView(undefined);
    };
    stream.onopen = clear;
    stream.onerror = clear;
    stream.addEventListener("cursor", event => {
      try {
        const { epoch, cursor } = JSON.parse(event.data) as ComputerUseCursorState;
        if (!Number.isSafeInteger(epoch) || epoch < 0) { clear(); return; }
        if (epoch < latestEpoch) return;
        latestEpoch = epoch;
        streamEpoch.current = epoch;
        if (cursor?.epoch === epoch && cursor.width === width && cursor.height === height &&
            Number.isFinite(cursor.x) && cursor.x >= 0 && cursor.x < width &&
            Number.isFinite(cursor.y) && cursor.y >= 0 && cursor.y < height) {
          setView({ epoch, cursor });
        } else setView({ epoch });
      } catch { clear(); }
    });
    return () => {
      streamEpoch.current = undefined;
      stream.close();
    };
  }, [sessionId, enabled, width, height]);
  return { view, streamEpoch };
}

function DesktopView({ session, stopping, approving, onApprove, onStop, onClose }: {
  session: ComputerUseSession; stopping: boolean; approving: boolean; onApprove?(): void; onStop(): void; onClose(): void;
}) {
  const { id, width, height } = session;
  const isMac = session.app === "desktop";
  const { view: macView, streamEpoch } = useMacCursor(id, isMac && !stopping, width, height);
  const canvas = useRef<HTMLCanvasElement>(null);
  const visibleRevision = useRef<number>();
  const inputRevision = useRef<number>();
  const inputGeneration = useRef(0);
  const [ready, setReady] = useState(false);
  const [paintedRevision, setPaintedRevision] = useState<number>();
  const [paintedEpoch, setPaintedEpoch] = useState<number>();
  const frameEpoch = useRef<number>();
  const frameProof = useRef<string>();
  const [frameError, setFrameError] = useState<string>();
  const [inputError, setInputError] = useState<string>();
  const queue = useMemo(() => createBrowserInputQueue<{ input: ComputerUseInput; revision?: number; viewerProof?: string }>({
    context: () => {
      if (visibleRevision.current === undefined) return;
      if (!isMac) return id;
      const epoch = streamEpoch.current;
      if (epoch !== undefined && epoch === frameEpoch.current) return `${id}:${epoch}`;
    },
    dispatch: async ({ input, revision, viewerProof }) => {
      inputGeneration.current++;
      try {
        const current = revision ?? inputRevision.current;
        if (current === undefined) throw new Error("The frame is unavailable.");
        const next = await requestJson<ComputerUseSession>(`${endpoint}/input`, {
          method: "POST", body: JSON.stringify({ sessionId: id, input, revision: current, viewerProof }),
        });
        inputRevision.current = Math.max(inputRevision.current ?? 0, next.revision);
      } catch (error) {
        inputGeneration.current++;
        visibleRevision.current = undefined;
        inputRevision.current = undefined;
        setReady(false);
        setInputError(error instanceof Error ? error.message : "Input could not be confirmed. Check the current desktop.");
        throw error;
      }
    },
    onError: error => setInputError(current => current ?? error.message),
  }), [id, isMac, streamEpoch]);
  useEffect(() => {
    queue.activate();
    return () => queue.dispose();
  }, [queue]);
  useEffect(() => {
    if (stopping) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const capture = async () => {
      const generation = inputGeneration.current;
      if (document.visibilityState === "visible") {
        try {
          const response = await fetch(productApiPath(`${endpoint}/frame?sessionId=${encodeURIComponent(id)}`), {
            signal: controller.signal, cache: "no-store",
          });
          const header = response.headers.get("x-ponderosa-frame-revision");
          const revision = Number(header);
          if (controller.signal.aborted) return;
          if (response.status === 409) {
            visibleRevision.current = undefined;
            setReady(false);
            return;
          }
          if (!response.ok || !header || !Number.isSafeInteger(revision) || revision < 0) throw new Error("The desktop preview is temporarily unavailable.");
          const frame = await decodeBrowserFrameSurface(await response.blob());
          try {
            if (controller.signal.aborted || generation !== inputGeneration.current || revision < (inputRevision.current ?? 0)) return;
            const context = canvas.current?.getContext("2d");
            if (!context || frame.width !== width || frame.height !== height) throw new Error("The desktop frame size changed.");
            context.drawImage(frame.source, 0, 0);
            visibleRevision.current = revision;
            inputRevision.current = revision;
            setPaintedRevision(revision);
            const epochHeader = response.headers.get("x-ponderosa-frame-epoch");
            const epoch = Number(epochHeader);
            frameEpoch.current = epochHeader && Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : undefined;
            frameProof.current = response.headers.get("x-ponderosa-frame-proof") ?? undefined;
            setPaintedEpoch(frameEpoch.current);
            setReady(true);
            setFrameError(undefined);
          } finally { frame.close(); }
        } catch (error) {
          if (!controller.signal.aborted && generation === inputGeneration.current) {
            visibleRevision.current = undefined;
            setReady(false);
            setFrameError(error instanceof Error ? error.message : "The desktop preview is unavailable.");
          }
        }
      }
    };
    const poll = async () => {
      await capture();
      if (!controller.signal.aborted) timer = setTimeout(poll, 400);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, width, height, stopping]);
  const currentFrame = !isMac || (paintedEpoch !== undefined && macView?.epoch === paintedEpoch);
  const interactive = ready && currentFrame && !inputError && !stopping && !approving;
  const send = (input: ComputerUseInput, revision?: number) => {
    if (interactive) queue.enqueue({ input, revision, viewerProof: isMac && "x" in input ? frameProof.current : undefined });
  };
  function point(element: HTMLCanvasElement, clientX: number, clientY: number) {
    if (!interactive) return;
    const box = element.getBoundingClientRect();
    const x = Math.floor((clientX - box.left) * width / box.width);
    const y = Math.floor((clientY - box.top) * height / box.height);
    if (x >= 0 && x < width && y >= 0 && y < height) return { x, y };
  }
  const cursor = isMac
    ? currentFrame && !stopping && !approving && !session.humanActive ? macView?.cursor : undefined
    : paintedRevision === session.revision ? session.cursor : undefined;
  return <>
    <DialogContent dividers>
      <Stack spacing={1}>
        <Typography role="status">
          {session.app === "desktop" ? "Mac Desktop" : session.app === "editor" ? "Editor" : "Browser"} · {session.agentName}
          {session.humanActive ? " · Operator active" : ""}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {session.mode === "foreground" ? "Foreground control" : session.mode === "background" ? "Background control" : "Separate desktop"}
          {session.windowTitle ? ` · ${session.windowTitle}` : ""}
        </Typography>
        {session.awaitingForeground ? <Alert severity="info">This Agent is waiting for permission to bring its Mac window to the foreground.</Alert> : null}
        <Box sx={{ display: "grid", justifyItems: "center" }}>
          <Box sx={{ position: "relative", width: `min(100%, ${width}px, ${65 * width / height}dvh)` }}>
            <Box component="canvas" ref={canvas} width={width} height={height}
              tabIndex={interactive ? 0 : -1} aria-label="Desktop screen. Focus to send keyboard input."
              sx={{ display: "block", width: "100%", height: "auto", bgcolor: "action.hover", touchAction: "manipulation" }}
              onClick={event => {
                const target = point(event.currentTarget, event.clientX, event.clientY);
                if (target) {
                  event.currentTarget.focus();
                  send({ kind: "click", ...target }, visibleRevision.current);
                }
              }}
              onKeyDown={event => {
                if (!interactive || event.key === "Tab" || event.key === "Escape") return;
                const input = desktopInput(event);
                if (input && (session.app !== "desktop" || input.kind === "type" ||
                    (input.kind === "key" && /^(?:Shift\+)?Enter$/u.test(input.key)))) {
                  event.preventDefault();
                  send(input);
                }
              }} />
            {cursor && ready ? <Box aria-label="Desktop cursor" sx={{
              position: "absolute", pointerEvents: "none", top: `${cursor.y / height * 100}%`, left: `${cursor.x / width * 100}%`,
              width: 14, height: 14, borderRadius: "50%", border: "2px solid white", boxShadow: "0 0 0 2px black", transform: "translate(-50%, -50%)",
            }} /> : null}
          </Box>
        </Box>
        {(!ready || !currentFrame) && !frameError && !stopping ? <Typography role="status">Waiting for a desktop frame…</Typography> : null}
        {frameError ? <Alert severity="warning">{frameError}</Alert> : null}
        {inputError ? <Alert severity="warning" action={<Button disabled={!ready || stopping} onClick={() => {
          queue.reset(); setInputError(undefined);
        }}>Resume Input</Button>}>{inputError}</Alert> : null}
      </Stack>
    </DialogContent>
    <DialogActions sx={{ flexWrap: "wrap", rowGap: 0.5 }}>
      <Box onKeyDown={event => { if (event.key === "Escape" && event.target instanceof HTMLTextAreaElement) event.stopPropagation(); }}>
      <BrowserKeyboard label="Desktop keyboard" disabled={!interactive} onKey={key => {
          if (session.app !== "desktop" || key === "Enter") send({ kind: "key", key: desktopKeys[key] ?? key });
        }}
        onText={value => {
          if (new TextEncoder().encode(value).length > 1024 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value)) {
            setInputError("Enter at most 1,024 bytes of plain text at a time.");
          } else send({ kind: "type", text: value });
        }} />
      </Box>
      {session.awaitingForeground ? <Button disabled={!onApprove || approving || stopping} onClick={() => {
        queue.reset();
        onApprove?.();
      }}>
        {approving ? "Allowing foreground control…" : "Allow Foreground Control"}
      </Button> : null}
      <Button onClick={onClose}>Close Viewer</Button>
      <Button color="error" variant="contained" disabled={stopping} onClick={() => {
        visibleRevision.current = undefined;
        inputRevision.current = undefined;
        queue.reset();
        setReady(false);
        onStop();
      }}>{stopping ? "Stopping…" : isMac ? "Take Over" : "Stop Desktop"}</Button>
    </DialogActions>
  </>;
}
