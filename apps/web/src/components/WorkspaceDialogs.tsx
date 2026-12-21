import type { ConversationDto } from "@ponderosa/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { queryKeys } from "../queryKeys";
import { TextInputDialog } from "./ConfirmationDialogs";
import { ChatDeletionDialog } from "./ChatDeletionDialog";
import { useMutationNotification } from "./MutationNotifications";
import { deletionCleanupNotice } from "./deletionCleanupNotice";

export type SidebarConversationAction = {
  kind: "rename" | "delete";
  conversation: ConversationDto;
};

export function SidebarConversationDialogs({
  action,
  onClose,
  onRenamed,
  onDeleted,
}: {
  action?: SidebarConversationAction;
  onClose(): void;
  onRenamed(conversation: ConversationDto): void;
  onDeleted(conversation: ConversationDto): void;
}): JSX.Element {
  const queryClient = useQueryClient();
  const notify = useMutationNotification();
  const rename = useMutation({
    mutationFn: ({ conversation, title }: { conversation: ConversationDto; title: string }) =>
      api.updateConversation(conversation.id, { title }),
    onSuccess: (_updated, { conversation }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.conversations.project(conversation.projectId) });
      onRenamed(conversation);
    },
  });
  const remove = useMutation({
    mutationFn: ({ conversation, expectedAgentIds }: { conversation: ConversationDto; expectedAgentIds: string[] }) =>
      api.deleteConversation(conversation.id, expectedAgentIds),
    onSuccess: (result, { conversation }) => {
      const message = deletionCleanupNotice("Chat", result);
      if (message) notify({ message, severity: "warning", persistent: true, key: `chat-cleanup:${conversation.id}` });
      void queryClient.invalidateQueries({ queryKey: queryKeys.conversations.project(conversation.projectId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.project(conversation.projectId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceDirectory.kind("conversation") });
      if (result.deleted) onDeleted(conversation);
      else onClose();
    },
    onError: (_error, { conversation }) => {
      void queryClient.invalidateQueries({ queryKey: ["chat-deletion-agents", conversation.id] });
    },
  });

  return (
    <>
      <TextInputDialog
        open={action?.kind === "rename"}
        title="Rename Chat"
        label="Chat Name"
        initialValue={action?.conversation.title ?? ""}
        confirmLabel="Save"
        pendingLabel="Saving…"
        pending={rename.isPending}
        error={rename.isError ? String(rename.error) : undefined}
        validate={(value) => value.trim() ? undefined : "Enter a Chat name."}
        onCancel={() => {
          rename.reset();
          onClose();
        }}
        onConfirm={(title) => {
          if (action?.kind === "rename") rename.mutate({ conversation: action.conversation, title: title.trim() });
        }}
      />
      <ChatDeletionDialog
        open={action?.kind === "delete"}
        conversation={action?.conversation}
        pending={remove.isPending}
        error={remove.isError ? String(remove.error) : undefined}
        onClose={() => {
          remove.reset();
          onClose();
        }}
        onDelete={(expectedAgentIds) => {
          if (action?.kind === "delete") remove.mutate({ conversation: action.conversation, expectedAgentIds });
        }}
      />
    </>
  );
}
