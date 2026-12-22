import type { ChatFollowLatest } from "./contracts";
import {attachmentsOutsideVisualizations} from "./messageMarkdown";
import { OutgoingMessageRow } from "./OutgoingMessage";
import {ConversationChromeContext} from "../ConversationChromeContext";
import {AssistantActivity} from "../AssistantActivity";
import {AssistantIcon} from "../AssistantIcon";
import {ChatDecisionPanel} from "../decisions/ChatDecisionPanel";
import { Alert, Box, Button, ButtonBase, Chip, Typography } from "@mui/material";
import type {
  AgentActivityDto,
  ConversationDecisionEventDto,
  DecisionDto,
  AgentRunDto,
  MessageDto,
  OperatorProfileDto,
  ResponseFileActivityDto,
  RunOutputDto,
} from "@ponderosa/core";
import { DecisionCard } from "../decisions/DecisionCard";
import { Fragment, memo, useMemo, useContext, useRef } from "react";
import { CopyMessageButton } from "../CopyMessageButton";
import { MessageDeliveryStatus } from "../MessageDeliveryStatus";
import { MessageRequestAction } from "../MessageRequestAction";
import { buildActivityStream, groupActivityByRun } from "../activity/activityStream";
import { AgentWorkReceipt } from "./AgentWorkReceipt";
import { hasVisibleReceiptActivity } from "./receiptActivityEntries";
import { ChatMessageFrame } from "./ChatMessageFrame";
import {useTextReplyProjection,ReplyReadFeedback,LiveReplyText} from "./useTextReplyProjection";
import { LiveAgentProgress } from "./LiveAgentProgress";
import { ChatSurface } from "./ChatSurface";
import {
  ChatMessageBody,
  CommunicationDocumentCard,
  fileOwnerForMessage,
  authoredAgentMentionForHandle,
  chatMessageLayoutKey,
  communicationVisibleText,
  individualChatSenderLabel,
  linkPreviewScopeForMessage,
  resolveMessageMentionText,
  showBroadcastBadge,
  stripDocumentPrefixText,
} from "./ChatMessages";
import type { LinkPreviewScope } from "./ChatMessages";
import { projectAgentChat } from "./agentChatProjection";
import { ReadAloudControls } from "../speech/ReadAloudControls";
import { DecisionResponseMessage } from "../decisions/DecisionResponseMessage";

function CommunicationSourceLink({
  message,
  outgoing,
  onOpen,
}: {
  message: MessageDto;
  outgoing: boolean;
  onOpen(message: MessageDto): void;
}): JSX.Element | null {
  if (message.communicationIntent === "broadcast") {
    if (!showBroadcastBadge(
      message.communicationIntent,
      message.communicationEventId,
    )) return null;
    return (
      <Chip
        size="small"
        variant="outlined"
        label="Broadcast"
        clickable
        onClick={() => onOpen(message)}
        aria-label="Broadcast. Open source message."
      />
    );
  }
  const sourceLabel = outgoing ? "to Team Chat" : "via Team Chat";
  return (
    <ButtonBase
      onClick={() => onOpen(message)}
      aria-label={`${sourceLabel}. Open source message.`}
      sx={{
        minWidth: 0,
        p: 0,
        color: "text.secondary",
        borderRadius: 0.5,
        fontSize: "0.71875rem",
        fontWeight: 500,
        lineHeight: 1.35,
        whiteSpace: "nowrap",
        "&:hover": {
          color: "primary.light",
          textDecoration: "underline",
          textUnderlineOffset: "2px",
        },
      }}
    >
      {sourceLabel}
    </ButtonBase>
  );
}

function visibleAgentMessageText(message: MessageDto, fixedRecipientAgentId?:string): string {
  const text = stripDocumentPrefixText(
    message.text,
    Boolean(message.document),
  );
  return communicationVisibleText({
    text,
    intent: message.communicationIntent,
    fromAgent: Boolean(message.authorAgentId),
    agentMentions: message.agentMentions,
    fixedRecipientAgentId,
  });
}

