import { Alert, Button, Stack, Typography } from "@mui/material";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { AppApproval } from "@ponderosa/core";
import { api } from "../../api";
import { productApiPath } from "../../api/productScope";
import type { DecisionPrompt } from "../../decisions";
import { useDecisionResponse } from "../../hooks/useDecisionResponse";
import { queryKeys } from "../../queryKeys";
import { useWorkspaceReadOnly } from "../WorkspaceReadOnlyContext";

export function AppDecisionActions({ decision, onResolved }: {
  decision: DecisionPrompt;
  onResolved?(): void;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const readOnly = useWorkspaceReadOnly();
  const query = useQuery({
    queryKey: [...queryKeys.decisions.all, "app-approval", productApiPath("/api/decisions"),
      decision.projectId, decision.conversationId, decision.agentId, selectedId],
    queryFn: ({ signal }) => api.listDecisions({
      id: selectedId, projectId: decision.projectId, conversationId: decision.conversationId, agentId: decision.agentId,
    }, signal),
    enabled: Boolean(selectedId),
    retry: false,
  });
  const response = useDecisionResponse(onResolved);
  const selected = selectedId ? query.data?.find(item => item.id === selectedId) : decision;
  const saved = response.data?.id === selected?.id ? response.data : undefined;
  const details = selected?.appApproval;
  const review = selected && (details?.state === "superseded" ? details : saved?.appApproval ?? details);
  const busy = query.isFetching || response.isPending;
  const load = (id: string) => {
    if (id === selectedId) void query.refetch();
    else setSelectedId(id);
  };

  return <Stack spacing={0.75} sx={{ overflowWrap: "anywhere" }}>
    {selected && selected.id !== decision.id && <Typography variant="body2">{selected.question}</Typography>}
    <AppApprovalSummary approval={review} />
    {query.isError && <Alert severity="warning">Could not verify the current approval.</Alert>}
    {busy && <Typography variant="caption" role="status">{response.isPending ? "Recording approval…" : "Checking Job Radar…"}</Typography>}
    {review?.state === "superseded" && review.currentDecisionId && <Button size="small" sx={{ alignSelf: "start" }}
      disabled={busy} onClick={() => load(review.currentDecisionId!)}>View current decision</Button>}
    {(!review || review.state === "unavailable" || query.isError) && <Button size="small" sx={{ alignSelf: "start" }}
      disabled={busy} onClick={() => load(selectedId ?? decision.id)}>Check approval</Button>}
    {!readOnly && selected?.status === "pending" && review?.state === "current" && <Button
      size="small" variant="outlined" sx={{ alignSelf: "start" }}
      disabled={busy || query.isError}
      onClick={() => response.mutate({
        decision: selected,
        response: { optionId: review.optionId, appRevision: { revision: review.revision, reviewHash: review.reviewHash } },
      }, { onSettled: () => load(selected.id) })}
    >Approve revision {review.revision}</Button>}
    {response.isError && review?.state !== "resolved" && review?.state !== "superseded" &&
      <Alert severity="warning">{response.error.message}</Alert>}
  </Stack>;
}

function AppApprovalSummary({ approval }: { approval?: AppApproval }) {
  return <>
    <Typography variant="subtitle2">{approval?.app ?? "Job Radar"}</Typography>
    {!approval || approval.state === "unavailable" ? <Typography variant="body2">
      Approval is blocked until Job Radar verifies the current packet.
    </Typography> : <>
      <Typography variant="body2">
        {approval.state === "superseded" ? "Superseded" : approval.state === "resolved" ? "Approval recorded" : "Current approval"} · Packet revision {approval.revision}
      </Typography>
      <Typography variant="body2">Artifacts · {approval.artifacts.map(artifact => artifact.name).join(", ")}</Typography>
      {approval.state !== "current" && approval.receipt &&
        <Typography variant="caption">Receipt {approval.receipt.id} · {new Date(approval.receipt.approvedAt).toLocaleString()}</Typography>}
    </>}
  </>;
}
