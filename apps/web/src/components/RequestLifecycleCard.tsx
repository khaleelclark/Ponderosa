import {useRequestReplyProjection,ReplyReadFeedback} from './chat/useTextReplyProjection';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import type {
  CoordinationRequestArtifactDto,
  CoordinationRequestUpdateDto,
} from "@ponderosa/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { createClientId } from "../clientId";
import { api } from "../api";
import { ApiRequestError } from "../api/types";
import { queryKeys } from "../queryKeys";
import { useWorkspaceReadOnly } from "./WorkspaceReadOnlyContext";
import { ConfirmDialog } from "./ConfirmationDialogs";

const UPDATE_PREVIEW_CHARACTERS = 900;

function stateLabel(state: string): string {
  if (state === "outcome_unknown") return "Result Unconfirmed";
  return state
    .replaceAll("_", " ")
    .replace(/\b\w/gu, (letter) => letter.toLocaleUpperCase());
}

function updateKindLabel(kind: CoordinationRequestUpdateDto["kind"]): string {
  if (kind === "historical_question") return "Historical Question";
  if (kind === "historical_answer") return "Historical Answer";
  if (kind === "waiting_dependency") return "Waiting On Dependency";
  if (kind === "dependency_resolved") return "Dependency Resolved";
  if (kind === "recipient_unavailable") return "Recipient Unavailable";
  if (kind === "outcome_unknown") return "Result Unconfirmed";
  return stateLabel(kind);
}

function updateActor(
  update: CoordinationRequestUpdateDto,
  agentTitle: (agentId: string | undefined) => string,
): string {
  if (update.historicalOrigin) return "Historical import";
  if (update.actorKind === "agent") return agentTitle(update.actorId);
  if (update.actorKind === "user") return "You";
  if (update.actorKind === "supervisor") return "Supervisor";
  return "System";
}

function textWithoutArtifactPointer(
  text: string | undefined,
  artifacts: CoordinationRequestArtifactDto[],
): string | undefined {
  if (!text || artifacts.length === 0) return text;
  const withoutPointer = text
    .replace(
      /(?:Full (?:question|result):\s*)?ponderosa:\/\/artifact\/[A-Za-z0-9._:-]+/gu,
      "",
    )
    .trim();
  return withoutPointer || undefined;
}

function ResultArtifact({
  artifact,
}: {
  artifact: CoordinationRequestArtifactDto;
}): JSX.Element {
  return (
    <Paper variant="outlined" sx={{ mt: 1, p: 1.25 }}>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1}
        sx={{ alignItems: { xs: "stretch", sm: "center" } }}
      >
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="subtitle2">{artifact.title || "Request Result"}</Typography>
          <Typography variant="caption" color="text.secondary">
            {artifact.mediaType} · {artifact.byteLength.toLocaleString()} bytes
          </Typography>
        </Box>
        {artifact.previewUrl ? (
          <Button color="inherit" variant="text"
            component="a"
            href={artifact.previewUrl}
            target="_blank"
            rel="noreferrer"
            size="small"
            aria-label={`Open Result ${artifact.title || artifact.id}`}
          >
            Open Result
          </Button>
        ) : null}
        {artifact.downloadUrl ? (
          <Button
            component="a"
            href={artifact.downloadUrl}
            size="small"
            aria-label={`Download Result ${artifact.title || artifact.id}`}
          >
            Download
          </Button>
        ) : null}
      </Stack>
      {!artifact.previewUrl && !artifact.downloadUrl ? (
        <Alert severity="warning" sx={{ mt: 1 }}>
          This result artifact is no longer available.
        </Alert>
      ) : null}
    </Paper>
  );
}

