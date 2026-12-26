import {useWorkspaceReadOnly} from "./WorkspaceReadOnlyContext";
import {ReviewedContinuationDialog} from "./ReviewedContinuationDialog";
import CheckIcon from "@mui/icons-material/Check";
import CheckCircleOutlineIcon from "@mui/icons-material/CheckCircleOutline";
import ErrorOutlineIcon from "@mui/icons-material/ErrorOutline";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import WarningAmberOutlinedIcon from "@mui/icons-material/WarningAmberOutlined";
import { Alert, Box, Button, ButtonBase, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Tooltip, Typography } from "@mui/material";
import { alpha } from "@mui/material/styles";
import type { MessageDeliveryReceiptDto } from "@ponderosa/core";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api";
import { deliveryEvidence } from "../deliveryEligibility";
import { createClientId } from "../clientId";
import { queryKeys } from "../queryKeys";

import { messageDeliveryPhase } from "./messageDeliveryPhase";
import { routeLinkPath } from "../routeRegistry";

function runtimeLabel(receipt: MessageDeliveryReceiptDto): string | undefined {
  const runtime = receipt.runtime;
  if (!runtime) return undefined;
  const effort = runtime.effort
    ? `${runtime.effort === "xhigh" ? "Extra High" : runtime.effort[0]!.toLocaleUpperCase() + runtime.effort.slice(1)} Reasoning`
    : "Default Reasoning";
  const speed = runtime.speed === "priority"
    ? "Fast"
    : runtime.speed === "standard" || !runtime.speed
      ? "Normal Speed"
      : runtime.speed;
  return `${runtime.model ?? runtime.engine ?? "Default Model"} · ${effort} · ${speed}`;
}

function deliveryEligibilityLabel(receipt: MessageDeliveryReceiptDto): string | undefined {
  // Next-Run admission can be held while an exact steer awaits delivery to the current Run.
  if (receipt.eligibility?.reason === "current_run" && receipt.steeringWaitReason && !receipt.queuedForNextRun) return undefined;
  switch (receipt.eligibility?.state) {
    case "ready": return "Queued delivery";
    case "timed": return "Waiting for retry";
    case "held": return receipt.eligibility.reason === "settings_transition" || receipt.eligibility.reason === "recovery_required" || receipt.eligibility.reason === "scheduler_hold"
      ? "Held for recovery" : "Delivery held";
    default: return undefined;
  }
}

function deliveryLabel(
  receipt: MessageDeliveryReceiptDto,
  recipientName: string,
  pausedRunId?: string,
): string {
  const label = legacyDeliveryLabel(receipt, recipientName, pausedRunId);
  const evidence = receipt.eligibility;
  const eligibilityLabel = deliveryEligibilityLabel(receipt);
  if (!eligibilityLabel || !evidence) return label;
  const next = evidence.nextAt ? ` Next eligible at ${new Date(evidence.nextAt).toLocaleString()}.` : "";
  const action = evidence.state === "held" ? " Delivery is paused while this hold remains." : "";
  const legacyDetail = ["queued", "retrying"].includes(receipt.state) && !receipt.settingsTransitionHold && !receipt.contextRolloverHold
    ? deliveryWaitLabel(receipt)?.detail : label;
  return [`${eligibilityLabel} for ${recipientName}. ${deliveryEvidence(evidence.reason, evidence.since)}.${next}${action}`, legacyDetail].filter(Boolean).join(" ");
}

