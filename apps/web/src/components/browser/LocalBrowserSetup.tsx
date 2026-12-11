import { Alert, Box, Button, Stack, TextField, Typography } from "@mui/material";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api } from "../../api";
import type { BrowserSession } from "./browserAdapters";

export function LocalBrowserSetup({ projectId, desktop, wholeChrome, session, onConnected, onClose }: {
  projectId: string; desktop?: "macos"; wholeChrome?: boolean; session?: BrowserSession; onConnected(): void; onClose(): void;
}): JSX.Element {
  const connections = useQuery({ queryKey: ["local-browser", projectId], queryFn: () => api.listLocalBrowsers(projectId), refetchInterval: 2000 });
  const pair = useMutation({
    mutationFn: async () => {
      if (desktop && session && session.status !== "closed" && session.status !== "failed") {
        if (session.controlOwner !== "operator") throw new Error("Take control before switching browsers.");
        if (session.location !== "local" && !window.confirm("Switch to your local browser? Unsaved hosted page input may be lost.")) return;
        await api.closeProjectBrowser(projectId);
      }
      return api.pairLocalBrowser(projectId, wholeChrome ? "chrome" : undefined);
    },
    onSuccess: value => {
      if (value?.launchUrl?.startsWith("ponderosa-local://pair?")) window.location.assign(value.launchUrl);
    },
  });
  const connect = useMutation({ mutationFn: async (id: string) => {
    if (wholeChrome) {
      const candidate = (await api.listLocalBrowsers(projectId)).find(item => item.id === id);
      if (!candidate?.instanceId || !candidate.connected || !candidate.shareAllWindows || candidate.claimed || candidate.paused) {
        throw new Error("Enable sharing in Chrome before connecting.");
      }
    }
    if (!desktop && session && session.status !== "closed" && session.status !== "failed") {
      if (session.controlOwner !== "operator") throw new Error("Take control before switching browsers.");
      if (!window.confirm("End the current browser connection and use your local window? Unsaved hosted page input may be lost. Your local tabs will stay open.")) return false;
      await api.closeProjectBrowser(projectId);
    }
    await api.connectLocalBrowser(projectId, id); return true;
  }, onSuccess: connected => { if (connected) onConnected(); } });
  const launch = pair.data;
  const matchingConnection = desktop && launch?.launchId && connections.data?.find(item =>
    item.connected && !item.claimed && item.launchId === launch.launchId);
  const connected = useRef<string>();
  const connectWindow = connect.mutate;
  useEffect(() => {
    if (!matchingConnection || matchingConnection.id === connected.current) return;
    connected.current = matchingConnection.id;
    connectWindow(matchingConnection.id);
  }, [matchingConnection, connectWindow]);
  const error = pair.error ?? connect.error ?? connections.error;
  return <Box sx={{ p: 2, overflow: "auto" }}><Stack spacing={1.5}>
    <Typography variant="h6">{wholeChrome ? "Connect This Chrome" : desktop && session?.location === "local" ? "Reconnect Local Browser" : desktop ? "Open Locally" : "Connect Your Browser"}</Typography>
    {desktop ? <>
      <Typography variant="body2">{launch ? "Waiting for you to approve the connection in Chrome." : "Open the installed Ponderosa helper for this Chat."}</Typography>
      <Button variant="contained" disabled={pair.isPending || connect.isPending} onClick={() => pair.mutate()}>{session?.location === "local" ? "Reconnect" : "Open Locally"}</Button>
      {launch?.launchUrl?.startsWith("ponderosa-local://pair?") ? <Button component="a" href={launch.launchUrl}>Launch Helper Again</Button> : null}
      {connect.error && matchingConnection ? <Button onClick={() => connect.mutate(matchingConnection.id)}>Retry Attaching Window</Button> : null}
    </> : <>
    <Typography variant="body2">{wholeChrome ? "Pair with the Chrome Sharing extension, then turn on Share all Chrome windows." : "Open Chrome with the Ponderosa local launcher and load the Ponderosa extension in that profile."}</Typography>
    <TextField size="small" label="Ponderosa Address" value={window.location.origin} inputProps={{ readOnly: true }} />
    {pair.data ? <><TextField size="small" label="Pairing Code — Valid For 5 Minutes" value={pair.data.code} inputProps={{ readOnly: true }} onFocus={event => event.target.select()} /><Typography variant="caption">Paste this code in the extension, then choose Connect this window.</Typography></> : null}
    <Button disabled={pair.isPending} onClick={() => pair.mutate()}>{pair.data ? "Create A New Code" : "Create Pairing Code"}</Button>
    {(connections.data ?? []).filter(item => item.connected && !item.claimed && Boolean(item.instanceId) === Boolean(wholeChrome)).map(item =>
      <Button key={item.id} variant="contained" disabled={connect.isPending || (wholeChrome && (!item.shareAllWindows || item.paused))} onClick={() => connect.mutate(item.id)}>
        {wholeChrome ? item.shareAllWindows && !item.paused ? "Use This Chrome" : "Enable Sharing In Chrome" : `Use Window: ${item.title || "Connected Browser"}`}
      </Button>)}
    </>}
    {error ? <Alert severity="error">{error instanceof Error ? error.message : "Connection failed"}</Alert> : null}
    <Button color="inherit" variant="text" onClick={onClose}>Back To Browser</Button>
  </Stack></Box>;
}
