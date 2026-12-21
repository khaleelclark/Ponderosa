import { Alert, Box, CircularProgress, Stack, Typography } from "@mui/material";
import type { ChatDeletionBatchRequest, ChatSelectionItemDto } from "@ponderosa/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api";
import { ApiRequestError } from "../api/types";
import { createClientId } from "../clientId";
import { queryKeys } from "../queryKeys";
import { useMutationNotification } from "./MutationNotifications";
import { ResourceDeletionDialog } from "./ConfirmationDialogs";

export function BulkChatDeletionDialog({ chats, onClose, onAdmitted }: {
  chats: readonly ChatSelectionItemDto[];
  onClose(): void;
  onAdmitted(ids: string[]): void;
}) {
  const [id] = useState(createClientId);
  const client = useQueryClient();
  const notify = useMutationNotification();
  const review = useQuery({
    queryKey: ["bulk-chat-deletion-preview", id],
    queryFn: ({ signal }) => api.reviewChatDeletion(chats.map(chat => chat.id), signal),
    retry: false,
    staleTime: Infinity,
  });
  const remove = useMutation({
    mutationFn: ({ body, reconcileFirst }: { body: ChatDeletionBatchRequest; reconcileFirst: boolean }) =>
      api.admitChatDeletionBatch(id, body, reconcileFirst),
    onSuccess: batch => {
      const admitted = batch.items.filter(item => item.state !== "refused").map(item => item.id);
      if (batch.items.some(item => item.state === "pending")) {
        notify({ message: "Chat deletion is running in the background.", severity: "info", key: `chat-deletion-admitted:${id}` });
      }
      void client.invalidateQueries({ queryKey: queryKeys.workspaceDirectory.kind("conversation") });
      onAdmitted(admitted);
    },
  });
  const previewById = new Map(review.data?.map(item => [item.id, item]));
  const blocked = review.data?.some(item => item.refusal);
  const conflictingReview = remove.error instanceof ApiRequestError && remove.error.status === 409;

  return <ResourceDeletionDialog
    open
    resourceType="Chats"
    title={`Delete ${chats.length} selected ${chats.length === 1 ? "Chat" : "Chats"}?`}
    confirmLabel={`Delete ${chats.length} ${chats.length === 1 ? "Chat" : "Chats"}`}
    pendingLabel="Confirming deletion…"
    pending={remove.isPending}
    error={remove.error?.message ?? (review.isError ? "Could not check affected Agents. Reopen the review to try again." : undefined)}
    confirmDisabled={!review.data || review.isFetching || review.isError || blocked || conflictingReview}
    onCancel={onClose}
    onConfirm={() => {
      if (!review.data || blocked || conflictingReview) return;
      const body = remove.variables?.body ?? {
        items: review.data.map(item => ({ id: item.id, expectedAgentIds: item.agents.map(agent => agent.id) })),
      };
      remove.mutate({ body, reconcileFirst: Boolean(remove.variables) });
    }}
  >
    <Alert severity="warning">
      The selected Chats, their history, and the Agents listed below will be permanently deleted.
      Working-folder files and Project-level artifacts are retained.
      Stop active Agents before deleting their Chats.
    </Alert>
    {review.isFetching ? <Stack direction="row" spacing={1} sx={{ alignItems: "center", mt: 1.5 }}>
      <CircularProgress size={18} />
      <Typography variant="body2">Checking affected Agents…</Typography>
    </Stack> : null}
    {review.data ? <>
      <Typography variant="subtitle2" sx={{ mt: 1.5 }}>Selected Chats and affected Agents</Typography>
      <Box component="ul" sx={{ maxHeight: 260, overflowY: "auto", pl: 2.5, my: 0.5 }}>
        {chats.map(chat => {
          const preview = previewById.get(chat.id);
          return <Box component="li" key={chat.id} sx={{ mb: 0.75 }}>
            <Typography variant="body2">{chat.title} · {chat.projectLabel}</Typography>
            <Typography variant="caption" color={preview?.refusal ? "error.main" : "text.secondary"}>
              {preview?.refusal ?? (preview?.agents.length
                ? preview.agents.map(agent => agent.handle ? `${agent.title} · @${agent.handle}` : agent.title).join(", ")
                : "No assigned Agents")}
            </Typography>
          </Box>;
        })}
      </Box>
    </> : null}
  </ResourceDeletionDialog>;
}
