import type {AgentStore} from "@ponderosa/agents";
import type {AssistantCorrectionChoice, AssistantTaskOwner} from "@ponderosa/core";

export function correctionExchangeForAnswer(sqlite: AgentStore["sqlite"], owner: AssistantTaskOwner, answerId: string) {
  // An acknowledged sibling question is independent even while its reply is pending.
  // An intervening reply must have its own exact same-Run or recovery receipt.
  const row = sqlite.prepare(`
    SELECT question.communication_event_id questionId,
      json_extract(clarification.payload_json,'$.assistantCorrectionSourceEventId') sourceId,
      json_extract(clarification.payload_json,'$.assistantCorrectionChoices') choices
    FROM messages answer
    JOIN messages question ON question.agent_id=answer.agent_id AND question.role='assistant' AND question.seq<answer.seq
    JOIN runtime_communications clarification ON clarification.id=question.communication_event_id
      AND clarification.project_id=? AND json_extract(clarification.payload_json,'$.assistantCorrectionSourceEventId') IS NOT NULL
    JOIN required_reply_obligations reply ON reply.satisfied_communication_id=clarification.id
      AND reply.agent_id=answer.agent_id AND reply.project_id=clarification.project_id AND reply.scope_key=? AND reply.state='satisfied'
    JOIN agent_activations activation ON activation.id=reply.source_activation_id AND activation.kind='human_message'
      AND activation.agent_id=reply.agent_id AND activation.project_id=reply.project_id AND activation.scope_key=reply.scope_key
      AND json_extract(activation.payload_json,'$.assistantForegroundInput')=1
      AND json_extract(activation.payload_json,'$.communication.eventId')=COALESCE(
        json_extract(clarification.payload_json,'$.assistantCorrectionAnswerEventId'),
        json_extract(clarification.payload_json,'$.assistantCorrectionSourceEventId'))
    JOIN messages anchor ON anchor.agent_id=answer.agent_id AND anchor.role='user' AND anchor.seq<question.seq
      AND anchor.communication_event_id=json_extract(activation.payload_json,'$.communication.eventId')
    WHERE answer.agent_id=? AND answer.role='user' AND answer.communication_event_id=?
      AND NOT EXISTS(SELECT 1 FROM messages intervening WHERE intervening.agent_id=answer.agent_id
        AND intervening.seq>anchor.seq AND intervening.seq<answer.seq
        AND (intervening.role='user' OR intervening.seq>question.seq)
        AND NOT EXISTS (
          SELECT 1 FROM scheduler_prompt_injections publication
          JOIN json_each(publication.activation_ids_json) member
          JOIN agent_activations sibling ON sibling.id=member.value AND sibling.kind='human_message'
            AND sibling.project_id=reply.project_id AND sibling.agent_id=reply.agent_id AND sibling.scope_key=reply.scope_key
            AND json_extract(sibling.payload_json,'$.assistantForegroundInput')=1
            AND json_extract(sibling.payload_json,'$.assistantCorrectionNeedsTarget') IS NOT 1
          JOIN required_reply_obligations separate ON separate.run_id=publication.run_id AND separate.source_activation_id=sibling.id
            AND separate.project_id=reply.project_id AND separate.agent_id=reply.agent_id AND separate.scope_key=reply.scope_key
          JOIN messages sibling_input ON sibling_input.agent_id=answer.agent_id AND sibling_input.role='user'
            AND sibling_input.communication_event_id=json_extract(sibling.payload_json,'$.communication.eventId')
            AND sibling_input.seq<question.seq AND substr(rtrim(sibling_input.text),-1) IN ('?','？')
          LEFT JOIN agent_activations recovery ON recovery.id=separate.recovery_activation_id
            AND separate.state='superseded' AND separate.delivery_phase='initial'
            AND recovery.kind='required_reply_recovery' AND recovery.project_id=separate.project_id
            AND recovery.agent_id=separate.agent_id AND recovery.scope_key=separate.scope_key
            AND recovery.dedupe_key='required-reply-recovery:'||separate.run_id||':'||sibling.id
            AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.sourceRunId')=separate.run_id
            AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.sourceActivationId')=sibling.id
            AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.attempt')=separate.attempt_count+1
            AND EXISTS (SELECT 1 FROM activation_sources lineage WHERE lineage.activation_id=recovery.id
              AND lineage.source_kind='required_reply' AND lineage.source_id=separate.run_id||':'||sibling.id)
          LEFT JOIN required_reply_obligations recovered ON recovered.source_activation_id=recovery.id
            AND recovered.run_id<>separate.run_id AND recovered.state='satisfied'
            AND recovered.project_id=separate.project_id AND recovered.agent_id=separate.agent_id
            AND recovered.scope_key=separate.scope_key AND recovered.delivery_phase='initial'
            AND recovered.reply_authority_json=separate.reply_authority_json
            AND recovered.attempt_count=separate.attempt_count+1
            AND EXISTS (SELECT 1 FROM scheduler_run_activations attached
              JOIN scheduler_prompt_injections accepted ON accepted.run_id=attached.run_id AND accepted.state='acknowledged'
              JOIN json_each(accepted.activation_ids_json) recovery_member ON recovery_member.value=attached.activation_id
              WHERE attached.run_id=recovered.run_id AND attached.activation_id=recovery.id)
          LEFT JOIN runtime_communications output ON intervening.role='assistant'
            AND intervening.seq>sibling_input.seq
            AND output.id=intervening.communication_event_id
            AND output.id=CASE WHEN separate.state='satisfied'
            THEN separate.satisfied_communication_id ELSE recovered.satisfied_communication_id END
            AND output.project_id=reply.project_id AND output.id<>question.communication_event_id
            AND json_extract(output.payload_json,'$.assistantCorrectionSourceEventId') IS NULL
            AND json_array_length(output.payload_json,'$.requiredReplySourceActivationIds')=1
            AND json_extract(output.payload_json,'$.requiredReplySourceActivationIds[0]')=
              CASE WHEN separate.state='satisfied' THEN sibling.id ELSE recovery.id END
          WHERE publication.id=json_extract(clarification.payload_json,'$.assistantCorrectionPromptId')
            AND publication.run_id=reply.run_id AND publication.state='acknowledged'
            AND sibling.id<>activation.id
            AND (intervening.seq=sibling_input.seq OR output.id IS NOT NULL)
        ))
    LIMIT 1
  `).get(owner.projectId,"conversation:"+owner.conversationId,owner.agentId,answerId) as
    {sourceId:string;questionId:string;choices:string|null} | undefined;
  if (row) return {sourceId:row.sourceId,questionId:row.questionId,answerId,
    choices:row.choices ? JSON.parse(row.choices) as AssistantCorrectionChoice[] : undefined};
}