function legacyDeliveryLabel(
  receipt: MessageDeliveryReceiptDto,
  recipientName: string,
  pausedRunId?: string,
): string {
  if (receipt.taskDecisionRepairHold) return `Ponderosa could not verify the Decision status for ${recipientName}'s work. Task recovery is held until it can be checked.${receipt.contextRolloverHold || receipt.settingsTransitionHold ? ' Context refresh also could not safely continue.' : ''}`;
  if (receipt.contextRecoveryRequired) return `The reply from ${recipientName} is pending while its session is restored. Your message is retained.`;
  if (receipt.settingsTransitionHold === "retry_available") return `Ponderosa could not prepare the context handoff for ${recipientName}. Your original message is retained. Try delivery again to restore context.`;
  if (receipt.settingsTransitionHold === "review_required") return `Ponderosa could not verify the context handoff for ${recipientName}. Your original message is held; review the Agent’s activity before recovery.`;
  if (receipt.contextRolloverHold === "retry_available") return `Context refresh stopped before the replacement started. ${recipientName}'s unfinished work is held; review activity before trying again.`;
  if (receipt.contextRolloverHold === "review_required") return `Context refresh could not safely continue. ${recipientName}'s unfinished work is held; review activity before recovery.`;
  if (pausedRunId && receipt.executionId === pausedRunId && messageDeliveryPhase(receipt) === "Working") return `Message delivered to ${recipientName}. Work is paused.`;
  if (receipt.replyRecoveryCancelled) return "Reply recovery was cancelled.";
  const waiting = deliveryWaitLabel(receipt);
  if (waiting) return receipt.steeringWaitReason
    ? `Steer for ${recipientName}: ${waiting.detail} Provider acceptance does not guarantee immediate reconsideration or stop a running tool.`
    : `Message for ${recipientName}: ${waiting.detail}`;
  switch (receipt.state) {
    case "queued": return `Queued for ${recipientName}.`;
    case "preparing": return `Preparing a Run for ${recipientName}.`;
    case "retrying": return `Retrying delivery to ${recipientName}.`;
    case "steering": return `Steering ${recipientName}; awaiting provider acknowledgement.`;
    case "started": return `Started a Run for ${recipientName}.`;
    case "delivered": return receipt.injectionKind === "steer" && receipt.providerAcknowledged
      ? `Instructions delivered to ${recipientName}'s active Run. This confirms delivery, not completion.`
      : `Delivered to ${recipientName}.`;
    case "run_unconfirmed": return `Message delivered to ${recipientName}, but Ponderosa lost contact before confirming whether the work finished. Check ${recipientName}'s activity before asking it to try again.`;
    case "processed": return `Processed by ${recipientName}.`;
    case "unconfirmed": {
      return `${receipt.providerAcknowledged ? `Message delivered to ${recipientName}, but whether the work finished is unconfirmed` : `Delivery to ${recipientName} is unconfirmed`}. Review the Agent's activity; the current Run is not automatically interrupted and this instruction is held for review.`;
    }
    case "waiting_for_run": return `${receipt.providerAcknowledged ? `Message delivered to ${recipientName}, but whether the work finished is unconfirmed` : `Delivery to ${recipientName} was unconfirmed`}. The instruction remains unconfirmed and held for review; no retry is scheduled.`;
    case "recovery_queued": return `${receipt.providerAcknowledged ? `Message delivered to ${recipientName}, but whether the work finished is unconfirmed` : `Delivery to ${recipientName} was unconfirmed`}. Recovery is queued and will audit current state first.`;
    case "recovering": return `${receipt.providerAcknowledged ? `Message delivered to ${recipientName}, but whether the work finished is unconfirmed` : `Delivery to ${recipientName} was unconfirmed`}. Recovery is running and auditing current state first.`;
    case "recovered": return `Recovered and processed by ${recipientName}.`;
    case "undelivered": return `Undelivered to ${recipientName}: provider acknowledgement was not confirmed.`;
    case "retry_exhausted": return "No reply was published.";
    case "failed": return receipt.providerAcknowledged
      ? `Message delivered to ${recipientName}, but the follow-up failed or could not confirm whether the work finished. Check ${recipientName}'s activity before trying again.`
      : `Delivery to ${recipientName} failed.`;
    case "cancelled": return receipt.providerAcknowledged
      ? `Message delivered to ${recipientName}. ${receipt.runStopState === "stopped" ? "This work was stopped." : receipt.runStopState === "stopping" ? "Stopping this work; termination has not been confirmed yet." : "The follow-up was cancelled, but whether its work stopped is unconfirmed."} Changes made before stopping may remain; review the Agent's work before trying again.`
      : `Delivery to ${recipientName} was cancelled.`;
  }
}