function ChatPaneComponent({
  active=true,
  messages,
  decisionEvents = [],
  pendingDecisions = [],
  conversationId,
  agentName = "Agent",
  agentNameForId,
  agentIdForHandle,
  onOpenAgent,
  onOpenMessageSource,
  onCommunicationVisible,
  onScrollPositionChange,
  previewScope,
  scrollStorageKey,
  readingPosition,
  operatorProfile,
  projectId,
  fileOwnerAgentId,
  activity = [],
  runOutput = [],
  runs = [],
  activeExecutionId,
  replyQueued,
  replyPreparationRunId,
  pausedRunId,
  projectRoot,
  onOpenFile,
  focusId,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  historyError,
}: {
  active?:boolean;
  messages: MessageDto[];
  decisionEvents?: ConversationDecisionEventDto[];
  pendingDecisions?: DecisionDto[];
  conversationId?: string;
  agentName?: string;
  agentNameForId?(agentId: string): string | undefined;
  agentIdForHandle?(handle: string): string | undefined;
  onOpenAgent?(agentId: string): void;
  onOpenMessageSource?(message: MessageDto): void;
  onCommunicationVisible?(
    communicationEventId: string | undefined,
    visible: boolean,
  ): void;
  onScrollPositionChange?(element: HTMLElement, nearBottom: boolean): void;
  previewScope?: LinkPreviewScope;
  scrollStorageKey?: string;
  readingPosition?: ChatFollowLatest["readingPosition"];
  operatorProfile?: OperatorProfileDto;
  projectId?: string;
  fileOwnerAgentId?: string;
  activity?: AgentActivityDto[];
  runOutput?: RunOutputDto[];
  runs?: AgentRunDto[];
  activeExecutionId?: string;
  replyQueued?: boolean;
  replyPreparationRunId?: string;
  pausedRunId?: string;
  projectRoot?: string;
  onOpenFile?(file: ResponseFileActivityDto): void;
  focusId?: string;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?(): void;
  historyError?: string;
}): JSX.Element {
  const conversationChrome=useContext(ConversationChromeContext);
  const assistantMessages=Boolean(conversationChrome?.assistantAgentId && conversationChrome.assistantAgentId===fileOwnerAgentId);
  const agentChat = useMemo(
    () => projectAgentChat(messages, runs),
    [messages, runs],
  );
  const chatMessages = agentChat.messages;
  const replyRows=useTextReplyProjection(chatMessages,projectId??'',JSON.stringify([projectId,fileOwnerAgentId,scrollStorageKey]),{active:active!==false&&Boolean(projectId),agentId:fileOwnerAgentId});
  const foregroundStatus = (() => {
    if (!assistantMessages || !active || pausedRunId) return;
    if (replyPreparationRunId) {
      if (pendingDecisions.some(decision => decision.runId === replyPreparationRunId || decision.coordinationRunId === replyPreparationRunId) ||
          runs.some(run => run.id === replyPreparationRunId && run.status !== "running") ||
          replyRows.some(row => row.message.role === "assistant" && row.message.executionId === replyPreparationRunId)) return;
      let latest: AgentActivityDto | undefined;
      for (const item of activity) {
        if (item.executionId !== replyPreparationRunId || item.agentId !== fileOwnerAgentId ||
            !["command", "tool_call", "tool_result", "browser_action"].includes(item.event.type)) continue;
        if (!latest || item.seq > latest.seq) latest = item;
      }
      if (latest?.event.type === "command") return `${agentName} is running a command`;
      if (latest?.event.type === "tool_call") {
        return /^(?:read|search|web)(?:[ _-]|$)/iu.test(latest.event.name)
          ? `${agentName} is checking a source` : `${agentName} is using a tool`;
      }
      if (latest?.event.type === "browser_action") return `${agentName} is using the browser`;
      if (latest) return `${agentName} is working on your reply`;
      return "Preparing reply";
    }
    if (replyQueued) return "Reply queued";
  })();
  const visibleRunIds = useMemo(
    () => new Set(agentChat.runs.map(run => run.id)),
    [agentChat.runs],
  );
  const visibleActivity = useMemo(
    () =>
      activity.filter(
        item => !item.executionId || visibleRunIds.has(item.executionId),
      ),
    [activity, visibleRunIds],
  );
  const visibleRunOutput = useMemo(
    () =>
      runOutput.filter(segment => visibleRunIds.has(segment.executionId)),
    [runOutput, visibleRunIds],
  );
  const activityEntries = useMemo(
    () =>
      buildActivityStream({
        activity: visibleActivity,
        runOutput: visibleRunOutput,
        runs: agentChat.runs,
        messages: chatMessages,
        ...(activeExecutionId && visibleRunIds.has(activeExecutionId)
          ? { activeExecutionId }
          : {}),
      }),
    [
      activeExecutionId,
      agentChat.runs,
      chatMessages,
      visibleActivity,
      visibleRunIds,
      visibleRunOutput,
    ],
  );
  const activityByRun = useMemo(() => groupActivityByRun(activityEntries), [activityEntries]);
  const unscopedActivity = activityByRun.get("unscoped") ?? [];
  const messageByCommunicationId = useMemo(
    () =>
      new Map(
        chatMessages.flatMap(message =>
          message.communicationEventId
            ? [[message.communicationEventId, message] as const]
            : [],
        ),
      ),
    [chatMessages],
  );
  const workOwner=JSON.stringify([projectId,fileOwnerAgentId,scrollStorageKey,assistantMessages]);
  const workAnchors=useRef({owner:workOwner,rows:new Map<string,string>()});
  if(workAnchors.current.owner!==workOwner)workAnchors.current={owner:workOwner,rows:new Map()};
  const runPlacement = useMemo(() => {
    const lastResponseByRunId = new Map<string, MessageDto>();
    const candidates=assistantMessages ? replyRows.map(row=>({...row.message,id:row.key,createdAt:row.at})) : chatMessages;
    const candidateKeys=new Set(candidates.map(message=>message.id));
    for(const [run,key] of workAnchors.current.rows)if(!candidateKeys.has(key))workAnchors.current.rows.delete(run);
    for (const message of candidates) {
      if (message.role !== "assistant" || !message.executionId || assistantMessages && message.authorAgentId!==fileOwnerAgentId) continue;
      const current = lastResponseByRunId.get(message.executionId);
      if (
        !current ||
        (assistantMessages
          ? message.id===workAnchors.current.rows.get(message.executionId) || current.id!==workAnchors.current.rows.get(message.executionId) && current.createdAt.localeCompare(message.createdAt)>0
          : current.createdAt.localeCompare(message.createdAt)<=0)
      ) {
        lastResponseByRunId.set(message.executionId, message);
      }
    }

    const afterMessage = new Map<string, AgentRunDto[]>();
    const standalone: AgentRunDto[] = [];
    for (const run of agentChat.runs) {
      const response = lastResponseByRunId.get(run.id);
      const request = run.communicationEventId
        ? messageByCommunicationId.get(run.communicationEventId)
        : undefined;
      if (response) {
        if(assistantMessages)workAnchors.current.rows.set(run.id,response.id);
        const placedRuns = afterMessage.get(response.id);
        if (placedRuns) placedRuns.push(run);
        else afterMessage.set(response.id, [run]);
        continue;
      }

      const runEntries = activityByRun.get(run.id) ?? [];
      const hasVisibleActivity = hasVisibleReceiptActivity(runEntries, run.status, assistantMessages);
      const representedByDeliveryStatus =
        request?.role === "user" &&
        Boolean(request.deliveryReceipts?.length) &&
        !hasVisibleActivity;
      if (!representedByDeliveryStatus && (!assistantMessages || Boolean(focusId))) standalone.push(run);
    }
    return { afterMessage, standalone };
  }, [
    activityByRun,
    assistantMessages, replyRows, focusId, fileOwnerAgentId, workOwner,
    agentChat.runs,
    chatMessages,
    messageByCommunicationId,
  ]);
  const decisionCards = useMemo(() => {
    const byId = new Map(decisionEvents.filter(event => event.kind === "decision").map(event => [event.decision.id, event.decision]));
    // Pending questions remain reachable even outside the loaded history page.
    for (const decision of pendingDecisions) if (!byId.has(decision.id)) byId.set(decision.id, decision);
    return [...byId.values()].filter(decision => !(projectId && conversationId && fileOwnerAgentId) || decision.status !== "pending");
  }, [decisionEvents, pendingDecisions, projectId, conversationId, fileOwnerAgentId]);
  const timeline = useMemo(
    () =>
      [
        ...decisionCards.map(decision => ({ kind: "decision" as const, id: `decision:${decision.id}`, createdAt: decision.createdAt, decision })),
        ...decisionEvents.filter(event => event.kind === "decision_response").map(event => ({
          kind: "decision-response" as const, id: event.id, createdAt: event.createdAt, event,
        })),
        ...replyRows.map(row => ({
          kind: "message" as const,
          id: row.key,
          createdAt: row.at,
          message:row.message,
          provisional:row.provisional,
          feedback:row.feedback,
        })),
        ...runPlacement.standalone.map(run => ({
          kind: "run" as const,
          id: `run:${run.id}`,
          createdAt: run.startedAt,
          run,
        })),
        ...(unscopedActivity.length
          ? [{
              kind: "unscoped" as const,
              id: "run:unscoped",
              createdAt: unscopedActivity[0]!.createdAt,
            }]
          : []),
      ].sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          (left.kind === right.kind
            ? left.id.localeCompare(right.id)
            : left.kind === "message"
              ? -1
              : 1),
      ),
    [replyRows, decisionCards, decisionEvents, runPlacement.standalone, unscopedActivity],
  );
  const latestTimelineItem = timeline.at(-1);
  const latestActivity = activityEntries.at(-1);
  const latestRunOutputSeq = visibleRunOutput.reduce(
    (latest, item) => Math.max(latest, item.sourceSeqEnd),
    0,
  );
  const messageLayoutKey = [
    chatMessageLayoutKey(chatMessages),
    timeline.length,
    agentChat.runs.length,
    latestTimelineItem?.id ?? "none",
    latestActivity?.id ?? "none",
    latestRunOutputSeq,
    foregroundStatus ? "reply-indicator" : "",
  ].join(":");

  return (
    <ChatSurface
      overlay={assistantMessages && conversationChrome?.activityOpen && conversationChrome.closeActivity && fileOwnerAgentId ?
        <AssistantActivity agentId={fileOwnerAgentId} agentName={agentName} projectId={projectId} conversationId={conversationId}
          runs={agentChat.runs} activityByRun={activityByRun} chatMessages={chatMessages} pendingDecisions={pendingDecisions.length}
          pausedRunId={pausedRunId} focusRunId={conversationChrome.activityRunId} projectRoot={projectRoot} onOpenFile={onOpenFile} onOpenAgent={onOpenAgent}
          onClose={conversationChrome.closeActivity} /> : undefined}
      bottomPanel={projectId && conversationId && fileOwnerAgentId ? <ChatDecisionPanel projectId={projectId} conversationId={conversationId} agentId={fileOwnerAgentId} decisions={pendingDecisions}
        active={active} focusDecisionId={focusId?.startsWith('decision:') ? focusId.slice(9) : undefined} agentTitle={id => agentNameForId?.(id) ?? agentName} /> : undefined}
      showOutgoingMessage
      outgoingInTimeline
      renderedRowCount={timeline.length}
      canonicalCommunicationIds={chatMessages.map(message => message.communicationEventId)}
      layout="agent"
      layoutKey={messageLayoutKey}
      follow={{
        kind: "latest",
        ...(scrollStorageKey ? { storageKey: scrollStorageKey } : {}),
        readingPosition,
        onPositionChange: onScrollPositionChange,
      }}
      history={{
        kind: "cursor",
        hasEarlier: hasOlder,
        loading: loadingOlder,
        onLoadEarlier: () => onLoadOlder?.(),
      }}
      beforeMessages={historyError ? (
        <Alert
          severity="error"
          action={<Button color="inherit" size="small" onClick={() => onLoadOlder?.()}>Retry</Button>}
          sx={{ m: 1.5 }}
        >
          {historyError}
        </Alert>
      ) : null}
      empty={conversationChrome?<Box sx={{flex:1,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:1.5,p:3,pb:8,textAlign:'center'}}>
       <AssistantIcon sx={{fontSize:36,color:'primary.main',mb:.5}}/>
       <Typography component="h2" sx={{fontSize:{xs:'1.5rem',sm:'1.875rem'},fontWeight:550,letterSpacing:'-.035em'}}>What’s On Your Mind?</Typography>
       <Typography color="text.secondary" sx={{maxWidth:340,fontSize:'.9375rem',lineHeight:1.65}}>Send a message.</Typography>
      </Box>:"Send a message to this agent to start the conversation."}
    >
      <OutgoingMessageRow entries={timeline.map(item => ({
        id:item.id,createdAt:item.createdAt,
        ...(item.kind === "message" ? {communicationEventId:item.message.communicationEventId,creationIdempotencyKey:item.message.creationIdempotencyKey,projectId:projectId??previewScope?.projectId} : {}),
        render:createdAt => {
        if (item.kind === "decision") return <Box key={item.id} id={item.id} data-chat-scroll-row tabIndex={-1}
          sx={{ minWidth: 0, mb: 1.5, outlineOffset: 2 }}><DecisionCard decision={item.decision} /></Box>;
        if (item.kind === "decision-response") return <DecisionResponseMessage key={item.id}
          event={item.event} operatorProfile={operatorProfile} onOpenAgent={onOpenAgent} />;
        if (item.kind === "run") {
          if(conversationChrome&&!assistantMessages&&item.run.status==='completed'&&!focusId)return null;
          return (
            <AgentWorkReceipt
              key={item.id}
              agentName={agentName}
              run={item.run}
              paused={item.run.id === pausedRunId}
              entries={activityByRun.get(item.run.id) ?? []}
              projectId={projectId}
              projectRoot={projectRoot}
              onOpenFile={onOpenFile}
              focusId={focusId}
              assistantMessages={assistantMessages}
              active={item.run.id === activeExecutionId}
            />
          );
        }
        if (item.kind === "unscoped") {
          if(conversationChrome&&!focusId)return null;
          return (
            <AgentWorkReceipt
              key={item.id}
              agentName={agentName}
              entries={unscopedActivity}
              projectId={projectId}
              projectRoot={projectRoot}
              onOpenFile={onOpenFile}
              focusId={focusId}
            />
          );
        }
        const message = item.provisional||item.message.replyStream||item.message.createdAt===createdAt?item.message:{...item.message,createdAt};
        const visibleAgentName = message.authorAgentId
          ? (agentNameForId?.(message.authorAgentId) ?? "Agent")
          : agentName;
        const senderLabel =
          message.role === "user" && operatorProfile
            ? operatorProfile.displayName
            : individualChatSenderLabel(message.role, visibleAgentName);
        const fromUser = message.role === "user";
        const fromSourceChat =
          (message.communicationIntent === "collaboration" ||
            message.communicationIntent === "broadcast") &&
          Boolean(
            message.conversationId &&
              message.communicationEventId &&
              onOpenMessageSource,
          );
        const outgoingTeamMessage =
          fromSourceChat && message.authorAgentId === message.agentId;
        const receivedFromAgent =
          message.communicationIntent === "collaboration" &&
          Boolean(
            message.authorAgentId &&
              message.authorAgentId !== message.agentId,
          );
        const receivedInput = fromUser || receivedFromAgent;
        const visibleText = visibleAgentMessageText(message,conversationChrome?fileOwnerAgentId:undefined);
        const readAloudText = resolveMessageMentionText(
          visibleText,
          message.agentMentions,
        );
        const attachedRuns = (runPlacement.afterMessage.get(assistantMessages?item.id:message.id) ?? []).filter(run=>assistantMessages||!conversationChrome||run.status!=='completed'||Boolean(focusId));
        const workReceipt=attachedRuns.length ? <>{attachedRuns.map(run=><AgentWorkReceipt key={`run:${run.id}`} agentName={agentName} run={run} paused={run.id===pausedRunId} entries={activityByRun.get(run.id)??[]} projectId={projectId} projectRoot={projectRoot} onOpenFile={onOpenFile} focusId={focusId} active={run.id===activeExecutionId} assistantMessages={assistantMessages} inline/>)}</>:undefined;
        return (
          <Fragment key={item.id}>
            <ChatMessageFrame
              assistantMessages={assistantMessages}
              message={{
              id: `message-${message.id}`,
              scrollAnchorKey: item.id,
              historyOrderKey: item.provisional ? undefined : message.createdAt,
              author: fromUser
                ? { kind: "operator", profile: operatorProfile }
                : receivedFromAgent
                  ? {
                      kind: "inbound_agent",
                      name: senderLabel,
                      ...(message.authorAgentId && onOpenAgent
                        ? {
                            onOpen: () =>
                              onOpenAgent(message.authorAgentId!),
                          }
                        : {}),
                    }
                : {
                    kind: "agent",
                    name: senderLabel,
                    ...(message.authorAgentId && onOpenAgent
                      ? {
                          onOpen: () =>
                            onOpenAgent(message.authorAgentId!),
                        }
                      : {}),
                  },
              createdAt: message.createdAt,
              onVisible: !item.provisional&&onCommunicationVisible
                ? (visible) =>
                    onCommunicationVisible(
                      message.communicationEventId,
                      visible,
                    )
                : undefined,
              beforeHeader: assistantMessages?undefined:workReceipt,
              source: fromSourceChat ? (
                <CommunicationSourceLink
                  message={message}
                  outgoing={outgoingTeamMessage}
                  onOpen={onOpenMessageSource!}
                />
              ) : undefined,
              body: item.provisional ? <LiveReplyText text={visibleText} /> : (
                <ChatMessageBody
                  artifactSource={message}
                  document={message.document}
                  text={visibleText}
                  collaborationRecipients={message.communicationIntent === "collaboration" ? message.collaborationRecipients ?? [] : undefined}
                  agentMentions={message.agentMentions}
                  citations={message.citations}
                  collapseLongMessage={receivedInput || message.role === "assistant"}
                  compactMarkdown
                  agentIdForHandle={agentIdForHandle}
                  agentMentionForHandle={handle =>
                    authoredAgentMentionForHandle(
                      handle,
                      message.agentMentions,
                    )
                  }
                  operatorHandle={operatorProfile?.handle}
                  onOpenAgent={onOpenAgent}
                  previewScope={linkPreviewScopeForMessage(
                    message,
                    previewScope,
                  )}
                  projectId={projectId ?? previewScope?.projectId}
                  fileScope={fileOwnerForMessage(message, fileOwnerAgentId)}
                />
              ),
              afterBody: (
                <>
                  {message.document ? (
                    <CommunicationDocumentCard document={message.document} attachments={message.attachments} projectId={projectId} fileScope={fileOwnerForMessage(message, fileOwnerAgentId)} />
                  ) : null}
                </>
              ),
              attachments: item.provisional ? undefined : attachmentsOutsideVisualizations({...message,text:visibleText,projectId,fromAgent:message.role==="assistant"||Boolean(message.authorAgentId)}),
              belowBody: <>{assistantMessages&&focusId?workReceipt:null}{!assistantMessages && message.role === "user" ? <LiveAgentProgress receipts={message.deliveryReceipts} onOpenAgent={onOpenAgent} /> : null}{item.feedback?.length?<ReplyReadFeedback entry={item.feedback} agentTitle={id=>agentNameForId?.(id)??agentName}/>:null}</>,
              attachmentDensity: "compact",
              status:
                (message.role === "user" || message.communicationIntent === "collaboration") && (assistantMessages || message.deliveryReceipts?.length) ? (
                  <MessageDeliveryStatus
                    projectId={projectId ?? previewScope?.projectId}
                    receipts={message.deliveryReceipts}
                    pausedRunId={pausedRunId}
                    recipientName={agentId =>
                      agentNameForId?.(agentId) ?? agentName
                    }
                    onOpenAgent={onOpenAgent}
                    assistantTranscript={assistantMessages}
                    compactSuccess={message.communicationIntent === "user_dm"}
                    compactSuccessTooltip={false}
                  />
                ) : undefined,
              actions: !item.provisional&& (
                <>
                  <CopyMessageButton text={message.communicationIntent === "collaboration" ? message.text : visibleAgentMessageText(message,conversationChrome?fileOwnerAgentId:undefined)} />
                  <MessageRequestAction
                    projectId={projectId}
                    conversationId={message.conversationId}
                    requests={message.coordinationRequests}
                    recipients={message.collaborationRecipients}
                    receipts={message.deliveryReceipts}
                    agentTitle={agentId => agentId ? agentNameForId?.(agentId) ?? "Deleted Agent" : "You"}
                  />
                  {message.role === "assistant" || message.authorAgentId ? (
                    <ReadAloudControls text={readAloudText} source={message.conversationId ?? conversationId ? {
                      conversationId: (message.conversationId ?? conversationId)!,
                      messageId: message.communicationEventId ?? message.id,
                      agentId: fileOwnerAgentId,
                    } : undefined} />
                  ) : null}
                </>
              ),
              }}
            />
          </Fragment>
        );
      }}))}/>
      {foregroundStatus && <Box component="div" role="status" aria-label={foregroundStatus} aria-atomic="true"
        data-chat-scroll-row data-assistant-reply-activity id="assistant-reply-indicator" sx={{alignSelf:"flex-start",minWidth:0,maxWidth:"calc(100% - 32px)",mx:2,my:1}}>
        <ButtonBase aria-haspopup="dialog" onClick={() => conversationChrome?.openActivity?.(replyPreparationRunId)}
          sx={{display:"block",maxWidth:"100%",height:32,px:1.25,borderRadius:2,bgcolor:"action.hover",color:"text.secondary",
            textOverflow:"ellipsis",whiteSpace:"nowrap",overflow:"hidden",typography:"caption"}}>
          {foregroundStatus}
        </ButtonBase>
      </Box>}
    </ChatSurface>
  );
}

/**
 * Agent detail keeps this pane mounted while another local tab is visible.
 * Most tab changes do not alter any chat inputs, so avoid reparsing every
 * Markdown message merely to hide or reveal the preserved pane.
 */
export const ChatPane = memo(ChatPaneComponent);