// Undefined is a separate message; an empty selection is an unusable answer to this question.
export function correctionSelectionForAnswer(choices: AssistantCorrectionChoice[] | undefined, text: string) {
  const normalize = (value: string) => value.trim().replace(/[.!?。！？]+$/u,"").trim().toLowerCase();
  const answer = normalize(text);
  if (!answer || !choices?.length) return;
  const short = answer.replace(/^the\s+/u,"");
  const ordinal = /^(?:option\s+|#)?([1-9]\d*)(st|nd|rd|th)?$/u.exec(short);
  const number = ordinal ? Number(ordinal[1]) : 0;
  // The tool offers at most ten choices.
  const suffix = ["th","st","nd","rd"][number] ?? "th";
  const index = ordinal
    ? !ordinal[2] || ordinal[2] === suffix ? number-1 : -1
    : ["first","second","third","fourth","fifth","sixth","seventh","eighth","ninth","tenth"].indexOf(short.replace(/\s+one$/u,""));
  const explicit = choices.filter((choice,i) => i === index || answer === normalize(choice.label) ||
    short === normalize(choice.label) || answer === choice.taskId.toLowerCase());
  if (explicit.length) return explicit;
  // Keep invalid ordinals and explicit option labels in the exchange without
  // treating open-ended questions or free-form instructions as selections.
  if (ordinal || index >= 0 || short === "option" || /^(?:option\s+[\p{L}\p{N}#._-]+(?:\s+[\p{L}\p{N}#._-]+){0,2}|#?[-+]?\d[\d.]*[a-z]{0,5})$/iu.test(short)) return [];
  const abbreviations = choices.filter(choice => short.length >= 2 && normalize(choice.label).startsWith(short));
  if (abbreviations.length) return abbreviations;
}
