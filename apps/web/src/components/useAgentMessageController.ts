import {productApiPath} from "../api/productScope";
import {adoptQueuedMessageReceipt} from "./messageDeliveryReceipts";
import { assistantSubmissionError } from "./chat/composerUtils";
import type { AssetDto, DraftPendingSubmissionDto, EngineDto, SendMessageRequest, SendMessageResponse } from "@ponderosa/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { ApiRequestError } from "../api/types";
import { createClientId } from "../clientId";
import {
  antigravityMessageUnavailableReason,
  effortSelectionIsCompatible,
  speedSelectionIsCompatible,
} from "../conversationEngine";
import { useSendMessage } from "../hooks/useSendMessage";
import { queryKeys } from "../queryKeys";
import {
  discardRecipientUploads,
  fileSelectionFingerprint,
  pendingDraftAttachmentIds,
  recipientUploadCleanupSettled,
  pendingRecipientUploads,
  type RecipientUploads,
  uploadFilesForRecipients,
  withPendingRecipientUploads,
  withPendingRequest,
} from "../conversationRouting";
import { directAgentDeliveryNotice } from "./AgentDetail.helpers";
import {
  selectIdempotentAttempt,
  type IdempotentAttempt,
} from "./idempotentAttempt";
import {
  type QueuedMessageCommandAttemptRegistry,
} from "./queuedMessageCommandAttempts";

import { useQueuedMessageCommandMutation } from "./useQueuedMessageCommandMutation";

interface AgentMessageControllerInput {
  steeringOnly?: boolean;
  agentId: string;
  projectId?: string;
  engine?: EngineDto;
  savedEngine?: string;
  pinnedEngine?: string;
  model: string;
  effort: string;
  speed: string;
  onNotice(value?: string): void;
  onChatSelected(): void;
  onAccepted?(response: SendMessageResponse, delivery: "steer" | "queue"): void;
}

interface AgentMessageSubmissionPrepared {
  agentId: string;
  files: File[];
  request: SendMessageRequest & {
    draftAttachmentIds?: string[];
    draftId?: string;
    draftOwnerId?: string;
  };
  uploads: RecipientUploads<Pick<AssetDto, "id">>;
}