function compactDeliveryLabel(receipt: MessageDeliveryReceiptDto, pausedRunId?: string): string {
  if (receipt.taskDecisionRepairHold) return "Task Check Held";
  if (receipt.contextRecoveryRequired) return "Connecting";
  const eligibility = deliveryEligibilityLabel(receipt);
  if (eligibility) return eligibility;
  if (receipt.settingsTransitionHold) return "Waiting For Context";
  if (receipt.replyRecoveryCancelled) return "Reply cancelled";
  const waiting = deliveryWaitLabel(receipt);
  if (waiting) return waiting.compact;
  const phase = messageDeliveryPhase(receipt);
  if (phase) return phase === "Working" && pausedRunId && receipt.executionId === pausedRunId && !receipt.contextRolloverHold ? "Paused" : phase;
  switch (receipt.state) {
    case "queued": return "Queued";
    case "preparing": return "Preparing";
    case "retrying": return "Retrying";
    case "steering": return "Steering";
    case "started": return "Started";
    case "delivered": return "Delivered";
    case "run_unconfirmed": return "Work Unconfirmed";
    case "processed": return "Processed";
    case "unconfirmed": return receipt.providerAcknowledged ? "Work Unconfirmed" : "Delivery Unconfirmed";
    case "waiting_for_run": return "Waiting";
    case "recovery_queued": return "Recovery Queued";
    case "recovering": return "Recovering";
    case "recovered": return "Recovered";
    case "undelivered": return "Undelivered";
    case "retry_exhausted": return "Reply needs review";
    case "failed": return receipt.providerAcknowledged ? "Follow-Up Failed" : "Failed";
    case "cancelled": return receipt.providerAcknowledged ? receipt.runStopState === "stopped" ? "Stopped" : receipt.runStopState === "stopping" ? "Stopping" : "Stop Unconfirmed" : "Cancelled";
  }
}

function deliveryWaitLabel(receipt: MessageDeliveryReceiptDto): { compact: string; detail: string } | undefined {
  if (receipt.state !== "queued" && receipt.state !== "retrying") return undefined;
  switch (receipt.steeringWaitReason) {
    case "context_refresh": return { compact: "Waiting For Context Refresh", detail: "waiting for context refresh to finish." };
    case "prior_steering": return { compact: "Waiting For Earlier Steer", detail: "an earlier steer is awaiting provider acknowledgement." };
    case "revision_pending": return { compact: "Saving Message Edit", detail: "waiting for the message edit to be durably recorded." };
    case "provider_not_ready": return { compact: "Waiting For Provider", detail: "the provider was not ready to accept steering; another attempt is scheduled." };
    case "provider_unsupported": return { compact: "Provider Cannot Steer", detail: "the provider reported that steering is unsupported; these instructions have not been acknowledged." };
    case "preparation_retry": return { compact: "Retrying Steer Preparation", detail: "prompt preparation did not finish; another attempt is scheduled." };
    case "run_starting": return { compact: "Waiting For Run Startup", detail: "the target Run is still starting." };
    case "scheduler_pending": return { compact: "Steer Pending", detail: "awaiting scheduler admission; no provider acknowledgement yet." };
    default: break;
  }
  switch (receipt.queueWaitReason) {
    case "asset_maintenance": return { compact: "Cleaning Up Attachments", detail: "the message is saved and will be delivered after attachment cleanup." };
    case "deployment_drain": return { compact: "Waiting For Leasing", detail: "the message is saved while new Run leases are paused." };
    case "scheduler_capacity": return { compact: "Waiting For A Run Slot", detail: "the message is saved and all Run slots are currently in use." };
    case "host_resource_pressure": return { compact: "Waiting For Host Resources", detail: "host-resource protection is holding new work." };
    case "provider_disabled": return { compact: "Provider Disabled", detail: "the selected provider is disabled; this message has not started." };
    case "authentication_unknown": return { compact: "Queued", detail: "a shared provider check is still running; your message remains saved and starts when admission is confirmed." };
    case "authentication_required": return { compact: "Sign-In Required", detail: "the selected provider requires sign-in." };
    case "provider_unavailable": return { compact: "Waiting For Provider", detail: "the selected provider is unavailable." };
    case "current_run": return { compact: "Waiting For Current Run", detail: "the recipient's current Run must finish before this delivery starts." };
    case "provider_retry": return { compact: "Waiting To Retry Provider", detail: "the existing provider retry hold is retaining this work." };
    default: return undefined;
  }
}

