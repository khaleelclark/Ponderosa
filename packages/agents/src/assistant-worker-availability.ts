import type { AgentDto } from "@ponderosa/core";
import type Database from "better-sqlite3";

const unsettled = "'open','in_progress','waiting_dependency','awaiting_answer','outcome_unknown'";

/** Check inside the transaction that assigns or retires the Agent. */
export function assistantWorkerAvailable(
  db: Database.Database, worker: Pick<AgentDto,"id"|"projectId"|"conversationId">,
): boolean {
  return !db.prepare(`
    SELECT 1 FROM assistant_worker_retirements WHERE agent_id=@agent
    UNION ALL SELECT 1 FROM scheduler_runs WHERE agent_id=@agent AND status IN ('leased','running')
    UNION ALL SELECT 1 FROM agent_activations WHERE agent_id=@agent AND state IN ('pending','retry_pending','attached')
    UNION ALL SELECT 1 FROM coordination_requests WHERE recipient_agent_id=@agent
      AND state IN (${unsettled})
    UNION ALL SELECT 1 FROM coordination_requests WHERE requester_agent_id=@agent AND project_id=@project
      AND (conversation_id=@chat OR conversation_id IS NULL) AND state IN (${unsettled})
    UNION ALL SELECT 1 FROM coordination_joins WHERE owner_agent_id=@agent AND state='open'
    UNION ALL SELECT 1 FROM communication_v4_next_run_recipients WHERE agent_id=@agent AND state='pending'
    UNION ALL SELECT 1 FROM agent_run_pauses WHERE agent_id=@agent AND state IN ('paused','resume_requested')
    UNION ALL SELECT 1 FROM context_rollovers WHERE agent_id=@agent
      AND state IN ('requested','handoff_committed','session_retiring','continuation_ready','outcome_unknown')
    UNION ALL SELECT 1 FROM provider_context_recovery_requests WHERE agent_id=@agent AND state='unsupported_fenced'
    UNION ALL SELECT 1 FROM agents WHERE manager_agent_id=@agent AND deleted_at IS NULL
    LIMIT 1
  `).get({agent:worker.id,project:worker.projectId,chat:worker.conversationId});
}