export function useAgentMessageController({
  steeringOnly = false,
  agentId,
  projectId,
  engine,
  savedEngine,
  pinnedEngine,
  model,
  effort,
  speed,
  onNotice,
  onChatSelected,
  onAccepted,
}: AgentMessageControllerInput) {
  const queryClient = useQueryClient();
  const activeAgentId = useRef(agentId);
  activeAgentId.current = agentId;
  const intakeRuntime = useRef({ agentId, savedEngine, pinnedEngine });
  intakeRuntime.current = { agentId, savedEngine, pinnedEngine };
  const sendMessage = useSendMessage();
  const namespace=productApiPath('/api/conversations');
  const queueKey=queryKeys.queuedMessages.agent(agentId);
  const queuedMessagesQuery = useQuery({
    queryKey: queueKey,
    queryFn: () => api.listQueuedAgentMessages(agentId),
  });
  const sendAttempt = useRef<IdempotentAttempt<AgentMessageSubmissionPrepared>>();
  const sendAttempts = useRef(new Map<string, IdempotentAttempt<AgentMessageSubmissionPrepared>>());
  const queuedCommandAttempts = useRef<QueuedMessageCommandAttemptRegistry>(
    new Map(),
  );
  const [queuedMessageFailure, setQueuedMessageFailure] = useState<{
    error: Error;
    deliveryId: string;
    retry(): void;
  }>();
  useEffect(() => {
    setQueuedMessageFailure(undefined);
    queuedCommandAttempts.current.clear();
  }, [agentId]);
  useEffect(() => {
    if (!queuedMessageFailure || queuedMessagesQuery.isFetching || !queuedMessagesQuery.data) return;
    if (!queuedMessagesQuery.data.some(message =>
      message.deliveryId === queuedMessageFailure.deliveryId)) {
      setQueuedMessageFailure(undefined);
    }
  }, [queuedMessageFailure, queuedMessagesQuery.data, queuedMessagesQuery.isFetching]);
  const invalidateQueuedMessages = () =>
    queryClient.invalidateQueries({
      queryKey: queryKeys.queuedMessages.agent(agentId),
    });
  const commandOptions = { owner:`agent:${agentId}`, attempts: queuedCommandAttempts, invalidate: invalidateQueuedMessages, onFailure: setQueuedMessageFailure };
  const cancelQueuedMessage = useQueuedMessageCommandMutation({
    ...commandOptions,
    input: (deliveryId: string) => ({ command: "cancel", deliveryId }),
    dispatch: (deliveryId, { idempotencyKey }) => api.cancelQueuedAgentMessage(agentId, deliveryId, { idempotencyKey }),
  });
  const editQueuedMessage = useQueuedMessageCommandMutation({
    ...commandOptions,
    input: ({ deliveryId, text }: { deliveryId: string; text: string }) => ({ command: "edit", deliveryId, text }),
    dispatch: ({ deliveryId }, { idempotencyKey, canonicalText }) => api.editQueuedAgentMessage(agentId, deliveryId, { text: canonicalText!, idempotencyKey }),
  });
  const steerQueuedMessage = useQueuedMessageCommandMutation({
    ...commandOptions,
    input: (deliveryId: string) => ({ command: "steer", deliveryId }),
    dispatch: (deliveryId, { idempotencyKey }) => api.steerQueuedAgentMessage(agentId, deliveryId, { idempotencyKey }),
  });

  const submitAgentMessage =
    (activeRunDelivery: NonNullable<SendMessageRequest["activeRunDelivery"]>) =>
    (
      text: string,
      files: File[],
      draftAttachmentIds: string[] = [],
      draftOwnerId?: string,
      context?: {
        retryPreparedAttempt?: boolean;
        capturedSubmission?: boolean;
        beforeDispatch?(identity?: {prefix:string;seed:string}): Promise<void>;
        pendingSubmission?: DraftPendingSubmissionDto;
        persistPendingSubmission?(
          value: DraftPendingSubmissionDto,
          retainOnFailure?: boolean,
        ): Promise<void>;
      },
    ) => {
      const sent = (async () => {
        if (steeringOnly) {
          const error = assistantSubmissionError(text, activeRunDelivery === "queue" || context?.pendingSubmission?.request?.runtime.activeRunDelivery === "queue");
          if (error) throw new Error(error);
        }
        let pendingSubmission = context?.pendingSubmission;
        if (pendingSubmission && !pendingSubmission.request && context?.persistPendingSubmission) {
          pendingSubmission = withPendingRequest(pendingSubmission, {
            recipientAgentIds: [agentId],
            runtime: {
              activeRunDelivery,
              ...(engine?.id ? { engine: engine.id } : {}),
              ...(model ? { model } : {}),
              ...(effortSelectionIsCompatible(engine, model, effort) && effort
                ? { effort }
                : {}),
              ...(speed && speedSelectionIsCompatible(engine, model, speed)
                ? { speed }
                : {}),
            },
          });
          await context.persistPendingSubmission(pendingSubmission);
        }
        const exactRuntime = pendingSubmission?.request?.runtime;
        const exactSpeed = exactRuntime
          ? exactRuntime.speed
          : speedSelectionIsCompatible(engine, model, speed) ? speed : undefined;
        const durableId = pendingSubmission?.idempotencyKey;
        const previous = durableId ? sendAttempts.current.get(durableId) : sendAttempt.current;
        const attempt = selectIdempotentAttempt(
          previous,
          context?.retryPreparedAttempt === true,
          () => JSON.stringify({
            agentId,
            text,
            files: fileSelectionFingerprint(files),
            draftAttachmentIds,
            draftOwnerId,
            engine: engine?.id,
            model,
            effort,
            speed,
            activeRunDelivery,
          }),
          () => pendingSubmission?.idempotencyKey ?? createClientId(),
          () => ({
            agentId,
            files: [...files],
            request: {
              text,
              idempotencyKey: "",
              attachmentIds: [],
              ...(pendingDraftAttachmentIds(context?.pendingSubmission, draftAttachmentIds).length
                ? {
                    draftAttachmentIds: pendingDraftAttachmentIds(
                      context?.pendingSubmission,
                      draftAttachmentIds,
                    ),
                    draftId: `agent:${agentId}`,
                    draftOwnerId,
                  }
                : {}),
              engine: exactRuntime ? exactRuntime.engine : engine?.id,
              model: exactRuntime ? exactRuntime.model : model,
              effort: exactRuntime
                ? exactRuntime.effort ?? ""
                : effortSelectionIsCompatible(engine, model, effort) ? effort : "",
              ...(exactSpeed ? { speed: exactSpeed } : {}),
              activeRunDelivery: exactRuntime?.activeRunDelivery ?? activeRunDelivery,
              ...(exactRuntime?.assistantTask ? { assistantTask: true as const } : {}),
            },
            uploads: [],
          }),
        );
        const prepared = attempt.prepared;
        const durableUploads = pendingRecipientUploads(pendingSubmission, "direct-agent");
        if (durableUploads?.length === 1 && durableUploads[0]?.agentId === prepared.agentId) {
          prepared.uploads = durableUploads;
        }
        const assertPreparedIntake = () => {
          const current = intakeRuntime.current.agentId === prepared.agentId
            ? intakeRuntime.current
            : { pinnedEngine, savedEngine };
          const effectiveEngine = current.pinnedEngine ?? prepared.request.engine ?? current.savedEngine;
          if (effectiveEngine !== "antigravity") return;
          const error = antigravityMessageUnavailableReason(
            prepared.request.text,
            prepared.files.length > 0 || Boolean(prepared.request.draftAttachmentIds?.length) ||
              prepared.uploads.some(recipient => recipient.attachments.length > 0),
          );
          if (error) throw new Error(error);
        };
        assertPreparedIntake();
        if (previous && previous !== attempt) {
          await discardRecipientUploads(
            previous.prepared.uploads,
            (recipientId, attachment) =>
              api.deleteAttachment(recipientId, attachment.id),
            error => error instanceof ApiRequestError &&
              recipientUploadCleanupSettled(error.status, error.message),
          );
          assertPreparedIntake();
        }
        if (durableId) sendAttempts.current.set(durableId, attempt);
        else sendAttempt.current = attempt;
        if (
          !prepared.request.draftAttachmentIds?.length &&
          prepared.uploads.length === 0 &&
          prepared.files.length > 0
        ) {
          prepared.uploads = await uploadFilesForRecipients(
            [prepared.agentId],
            prepared.files,
            (recipientId, file) => {
              assertPreparedIntake();
              return api.uploadAttachment(recipientId, file);
            },
            (recipientId, attachment) =>
              api.deleteAttachment(recipientId, attachment.id),
            error => error instanceof ApiRequestError && error.status === 404,
          );
          if (pendingSubmission && context?.persistPendingSubmission) {
            await context.persistPendingSubmission(withPendingRecipientUploads(
              pendingSubmission,
              "direct-agent",
              prepared.uploads,
            ));
          }
        }
        const attachments = prepared.uploads[0]?.attachments ?? [];
        const response = await sendMessage.mutateAsync(
          {
            agentId: prepared.agentId,
            beforeDispatch: async () => {
              assertPreparedIntake();
              await context?.beforeDispatch?.(projectId
                ? { prefix: "user-message", seed: `${projectId}\0${prepared.agentId}\0${attempt.idempotencyKey}` }
                : undefined);
              assertPreparedIntake();
            },
            request: {
              ...prepared.request,
              idempotencyKey: attempt.idempotencyKey,
              attachmentIds: attachments.map(item => item.id),
            },
          },
          {
            onSuccess: response => {
              if(productApiPath('/api/conversations')!==namespace)return;
              if (activeAgentId.current === prepared.agentId) {
                if(!steeringOnly&&prepared.request.activeRunDelivery==='queue'&&response.queued&&response.queuedMessage)
                  adoptQueuedMessageReceipt(queryClient,queueKey,[response.queuedMessage]);
                onAccepted?.(response, prepared.request.activeRunDelivery ?? "steer");
                onNotice(directAgentDeliveryNotice(response, prepared.request.activeRunDelivery ?? "steer"));
              }
              if ("assistantTask" in response) void queryClient.invalidateQueries({queryKey: ["assistant-tasks", prepared.agentId]});
              void queryClient.invalidateQueries({
                queryKey: queryKeys.queuedMessages.agent(prepared.agentId),
              });
              if (projectId) {
                void queryClient.invalidateQueries({
                  queryKey: queryKeys.agents.health(projectId),
                });
              }
            },
          },
        );
        if (durableId) sendAttempts.current.delete(durableId);
        else if (sendAttempt.current === attempt) sendAttempt.current = undefined;
        return response;
      })();
      if (activeAgentId.current === agentId) onChatSelected();
      return sent;
    };

  return {
    cancelQueuedMessage,
    editQueuedMessage,
    queuedMessagesQuery,
    queuedMessageFailure,
    sendMessage,
    steerQueuedMessage,
    submitAgentMessage,
  };
}