function severity(receipt: MessageDeliveryReceiptDto): "success" | "info" | "warning" | "error" {
  if (receipt.eligibility?.state === "held" && deliveryEligibilityLabel(receipt)) return "warning";
  if (messageDeliveryPhase(receipt) === "Working") return "info";
  if (receipt.state === "delivered" || receipt.state === "processed" || receipt.state === "recovered") return "success";
  if (receipt.state === "retrying" || receipt.state === "run_unconfirmed" || receipt.state === "unconfirmed" || receipt.state === "waiting_for_run" || receipt.state === "recovery_queued" || receipt.state === "recovering" || (receipt.state === "cancelled" && receipt.providerAcknowledged)) return "warning";
  if (receipt.state === "undelivered" || receipt.state === "retry_exhausted" || receipt.state === "failed") return "error";
  return "info";
}

export function AssistantIntakeCheck(): JSX.Element {
  return <Box component="span" role="status" aria-label="Saved in chat" sx={{display:"inline-flex",color:"text.secondary"}}>
    <CheckIcon sx={{fontSize:14}}/>
  </Box>;
}

export function MessageDeliveryStatus({
  projectId,
  receipts,
  pausedRunId,
  recipientName,
  onOpenAgent,
  compact = false,
  compactSuccess = false,
  compactSuccessTooltip = true,
  hideCancelAction = false,
  actionsOnly = false,
  assistantTranscript = false,
}: {
  projectId?: string;
  receipts?: MessageDeliveryReceiptDto[];
  pausedRunId?: string;
  recipientName(agentId: string): string;
  onOpenAgent?(agentId: string): void;
  compact?: boolean;
  compactSuccess?: boolean;
  compactSuccessTooltip?: boolean;
  hideCancelAction?: boolean;
  actionsOnly?: boolean;
  assistantTranscript?: boolean;
}): JSX.Element | null {
  const readOnly=useWorkspaceReadOnly();
  const queryClient = useQueryClient();
  const [pendingInjectionId, setPendingInjectionId] = useState<string>();
  const [pendingRetryId, setPendingRetryId] = useState<string>();
  const [pendingCancelId, setPendingCancelId] = useState<string>();
  const [confirmRetry, setConfirmRetry] = useState<MessageDeliveryReceiptDto>();
  const [reviewContinuation, setReviewContinuation] = useState<MessageDeliveryReceiptDto>();
  const [error, setError] = useState<string>();
  receipts=receipts?.filter(receipt=>!receipt.contextRecoveryRequired && !receipt.queueDeliveryCancelled);
  const deliveryCheck = assistantTranscript ? <AssistantIntakeCheck/> : null;
  if (!receipts?.length) return deliveryCheck;
  if (assistantTranscript) {
    receipts = receipts.filter(receipt => {
      const tone = severity(receipt);
      return tone === "warning" && receipt.state !== "retrying" || tone === "error" ||
        deliveryWaitLabel(receipt) !== undefined || deliveryEligibilityLabel(receipt) !== undefined || receipt.canRetry ||
        receipt.settingsTransitionHold || receipt.taskDecisionRepairHold || receipt.contextRolloverHold;
    });
    if (!receipts.length) return deliveryCheck;
  }
  const allSuccessful = receipts.every(receipt => severity(receipt) === "success");
  const showSteeringDelivery = receipts.some(receipt => receipt.injectionKind === "steer" &&
    receipt.providerAcknowledged && receipt.state === "delivered");
  if (!assistantTranscript && (compact || (!showSteeringDelivery && compactSuccess && allSuccessful))) {
    const tones = receipts.map(receipt =>
      receipt.state === "queued"
        ? "warning"
        : receipt.state === "cancelled" && !receipt.providerAcknowledged
          ? "error"
          : severity(receipt),
    );
    const tone = tones.includes("error")
      ? "error"
      : tones.includes("warning")
        ? "warning"
        : tones.includes("info")
          ? "info"
          : "success";
    const StatusIcon = tone === "success"
      ? CheckCircleOutlineIcon
      : tone === "warning"
        ? WarningAmberOutlinedIcon
        : tone === "error"
          ? ErrorOutlineIcon
          : InfoOutlinedIcon;
    const label = receipts
      .map(receipt => {
        const delivery = deliveryLabel(
          receipt,
          recipientName(receipt.targetAgentId),
          pausedRunId,
        );
        const runtime = receipt.state === "started" ? runtimeLabel(receipt) : undefined;
        return runtime ? `${delivery} ${runtime}.` : delivery;
      })
      .join(" ");
    const compactLabel = receipts.map(receipt => compactDeliveryLabel(receipt, pausedRunId)).join(". ");
    const indicator = (
      <Box
        component="span"
        role="status"
        aria-label={compact || compactSuccessTooltip ? label : compactLabel}
        tabIndex={compact ? 0 : undefined}
        onClick={compact ? event => event.stopPropagation() : undefined}
        sx={compact ? {
          width: 28,
          height: 28,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          borderRadius: "50%",
        } : undefined}
      >
        <StatusIcon sx={{ fontSize: 14, color: `${tone}.main` }} />
      </Box>
    );
    const compactIndicator = compact || compactSuccessTooltip
      ? <Tooltip title={label}>{indicator}</Tooltip>
      : indicator;
    return showSteeringDelivery ? <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, flexWrap: "wrap", maxWidth: "100%" }}>
      {compactIndicator}
      {receipts.filter(receipt => receipt.injectionKind === "steer" && receipt.providerAcknowledged && receipt.state === "delivered")
        .map(receipt => <Typography key={receipt.activationId} variant="caption" sx={{ overflowWrap: "anywhere", color: "text.secondary" }}>
          Instructions delivered to {recipientName(receipt.targetAgentId)}
        </Typography>)}
    </Box> : compactIndicator;
  }
  const letRunFinish = async (receipt: MessageDeliveryReceiptDto) => {
    if (!receipt.injectionId) return;
    setError(undefined);
    setPendingInjectionId(receipt.injectionId);
    try {
      await api.letCurrentRunFinish(receipt.injectionId, {
        idempotencyKey: createClientId(),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detailPrefix(receipt.targetAgentId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.conversations.detailAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.inboxAll }),
      ]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not change steering recovery.");
    } finally {
      setPendingInjectionId(undefined);
    }
  };
  const retryDelivery = async (receipt: MessageDeliveryReceiptDto) => {
    if (!projectId) return;
    setError(undefined);
    setPendingRetryId(receipt.activationId);
    try {
      await api.retryMessageDelivery(projectId, receipt.activationId, {
        idempotencyKey: receipt.settingsTransitionHold ? createClientId() : `operator-delivery-retry:${receipt.activationId}${receipt.contextRolloverAttemptId ? `:${receipt.contextRolloverAttemptId}` : ""}`,
        ...(receipt.contextRolloverAttemptId ? {expectedRolloverAttemptId:receipt.contextRolloverAttemptId} : {}),
      });
      setConfirmRetry(undefined);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detailPrefix(receipt.targetAgentId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.conversations.detailAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.collaborationAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.inboxAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all }),
      ]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not retry message delivery.");
    } finally {
      setPendingRetryId(undefined);
    }
  };
  const cancelDelivery = async (receipt: MessageDeliveryReceiptDto) => {
    if (!projectId) return;
    setError(undefined);
    setPendingCancelId(receipt.activationId);
    try {
      await api.cancelMessageDelivery(projectId, receipt.activationId, {
        idempotencyKey: `operator-delivery-cancel:${receipt.activationId}`,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detailPrefix(receipt.targetAgentId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.conversations.detailAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.collaborationAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.inboxAll }),
      ]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not cancel message delivery.");
    } finally {
      setPendingCancelId(undefined);
    }
  };
  return <Stack spacing={0.5} sx={{ alignItems: "flex-end", maxWidth: "100%" }} aria-label="Message Delivery Status">
    {deliveryCheck}
    <Box component="span" role="status" aria-live="polite" sx={{ position: "absolute", width: "1px", height: "1px", overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" }}>
      {receipts.map(receipt => deliveryLabel(receipt, recipientName(receipt.targetAgentId), pausedRunId)).join(" ")}
    </Box>
    {receipts.map((receipt) => {
      const tone = severity(receipt);
      const name = recipientName(receipt.targetAgentId);
      const label = deliveryLabel(receipt, name, pausedRunId);
      const runtime = receipt.state === "started" ? runtimeLabel(receipt) : undefined;
      const detailedLabel = runtime ? `${label} ${runtime}.` : label;
      const StatusIcon = tone === "success"
        ? CheckCircleOutlineIcon
        : tone === "warning"
          ? WarningAmberOutlinedIcon
          : tone === "error"
            ? ErrorOutlineIcon
            : InfoOutlinedIcon;
      const shortLabel = receipt.state === "delivered" && receipt.injectionKind === "steer" && receipt.providerAcknowledged
        ? `Instructions Delivered To ${name}`
        : receipt.state === "cancelled" && receipt.providerAcknowledged && !receipt.replyRecoveryCancelled
        ? `Delivered · ${compactDeliveryLabel(receipt, pausedRunId)}`
        : compactDeliveryLabel(receipt, pausedRunId);
      return <Stack key={receipt.activationId} direction="row" spacing={0.5} useFlexGap flexWrap="wrap" sx={{ justifyContent: "flex-end", maxWidth: "100%", "& > .MuiButton-root": { minWidth: 0, px: { xs: 0.5, sm: 1 }, whiteSpace: "nowrap", fontSize: { xs: 11, sm: 13 }, "@media (pointer: coarse)": { minHeight: 44 } } }}>
        {!actionsOnly ? <Tooltip title={detailedLabel}>
          <Box component="span" sx={{ display: "inline-flex", minWidth: 0, maxWidth: "100%" }}>
            <ButtonBase
              aria-label={`${receipts.length > 1 ? `${name} · ` : ""}${shortLabel}. ${detailedLabel}${onOpenAgent ? ` Open direct chat with ${name}.` : ""}`}
              title={runtime}
              disabled={!onOpenAgent}
              onClick={() => onOpenAgent?.(receipt.targetAgentId)}
              sx={{
                maxWidth: "100%",
                minHeight: 28,
                p: 0,
                borderRadius: 999,
                color: `${tone}.main`,
                cursor: onOpenAgent ? "pointer" : "default",
                "&.Mui-disabled": { color: `${tone}.main`, opacity: 1 },
                "&:hover [data-delivery-status-badge]": onOpenAgent ? { bgcolor: (theme) => alpha(theme.palette[tone].main, theme.palette.mode === "dark" ? 0.14 : 0.1) } : undefined,
                "@media (pointer: coarse)": { minHeight: 44 },
              }}
            >
              <Box component="span" data-delivery-status-badge sx={{
                display: "inline-flex", alignItems: "center", minWidth: 0, maxWidth: "100%",
                minHeight: assistantTranscript ? 24 : 28, px: 0.75, py: 0.25, borderRadius: 999,
                bgcolor: (theme) => alpha(theme.palette[tone].main, theme.palette.mode === "dark" ? 0.08 : 0.06),
              }}>
                <StatusIcon sx={{ mr: 0.5, fontSize: 16, flex: "0 0 auto" }} />
                {receipts.length > 1 ? <Typography variant="caption" component="span" sx={{ display: { xs: "none", sm: "inline" }, color: "text.secondary", fontWeight: 650, minWidth: 0, maxWidth: "20ch", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", mr: 0.5 }}>
                  {name} ·
                </Typography> : null}
                <Typography variant="caption" component="span" sx={{ color: "text.secondary", fontWeight: 650, overflowWrap: "anywhere" }}>
                  {shortLabel}
                </Typography>
              </Box>
            </ButtonBase>
          </Box>
        </Tooltip> : null}
        {!readOnly && projectId && !receipt.contextRolloverHold && !receipt.settingsTransitionHold && !receipt.taskDecisionRepairHold && receipt.injectionKind === "steer" && receipt.injectionId && (receipt.state === "unconfirmed" || receipt.state === "waiting_for_run") ? <>
          <Button size="small" onClick={() => setReviewContinuation(receipt)} sx={{ minHeight: 28, py: 0.25 }}>Review Interrupted Work</Button>
          <Typography variant="caption" color="text.secondary">Review may close the earlier Run’s idle session.</Typography>
        </> : null}
        {receipt.queueWaitReason === "authentication_required" ? <Button component="a" href={routeLinkPath({ kind: "settings", section: "providers" })} size="small" sx={{ minHeight: 28, py: 0.25 }}>Provider Settings</Button> : null}
        {!readOnly && !receipt.taskDecisionRepairHold && !receipt.settingsTransitionHold && receipt.canLetCurrentRunFinish && receipt.injectionId ? <Button
          size="small"
          disabled={pendingInjectionId === receipt.injectionId}
          onClick={() => void letRunFinish(receipt)}
          sx={{ minHeight: 28, py: 0.25 }}
        >Let Current Run Finish</Button> : null}
        {!readOnly && !receipt.contextRecoveryRequired && !receipt.taskDecisionRepairHold && receipt.settingsTransitionHold !== "review_required" && receipt.canRetry && projectId ? <Button
          size="small"
          disabled={pendingRetryId === receipt.activationId}
          onClick={() => receipt.retryMayDuplicate ? setConfirmRetry(receipt) : void retryDelivery(receipt)}
          sx={{ minHeight: 28, py: 0.25 }}
        >{pendingRetryId === receipt.activationId ? "Trying Again…" : receipt.state === "retry_exhausted" ? "Retry" : receipt.providerAcknowledged ? "Try Work Again" : "Try Delivery Again"}</Button> : null}
        {!readOnly && !hideCancelAction && !receipt.contextRolloverHold && !receipt.settingsTransitionHold && !receipt.taskDecisionRepairHold && receipt.canRetry && projectId ? <Button
          color={receipt.providerAcknowledged ? "inherit" : "error"}
          size="small"
          disabled={pendingCancelId === receipt.activationId}
          onClick={() => void cancelDelivery(receipt)}
          sx={{ minHeight: 28, py: 0.25 }}
        >{pendingCancelId === receipt.activationId ? "Dismissing…" : receipt.state === "retry_exhausted" ? "Cancel reply" : receipt.providerAcknowledged ? "Dismiss" : "Cancel Delivery"}</Button> : null}
      </Stack>;
    })}
    {error ? <Alert severity="error"><Typography>Delivery Action Failed</Typography><Typography variant="body2">{error}</Typography></Alert> : null}
    {projectId&&reviewContinuation&&<ReviewedContinuationDialog key={reviewContinuation.activationId} projectId={projectId} receipt={reviewContinuation} onClose={()=>setReviewContinuation(undefined)} onOpenAgent={onOpenAgent}/>}
    <Dialog
      open={Boolean(confirmRetry)}
      onClose={() => pendingRetryId ? undefined : setConfirmRetry(undefined)}
      maxWidth="xs"
      fullWidth
    >
      <DialogTitle>{confirmRetry?.providerAcknowledged ? "Ask The Agent To Try The Work Again?" : "Try Delivering This Message Again?"}</DialogTitle>
      <DialogContent>
        <Typography variant="body2">
          {confirmRetry?.providerAcknowledged
            ? "The message reached the Agent, but Ponderosa could not confirm whether the work finished. Check the Agent’s activity first. Trying again asks the Agent to check its current state, but it may repeat work already completed."
            : "Ponderosa could not confirm whether the provider received the previous attempt. Trying again asks the Agent to check its current state before repeating any work, but duplicate work is still possible."}
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => setConfirmRetry(undefined)} disabled={Boolean(pendingRetryId)}>Cancel</Button>
        <Button
          color="warning"
          variant="contained"
          onClick={() => confirmRetry && void retryDelivery(confirmRetry)}
          disabled={Boolean(pendingRetryId)}
        >{pendingRetryId ? "Trying Again…" : "Try Again Anyway"}</Button>
      </DialogActions>
    </Dialog>
  </Stack>;
}
