import { branchAdmissionHoldActivationSql, transitionUnsubmittedActivationSql, type AgentStore } from "@ponderosa/agents";

export interface AssistantMemoryRetirement {
  run_id: string;
  source_id: string;
  agent_id: string;
  project_id: string;
  chat_id: string;
  fencing_token: number;
  provider_session_id: string;
  authorization_hash: string;
  old_hash: string;
  retired_hash: string;
  replacement_id: string | null;
  replacement_hash: string | null;
  cutoff_ordinal: number | null;
  pending_delivery_cutoff?: string[];
}

export function assistantMemoryRetirements(store: AgentStore, agentId: string, sessionId: string) {
  return (store.sqlite.prepare(`SELECT e.assistant_retirement_json AS receipt FROM scheduler_runs r
    JOIN memory_exposure_runs e ON e.run_id=r.id
    WHERE r.agent_id=? AND r.provider_session_id=? AND e.assistant_retirement_json IS NOT NULL
    ORDER BY r.fencing_token LIMIT 2`).all(agentId,sessionId) as Array<{receipt:string}>)
    .map(row=>JSON.parse(row.receipt) as AssistantMemoryRetirement);
}

export function unfinishedAssistantMemoryRetirement(store: AgentStore, agentId: string, projectId: string) {
  return Boolean(store.sqlite.prepare(`SELECT 1 FROM scheduler_runs original
    JOIN memory_exposure_runs receipt ON receipt.run_id=original.id
    WHERE original.agent_id=? AND original.project_id=? AND receipt.assistant_retirement_json IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM scheduler_runs later
        WHERE later.agent_id=original.agent_id AND later.project_id=original.project_id
         AND later.scope_key=original.scope_key AND later.fencing_token>original.fencing_token
         AND later.status='completed' AND later.prompt_injection_state='injected'
         AND later.provider_session_id<>original.provider_session_id)
    LIMIT 1`).get(agentId,projectId));
}

export function afterAssistantMemoryHistoryFloor(store: AgentStore, projectId: string, floor: number, eventId?: string) {
  return !floor || Boolean(eventId && store.sqlite.prepare(`SELECT 1 FROM compaction_history_messages
    WHERE project_id=? AND communication_event_id=? AND canonical_ordinal>?`).get(projectId,eventId,floor));
}

const directAssistantInput = `FROM agent_activations a
    JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='communication'
    JOIN runtime_communications communication ON communication.id=source.source_id AND communication.project_id=a.project_id
    WHERE a.agent_id=? AND a.project_id=? AND a.scope_key=? AND a.kind='human_message'
      AND json_extract(communication.payload_json,'$.communication.intent')='user_dm'
      AND json_extract(communication.payload_json,'$.communication.sender.kind')='user'
      AND json_extract(communication.payload_json,'$.communication.audience.kind')='user_agent'
      AND json_extract(communication.payload_json,'$.communication.audience.agentId')=a.agent_id
      AND json_extract(communication.payload_json,'$.communication.conversationId')=?`;

export function assistantMemoryRefreshInput(store: AgentStore, activationId: string, agentId: string, projectId: string, chatId: string) {
  return Boolean(store.sqlite.prepare(`SELECT 1 ${directAssistantInput} AND a.id=?`)
    .get(agentId,projectId,`conversation:${chatId}`,chatId,activationId));
}

export function oldestAssistantMemoryRefreshInput(store:AgentStore,agentId:string,projectId:string,chatId:string,engine:string) {
  const row=store.sqlite.prepare(`SELECT a.id ${directAssistantInput}
    AND coalesce(json_extract(a.payload_json,'$.dispatch.engine'),?)=?
    AND ${transitionUnsubmittedActivationSql('a')}
    AND NOT ${branchAdmissionHoldActivationSql(store.sqlite,'a')}
    AND NOT EXISTS (SELECT 1 FROM activation_sources hold WHERE hold.activation_id=a.id AND hold.source_kind IN
      ('task_decision_repair_wait','task_reply_repair_wait','branch_schedule_update','settings_transition_hold','reviewed_steering'))
    ORDER BY a.created_at,a.rowid LIMIT 1`).get(agentId,projectId,`conversation:${chatId}`,chatId,engine,engine) as {id:string}|undefined;
  return row?.id;
}
