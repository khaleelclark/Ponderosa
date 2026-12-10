import { BrowserObservations } from "./browser/BrowserObservations";
import { ProjectBrowserDialog } from "./ProjectBrowserDialog";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import {
  Alert,
  Box,
  Button,
  Chip,
  DialogContent,
  DialogTitle,
  IconButton,
  Stack,
  Tooltip,
  Typography,
} from "@mui/material";
import type { BrowserSessionDto } from "@ponderosa/core";
import { useMemo } from "react";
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
  onClose,
}: {
  projectId: string;
  conversationId?: string;
  agentId: string;
  runId: string;
  agentTitle: string;
  backLabel?: string;
  onClose(): void;
}): JSX.Element {
  const browserSurface = useBrowserSurfaceFocus(true, true);
  const adapter = useMemo(
    () => agentBrowserAdapter(projectId, agentId, runId),
    [agentId, projectId, runId],
  );
  const browser = useBrowserController<BrowserSessionDto>({ adapter, enabled: true, pollingEnabled: browserSurface.focused });
  const session = browser.session;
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
      agent={{ id: agentId, runId }} open embedded backLabel={backLabel}
      workspaceControls={<PrimaryHeaderActionsOutlet />} onClose={onClose} />;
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
        <DialogTitle id="agent-browser-title" sx={{ minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>
          <Stack spacing={0.25}>
            <Stack
              direction={{ xs: "column", sm: "row" }}
              spacing={{ xs: 0.75, sm: 1 }}
              sx={{ alignItems: { xs: "stretch", sm: "center" }, minWidth: 0 }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", flex: 1, minWidth: 0 }}>
                <Tooltip title={backLabel}>
                  <IconButton aria-label={backLabel} onClick={onClose}>
                    <ArrowBackIcon />
                  </IconButton>
                </Tooltip>
                <Typography variant="h6" noWrap sx={{ flex: 1, minWidth: 0 }}>
                  {agentTitle}&apos;s Browser
                </Typography>
              </Stack>
              <Stack
                direction="row"
                spacing={1}
                useFlexGap
                flexWrap="wrap"
                sx={{
                  alignItems: "center",
                  justifyContent: { xs: "flex-start", sm: "flex-end" },
                  minWidth: 0,
                  width: { xs: "100%", sm: "auto" },
                  maxWidth: "100%",
                  flexShrink: 1,
                }}
              >
                <PrimaryHeaderActionsOutlet />
                {session?.status === "ready" ? (
                  <Tooltip title={controlOwnerLabel}>
                    <Chip
                      size="small"
                      variant="outlined"
                      color={operator ? "success" : "info"}
                      label={controlOwnerLabel}
                      aria-label={controlOwnerLabel}
                      sx={{
                        minWidth: 0,
                        maxWidth: { xs: "100%", sm: 240 },
                        flexShrink: 1,
                        "& .MuiChip-label": { overflow: "hidden", textOverflow: "ellipsis" },
                      }}
                    />
                  </Tooltip>
                ) : null}
                {session ? (
                  <Tooltip title={profileLabel}>
                    <Chip
                      size="small"
                      variant="outlined"
                      label={profileLabel}
                      aria-label={profileLabel}
                      sx={{
                        minWidth: 0,
                        maxWidth: { xs: "100%", sm: 240 },
                        flexShrink: 1,
                        "& .MuiChip-label": { overflow: "hidden", textOverflow: "ellipsis" },
                      }}
                    />
                  </Tooltip>
                ) : null}
              </Stack>
            </Stack>
            <Typography variant="caption" color="text.secondary" noWrap sx={{ pl: { xs: 0, sm: 6 } }}>
              {session?.status === "opening"
                ? session.queuePosition
                  ? `Waiting for browser capacity · queue position ${session.queuePosition}`
                  : "Starting hosted browser"
                : session?.title || session?.url || "Live browser for this Agent Run"}
            </Typography>
          </Stack>
          <BrowserObservations adapter={adapter} session={session} pageId={browser.viewedPageId} busy={browser.inputPending || browser.navigate.isPending || browser.activatePage.isPending || browser.control.isPending}/>
        </DialogTitle>
        <DialogContent
          dividers
          sx={{
            p: { xs: 1, sm: 2 },
            display: "grid",
            gridTemplateRows: "minmax(0, 1fr) auto",
            gap: 1,
            minHeight: 0,
          }}
        >
          <Box sx={{ display: "grid", gap: 1, minHeight: 0 }}>
            <BrowserPageStrip
              pages={session?.pages ?? []}
              activePageId={browser.viewedPageId}
              agentPageId={!operator ? session?.activePageId : undefined}
              canManage={operator}
              busy={browser.inputPending || browser.activatePage.isPending || browser.closePage.isPending}
              onActivate={browser.viewPage}
              onNew={() => browser.newPage.mutate()}
              onClose={(pageId) => browser.closePage.mutate(pageId)}
            />
          {!operator && session?.status === "ready" ? <Button size="small" aria-pressed={browser.followAgent} onClick={() => browser.setFollowAgent(!browser.followAgent)}>{browser.followAgent ? "Stop Following" : "Follow Agent"}</Button> : null}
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
          {session?.status === "ready" ? operator ? (
            <Stack direction={{ xs: "column", sm: "row" }} spacing={1}>
              <Button
                color="info"
                variant="outlined"
                disabled={browser.control.isPending}
                onClick={() => browser.control.mutate({ owner: "agent" })}
              >
                Return Control To {agentTitle}
              </Button>
            </Stack>
          ) : (
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography variant="body2" sx={{ flex: 1 }}>
                You are viewing {agentTitle}&apos;s live browser.
              </Typography>
              <Button
                variant="contained"
                disabled={browser.control.isPending}
                onClick={() => browser.control.mutate({ owner: "operator" })}
              >
                Take Control
              </Button>
            </Stack>
          ) : null}
          {session?.capabilities.fileUpload && session.pendingFileChooser ? (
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