function RequestUpdate({
  update,
  provisional=false,
  questionNumber,
  answeredQuestionNumber,
  agentTitle,
  onOpenWork,
}: {
  update: CoordinationRequestUpdateDto;
  provisional?:boolean;
  questionNumber?: number;
  answeredQuestionNumber?: number;
  agentTitle: (agentId: string | undefined) => string;
  onOpenWork?: (focusId: string) => void;
}): JSX.Element {
  const [showFullText, setShowFullText] = useState(false);
  const text = textWithoutArtifactPointer(update.text, update.artifacts);
  const textIsLong = Boolean(text && text.length > UPDATE_PREVIEW_CHARACTERS);
  const visibleText = textIsLong && !showFullText
    ? `${text!.slice(0, UPDATE_PREVIEW_CHARACTERS).trimEnd()}…`
    : text;
  const unresolvedArtifactRefs = update.refs.filter((ref) =>
    ref.startsWith("ponderosa://artifact/")
    && !update.artifacts.some((artifact) => ref.endsWith(`/${artifact.id}`)));
  const actionLabel = (update.kind === "question" || update.kind === "historical_question")
    ? "View Full Question"
    : ["answer", "historical_answer", "completed", "blocked", "failed"].includes(update.kind)
      ? "View Full Result"
      : "View Full Update";

  return (
    <Box
      component="li"
      sx={{
        listStyle: "none",
        ml: answeredQuestionNumber ? 2 : 0,
        pl: 1.5,
        py: 1.25,
        borderLeft: 3,
        borderColor: answeredQuestionNumber ? "primary.main" : "divider",
      }}
      aria-label={`${provisional?"Result In Progress":updateKindLabel(update.kind)} Update By ${updateActor(update, agentTitle)}`}
    >
      <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap" sx={{ alignItems: "center" }}>
        <Chip size="small" variant="outlined" label={provisional?"Result In Progress":updateKindLabel(update.kind)} />
        <Typography variant="subtitle2" sx={{ flex: 1 }}>
          {updateActor(update, agentTitle)}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {new Date(update.createdAt).toLocaleString()}
        </Typography>
      </Stack>
      {questionNumber ? (
        <Typography variant="caption" color="text.secondary">
          Question {questionNumber}
        </Typography>
      ) : null}
      {answeredQuestionNumber ? (
        <Typography variant="caption" color="primary.main" sx={{ display: "block", fontWeight: 700 }}>
          Answer to Question {answeredQuestionNumber}
        </Typography>
      ) : null}
      {visibleText ? (
        <Typography
          variant="body2"
          sx={{ mt: 0.75, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
        >
          {visibleText}
        </Typography>
      ) : null}
      {update.steeringEvidence ? (
        <Box component="details" sx={{ mt: 1, overflowWrap: "anywhere" }}>
          <Typography component="summary" variant="body2" sx={{ cursor: "pointer" }}>Instruction delivery evidence</Typography>
          <Stack spacing={0.75} sx={{ mt: 0.75 }}>
            <Typography variant="caption">
              Lead acknowledged your instruction at {new Date(update.steeringEvidence.leadAcknowledgedAt).toLocaleString()}.
            </Typography>
            <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>{update.steeringEvidence.instruction}</Typography>
            <Typography variant="caption">
              Worker acknowledged the forwarded instruction at {new Date(update.steeringEvidence.workerAcknowledgedAt).toLocaleString()}.
            </Typography>
            <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>{update.steeringEvidence.forwarding}</Typography>
            <Typography variant="caption" color="text.secondary">Check the result above to see whether the worker applied the instruction.</Typography>
          </Stack>
        </Box>
      ) : null}
      {update.outcomeCause?.runId && onOpenWork ? (
        <Button size="small" onClick={() => onOpenWork(`run:${update.outcomeCause!.runId}`)}>
          Review Agent Activity
        </Button>
      ) : null}
      {update.outcomeCause?.incidentId ? (
        <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>
          Related server-start recovery: {update.outcomeCause.incidentId}
        </Typography>
      ) : null}
      {update.textTruncated ? (
        <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>
          Update text is bounded in this view.
        </Typography>
      ) : null}
      {textIsLong ? (
        <Button color="inherit" variant="text"
          size="small"
          sx={{ mt: 0.5 }}
          aria-expanded={showFullText}
          onClick={() => setShowFullText((current) => !current)}
        >
          {showFullText ? "Show Bounded Preview" : actionLabel}
        </Button>
      ) : null}
      {update.artifacts.map((artifact) => (
        <ResultArtifact key={artifact.id} artifact={artifact} />
      ))}
      {unresolvedArtifactRefs.length > 0 && update.artifacts.length === 0 ? (
        <Alert severity="warning" sx={{ mt: 1 }}>
          The referenced result is unavailable.
        </Alert>
      ) : null}
      {!visibleText && update.artifacts.length === 0 && unresolvedArtifactRefs.length === 0 ? (
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>
          No additional text was recorded for this update.
        </Typography>
      ) : null}
      <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.75 }}>
        Resulting state: {stateLabel(update.resultingState)}
      </Typography>
    </Box>
  );
}

