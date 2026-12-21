import { BrowserObservations } from "./browser/BrowserObservations";
import { ProjectBrowserDialog } from "./ProjectBrowserDialog";
import MoreHorizIcon from "@mui/icons-material/MoreHoriz";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import {
  Alert,
  Box,
  Button,
  DialogContent,
  IconButton,
  Menu,
  MenuItem,
  Stack,
  Typography,
} from "@mui/material";
import type { BrowserSessionDto } from "@ponderosa/core";
import { useMemo, useState } from "react";
import { BrowserViewport } from "./browser/BrowserViewport";
import { BrowserPageStrip } from "./browser/BrowserPageStrip";
import { BrowserArtifactUpload } from "./browser/BrowserArtifactUpload";
import { agentBrowserAdapter } from "./browser/browserAdapters";
import { useBrowserController } from "./browser/useBrowserController";
import { useBrowserSurfaceFocus } from "./browser/useBrowserSurfaceFocus";
import { FeatureErrorBoundary } from "./FeatureErrorBoundary";
import { PrimaryHeaderActionsOutlet } from "./PrimaryHeaderActions";

export function AgentBrowserDialog({
  projectId,
  conversationId,
  agentId,
  runId,
  agentTitle,
  backLabel = "Back to Agent",
  assistant = false,
  onClose,
}: {
  projectId: string;
  conversationId?: string;
  agentId: string;
  runId: string;
  agentTitle: string;
  backLabel?: string;
  assistant?: boolean;
  onClose(): void;
}): JSX.Element {
  const browserSurface = useBrowserSurfaceFocus(true, true);
  const adapter = useMemo(
    () => agentBrowserAdapter(projectId, agentId, runId),
    [agentId, projectId, runId],
  );
  const browser = useBrowserController<BrowserSessionDto>({ adapter, enabled: true, pollingEnabled: browserSurface.focused });
  const session = browser.session;
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [observationsOpen, setObservationsOpen] = useState(false);
  const ready = session?.status === "ready";
  const operator = session?.status === "ready" && session.controlOwner === "operator";
  const controlOwnerLabel = operator ? "You have control" : `${agentTitle} has control`;
  const profileLabel = session?.profileMode === "trusted"
    ? `Trusted · ${session.profileName ?? "Profile"}`
    : "Disposable";

  const unavailable = browser.missing || session?.status === "closed" || session?.status === "failed";
  const queryError = browser.queryError instanceof Error
    ? browser.queryError.message
    : browser.queryError
      ? String(browser.queryError)
      : undefined;

  if (browser.missing || session?.status === "closed") {
    return <ProjectBrowserDialog projectId={projectId} conversationId={conversationId}
      agent={{ id: agentId, runId }} open embedded backLabel={backLabel} assistant={assistant}
      workspaceControls={!assistant && <PrimaryHeaderActionsOutlet />} onClose={onClose} />;
  }
  return (
    <Box
      ref={browserSurface.root}
      tabIndex={-1}
      aria-labelledby="agent-browser-title"
      sx={{
        minHeight: 0,
        minWidth: 0,
        height: "100%",
        display: "grid",
        gridTemplateRows: "auto minmax(0, 1fr)",
        overflow: "hidden",
      }}
    >
      <FeatureErrorBoundary feature={`${agentTitle} browser`}>
        <Box>
          <Stack direction="row" gap={.5} alignItems="center" sx={{minWidth: 0, px: .5, borderBottom: 1, borderColor: "divider"}}>
            <IconButton aria-label={backLabel} onClick={onClose} sx={{width: 44, height: 44}}>
              <ArrowBackIcon fontSize="small" />
            </IconButton>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography id="agent-browser-title" variant="subtitle2" noWrap>{agentTitle}&apos;s Browser</Typography>
              <Typography component="div" role="status" variant="caption" color="text.secondary" noWrap title={ready ? `${controlOwnerLabel} · ${profileLabel}` : undefined}>
                {ready ? `${controlOwnerLabel} · ${profileLabel}` : session?.status === "opening"
                  ? session.queuePosition ? `Queued · position ${session.queuePosition}` : "Starting browser" : "Connecting"}
              </Typography>
            </Box>
            {!assistant && <PrimaryHeaderActionsOutlet />}
            {ready && !operator && <Button size="small" aria-pressed={browser.followAgent} onClick={() => browser.setFollowAgent(!browser.followAgent)}
              sx={{minWidth: 0, minHeight: 44, px: .5, lineHeight: 1.1, textTransform: "none"}}>
              {browser.followAgent ? "Stop following" : "Follow agent"}
            </Button>}
            {ready && <Button size="small" variant={operator ? "text" : "contained"} disabled={browser.control.isPending}
              onClick={() => browser.control.mutate({ owner: operator ? "agent" : "operator" })}
              sx={{minHeight: 44, minWidth: 0, px: .75, lineHeight: 1.1, textTransform: "none"}}>
              {operator ? "Return control" : "Take Control"}
            </Button>}
            <IconButton aria-label="Browser Options" onClick={event => setMenu(event.currentTarget)} sx={{width: 44, height: 44}}>
              <MoreHorizIcon fontSize="small" />
            </IconButton>
          </Stack>
          <Menu anchorEl={menu} open={Boolean(menu)} onClose={() => setMenu(null)}>
            <MenuItem onClick={() => {setMenu(null); setObservationsOpen(true);}}>Console &amp; Recording</MenuItem>
          </Menu>
          <BrowserObservations adapter={adapter} session={session} pageId={browser.viewedPageId}
            dialogOpen={observationsOpen} onDialogClose={() => setObservationsOpen(false)}
            busy={browser.inputPending || browser.navigate.isPending || browser.activatePage.isPending || browser.control.isPending}/>
        </Box>
        <DialogContent sx={{p: .5, display: "flex", flexDirection: "column", gap: .5, minHeight: 0, overflow: "hidden"}}>
          <BrowserPageStrip
            scrollTabs={assistant}
            pages={session?.pages ?? []}
            activePageId={browser.viewedPageId}
            agentPageId={!operator ? session?.activePageId : undefined}
            canManage={operator}
            busy={browser.inputPending || browser.activatePage.isPending || browser.closePage.isPending}
            onActivate={browser.viewPage}
            onNew={session?.capabilities?.multiPage ? () => browser.newPage.mutate() : undefined}
            onClose={(pageId) => browser.closePage.mutate(pageId)}
          />
          <Box sx={{ flex: 1, minHeight: 0, display: "grid", gridTemplateRows: "minmax(0, 1fr)" }}>
          <BrowserViewport
            adapter={adapter}
            session={session}
            viewedPageId={browser.viewedPageId}
            active
            pollingEnabled={browserSurface.focused}
            agentName={agentTitle}
            operatorControl={operator && !browser.inputError}
            sendInput={browser.sendInput}
            refreshFrame={browser.refreshFrame}
            accent="info.main"
            empty={queryError ? (
              <Alert severity="error">This Agent browser could not be loaded. {queryError}</Alert>
            ) : session?.status === "opening" ? (
              <Alert severity="info">
                {session.queueReason === "profile_in_use"
                  ? "This trusted profile is in use. The Agent will continue automatically when its FIFO lease is available."
                  : "This browser is queued for host capacity and will open automatically."}
              </Alert>
            ) : unavailable ? (
              <Alert severity="info">This Agent browser is no longer available.</Alert>
            ) : undefined}
          />
          </Box>
          {session?.capabilities?.fileUpload && session.pendingFileChooser ? (
            <BrowserArtifactUpload
            conversationId={session?.conversationId}
              projectId={projectId}
              disabled={browser.upload.isPending || browser.cancelFileChooser.isPending}
              pending={browser.upload.isPending || browser.cancelFileChooser.isPending}
              chooser={session?.pendingFileChooser}
              controlOwner={session?.controlOwner ?? "agent"}
              pageUrl={session?.url}
              onUpload={(artifactId, selector) => browser.upload.mutate({ artifactId, selector })}
              onCancel={() => browser.cancelFileChooser.mutate()}
            />
          ) : null}
          {browser.inputError ? <Alert severity="warning" action={<Button onClick={browser.resumeInput}>Continue</Button>}>{browser.inputError.message}</Alert> : null}
          {browser.error ? (
            <Alert severity="error">
              {browser.error instanceof Error ? browser.error.message : String(browser.error)}
            </Alert>
          ) : null}
        </DialogContent>
      </FeatureErrorBoundary>
    </Box>
  );
}
