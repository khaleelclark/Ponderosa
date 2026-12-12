import { Alert, Box, Button, Stack, TextField, Typography } from "@mui/material";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../../api";
import type { LocalBrowserConnectionDto } from "@ponderosa/core";
import type { BrowserSession } from "./browserAdapters";

export function LocalBrowserSetup({ projectId, session, onConnected, onClose }: {
  projectId: string; session?: BrowserSession; onConnected(): void; onClose(): void;
}): JSX.Element {
  const connections = useQuery({ queryKey: ["local-browser", projectId], queryFn: () => api.listLocalBrowsers(projectId), refetchInterval: 2000 });
  const pair = useMutation({ mutationFn: () => api.pairLocalBrowser(projectId) });
  const connect = useMutation({ mutationFn: async (connection: LocalBrowserConnectionDto) => {
    const freshConnections = await api.listLocalBrowsers(projectId);
    const candidate = freshConnections.find(item => item.id === connection.id);
    if (!candidate?.connected || !candidate.shareAllWindows || candidate.claimed || candidate.paused) {
      throw new Error("Enable sharing in Chrome before connecting.");
    }
    if (session && session.status !== "closed" && session.status !== "failed") {
      if (session.controlOwner !== "operator") throw new Error("Take control before switching browsers.");
      if (!window.confirm("End the current Chat browser and connect This Chrome? Unsaved input in the Chat browser may be lost.")) return false;
      await api.closeProjectBrowser(projectId);
    }
    await api.connectLocalBrowser(projectId, connection.id); return true;
  }, onSuccess: connected => { if (connected) onConnected(); } });
  const error = pair.error ?? connect.error ?? connections.error;
  return <Box sx={{ p: 2, overflow: "auto" }}><Stack spacing={1.5}>
    <Typography variant="h6">Connect This Chrome</Typography>
    <Typography variant="body2">Use the Ponderosa Chrome Sharing extension (0.5.0).</Typography>
    <TextField size="small" label="Ponderosa Address" value={window.location.origin} inputProps={{ readOnly: true }} />
    {pair.data ? <><TextField size="small" label="Pairing Code — Valid For 5 Minutes" value={pair.data.code} inputProps={{ readOnly: true }} onFocus={event => event.target.select()} /><Typography variant="caption">Enter this code in Chrome Sharing, choose Pair with Ponderosa, and turn on Share all Chrome windows.</Typography></> : null}
    <Button disabled={pair.isPending} onClick={() => pair.mutate()}>{pair.data ? "Create A New Code" : "Create Pairing Code"}</Button>
    {(connections.data ?? []).filter(item => item.instanceId && item.connected && !item.claimed).map(item =>
      <Button key={item.id} variant="contained" disabled={connect.isPending || item.paused || !item.shareAllWindows} onClick={() => connect.mutate(item)}>
        {item.shareAllWindows && !item.paused ? "Use This Chrome" : "Enable Sharing In Chrome"}
      </Button>
    )}
    {error ? <Alert severity="error">{error instanceof Error ? error.message : "Connection failed"}</Alert> : null}
    <Button color="inherit" variant="text" onClick={onClose}>Back To Browser</Button>
  </Stack></Box>;
}