export function RequestLifecycleCard({
  projectId,
  conversationId,
  requestId,
  state,
  requesterAgentId,
  recipientAgentId,
  requestText,
  hasUpdates = false,
  hasResult = false,
  updatedAt,
  agentTitle,
  defaultExpanded = false,
  onOpenWork,
}: {
  projectId: string;
  conversationId?: string;
  requestId: string;
  state: string;
  requesterAgentId?: string;
  recipientAgentId: string;
  requestText?: string;
  hasUpdates?: boolean;
  hasResult?: boolean;
  updatedAt: string;
  agentTitle: (agentId: string | undefined) => string;
  defaultExpanded?: boolean;
  onOpenWork?: (focusId: string) => void;
}): JSX.Element {
  const [expanded, setExpanded] = useState(defaultExpanded);
  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);
  const query = useQuery({
    queryKey: queryKeys.agentWork.detail(
      projectId,
      conversationId,
      `request:${requestId}`,
    ),
    queryFn: () =>
      api.getAgentWorkItemDetails(projectId, "request", requestId, {
        conversationId,
      }),
    enabled: expanded,
    staleTime: 15_000,
  });
  const lifecycle = query.data?.requestLifecycle;
  const {rows:replyRows,feedback:replyFeedback}=useRequestReplyProjection(lifecycle?.updates??[],projectId,conversationId,lifecycle?.request,expanded&&lifecycle?.request.id===requestId&&lifecycle?.request.recipientAgentId===recipientAgentId);
  const readOnly = useWorkspaceReadOnly();
  const queryClient = useQueryClient();
  const [confirmRetry, setConfirmRetry] = useState(false);
  const heldAttempt = useRef<string>();
  const acceptedHeldRead = useRef<number>();
  const heldContext = lifecycle?.request.settingsTransitionHold;
  const retry = useMutation({
    mutationFn: async () => {
      const retryHeld=heldContext==="retry_available";
      if (readOnly || (!retryHeld && (!lifecycle?.request.retryAvailable || heldContext))) throw new Error("This assignment cannot be retried.");
      try {
        const result = await api.retryCoordinationRequest(requestId, retryHeld
          ? { idempotencyKey: heldAttempt.current ??= createClientId(), retryHeldContext:true }
          : { idempotencyKey: `operator-retry:${requestId}` });
        if (result?.retryOfRequestId !== requestId || !result.requestIds?.length ||
            (retryHeld && (result.requestIds.length!==1 || result.requestIds[0]!==requestId))) throw new Error("Unconfirmed recovery");
        return result;
      } catch (error) {
        if (error instanceof ApiRequestError && error.status < 500) throw error;
        throw new Error(retryHeld ? "Could not confirm whether the handoff retry was accepted. Try the same action again or check activity."
          : "Could not confirm whether the retry started. Check activity before trying again; repeating work may duplicate changes.");
      }
    },
    onSuccess: () => {
      setConfirmRetry(false);
      if (heldContext==="retry_available") acceptedHeldRead.current=query.dataUpdatedAt;
      heldAttempt.current=undefined;
      // The accepted successor is canonical even if a background refresh fails.
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agentWork.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all }),
      ]).catch(() => {});
    },
  });
  useEffect(() => {
    // If the same original Request becomes held again after a successful
    // retry, a fresh canonical read may offer a new explicit attempt.
    if (heldContext==="retry_available" && retry.isSuccess &&
        query.dataUpdatedAt !== acceptedHeldRead.current) retry.reset();
  },[heldContext,query.dataUpdatedAt,retry.isSuccess]);
  const retryAvailable = !readOnly && (heldContext==="retry_available" || (!heldContext && lifecycle?.request.retryAvailable)) && !retry.isSuccess;
  const questions = useMemo(
    () =>
      new Map(
        (lifecycle?.updates ?? [])
          .filter((update) => (update.kind === "question" || update.kind === "historical_question"))
          .map((update, index) => [update.id, index + 1]),
      ),
    [lifecycle?.updates],
  );
  const resolvedRequestText = lifecycle?.request.text ?? requestText;
  const requester = requesterAgentId ? agentTitle(requesterAgentId) : "You";
  const recipient = agentTitle(recipientAgentId);
  const detailsId = `request-lifecycle-${requestId.replace(/[^A-Za-z0-9_-]/gu, "-")}`;

  return (
    <Accordion
      expanded={expanded}
      onChange={(_, next) => setExpanded(next)}
      disableGutters
      variant="outlined"
      sx={{
        borderRadius: "10px !important",
        "&:before": { display: "none" },
        overflow: "hidden",
      }}
    >
      <AccordionSummary
        id={`${detailsId}-summary`}
        aria-controls={detailsId}
        aria-label={`${expanded ? "Collapse" : "Expand"} Updates For Request From ${requester} To ${recipient}`}
        sx={{ minWidth: 0, "& .MuiAccordionSummary-content": { minWidth: 0 } }}
      >
        <Box sx={{ width: "100%", minWidth: 0 }}>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", minWidth: 0 }}>
            <Typography variant="subtitle2" sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
              {requester} → {recipient}
            </Typography>
            <Chip size="small" label={stateLabel(state)} />
          </Stack>
          {requestText ? (
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{
                mt: 0.5,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              “{requestText}”
            </Typography>
          ) : null}
          <Stack direction="row" spacing={1} sx={{ mt: 0.5, alignItems: "center" }}>
            <Typography variant="caption" color="text.secondary">
              {state === "outcome_unknown"
                ? "Result unconfirmed · open to see why"
                : hasResult ? "Result available" : hasUpdates ? "Updates available" : "No updates yet"}
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ ml: "auto" }}>
              {new Date(updatedAt).toLocaleString()}
            </Typography>
          </Stack>
        </Box>
      </AccordionSummary>
      <AccordionDetails sx={{ pt: 0 }}>
        {query.isLoading ? (
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", py: 1 }}>
            <CircularProgress size={16} />
            <Typography variant="body2">Loading Request updates…</Typography>
          </Stack>
        ) : null}
        {query.isError ? (
          <Alert severity="error">Request updates could not be loaded.</Alert>
        ) : null}
        {lifecycle ? (
          <Stack spacing={1.25}>
            <Box>
              <Typography variant="overline" color="text.secondary">Request</Typography>
              {resolvedRequestText ? (
                <>
                  <Typography
                    variant="body2"
                    sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                  >
                    {resolvedRequestText}
                  </Typography>
                  {lifecycle.request.textTruncated ? (
                    <Typography variant="caption" color="text.secondary">
                      Request text is bounded in this view.
                    </Typography>
                  ) : null}
                </>
              ) : (
                <Typography variant="body2" color="text.secondary">
                  No request text was recorded.
                </Typography>
              )}
            </Box>
            {replyFeedback.length?<ReplyReadFeedback entry={replyFeedback} agentTitle={agentTitle}/>:null}
            {lifecycle.updatesTruncated ? (
              <Alert severity="info">
                Earlier Request updates are omitted from this bounded view.
              </Alert>
            ) : null}
            <Box component="ol" sx={{ p: 0, m: 0 }} aria-label="Request Update History">
              {replyRows.map(({update,key,provisional}) => (
                <RequestUpdate
                  key={key}
                  update={update}
                  provisional={provisional}
                  questionNumber={questions.get(update.id)}
                  answeredQuestionNumber={
                    update.inReplyToUpdateId
                      ? questions.get(update.inReplyToUpdateId)
                      : undefined
                  }
                  agentTitle={agentTitle}
                  onOpenWork={onOpenWork}
                />
              ))}
            </Box>
            {replyRows.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                The recipient has not posted an update yet.
              </Typography>
            ) : null}
            {onOpenWork ? (
              <Button
                size="small"
                onClick={() => onOpenWork(`request:${requestId}`)}
                aria-label={`Open Work Details For Request ${requestId}`}
                sx={{ alignSelf: "flex-start" }}
              >
                Open Work Details
              </Button>
            ) : null}
            {heldContext ? <Alert severity="warning">{heldContext==="retry_available"
              ? "Context handoff stopped before this assignment started. The original assignment remains queued."
              : "The context handoff could not be verified. This assignment remains held; review activity before recovery."}</Alert> : null}
            {expanded && retryAvailable ? <Button size="small" disabled={retry.isPending} sx={{ alignSelf: "flex-start" }} onClick={event => { event.stopPropagation(); retry.reset(); setConfirmRetry(true); }}>{heldContext==="retry_available" ? "Retry Context Handoff…" : "Retry Assignment…"}</Button> : null}
          </Stack>
        ) : null}
        <Box onClick={event => event.stopPropagation()}>
          <ConfirmDialog
            open={confirmRetry}
            title={heldContext==="retry_available" ? "Retry context handoff?" : "Retry this assignment?"}
            cancelLabel="Not Now"
            confirmLabel={heldContext==="retry_available" ? "Retry Handoff" : "Retry Assignment"}
            pendingLabel="Starting…"
            pending={retry.isPending}
            confirmDisabled={!retryAvailable}
            error={retry.isError ? retry.error instanceof Error ? retry.error.message : "The retry could not be started." : undefined}
            onCancel={() => setConfirmRetry(false)}
            onConfirm={() => retry.mutateAsync()}
          >
            <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{resolvedRequestText ?? "Assignment description unavailable."}</Typography>
            <Typography variant="body2" sx={{ mt: 1 }}>{heldContext==="retry_available"
              ? "This retries the handoff for the same queued assignment. Its instructions and details stay the same."
              : "Earlier effects unknown · retry starts another attempt and may duplicate changes · review activity first"}</Typography>
          </ConfirmDialog>
        </Box>
      </AccordionDetails>
    </Accordion>
  );
}
