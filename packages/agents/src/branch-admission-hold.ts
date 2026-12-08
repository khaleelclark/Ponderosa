import type Database from "better-sqlite3";
import { requestSourceLineageBody } from "./coordination-v3-request-lineage.js";

const heldBranches = new WeakMap<Database.Database, string>();

/** A host-owned startup setting, installed before leasing or source startup. */
export function configureBranchAdmissionHold(db: Database.Database, branchId: string | undefined): void {
  if (branchId === undefined) { heldBranches.delete(db); return; }
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(branchId) ||
      !db.prepare("SELECT 1 FROM branches WHERE id=? AND deleting=0").get(branchId)) {
    throw new Error("PONDEROSA_BRANCH_ADMISSION_HOLD must name an existing Branch ID.");
  }
  heldBranches.set(db, branchId);
}

export function branchAdmissionHeld(db: Database.Database, branchId: string | null | undefined): boolean {
  return Boolean(branchId && heldBranches.get(db) === branchId);
}

export function branchAdmissionHoldBranchSql(db: Database.Database, branch: string): string {
  const id = heldBranches.get(db);
  return id ? `${branch}='${id}'` : "0";
}

function executionHeldSql(execution: string, branch: string): string {
  return `EXISTS (WITH RECURSIVE owners(id, branch_id, parent_execution_id) AS (
    SELECT id, branch_id, parent_execution_id FROM branch_executions WHERE id=${execution}
    UNION
    SELECT e.id, e.branch_id, e.parent_execution_id FROM branch_executions e
      JOIN owners child ON e.id=child.parent_execution_id
  ) SELECT 1 FROM owners WHERE branch_id=${branch})`;
}

export function branchAdmissionHoldsExecution(db: Database.Database, executionId: string): boolean {
  const branch = heldBranches.get(db);
  return Boolean(branch && db.prepare(`SELECT 1 WHERE ${executionHeldSql("@execution", "@branch")}`)
    .get({execution: executionId, branch}));
}

function scopeHeldSql(agent: string, scope: string, branch: string): string {
  return `EXISTS (SELECT 1 FROM conversations c
    WHERE (c.id=(SELECT conversation_id FROM agents WHERE id=${agent})
      OR c.id=CASE WHEN ${scope} LIKE 'conversation:%' THEN substr(${scope},14) END)
    AND (c.branch_id=${branch} OR (c.branch_id IS NULL AND c.id=(SELECT chat_id FROM branches WHERE id=${branch}))
      OR (c.branch_execution_id IS NOT NULL AND ${executionHeldSql("c.branch_execution_id", branch)})))`;
}

export function branchAdmissionHoldsAgent(db: Database.Database, agentId: string, scopeKey?: string): boolean {
  const branch = heldBranches.get(db);
  return Boolean(branch && db.prepare(`SELECT 1 WHERE ${scopeHeldSql("@agent", "@scope", "@branch")}`)
    .get({agent: agentId, scope: scopeKey ?? null, branch}));
}

/** SQL aliases are internal constants. The configured literal is a validated UUID. */
export function branchAdmissionHoldActivationSql(db: Database.Database, activation: string): string {
  const id = heldBranches.get(db);
  if (!id) return "0";
  const branch = `'${id}'`;
  return `(${scopeHeldSql(`${activation}.agent_id`, `${activation}.scope_key`, branch)}
    OR EXISTS (WITH task_wake_sources AS (
      SELECT * FROM activation_sources WHERE activation_id=${activation}.id
    ), ${requestSourceLineageBody("task_wake_sources")}
    SELECT 1 FROM (
      SELECT attempt.id, attempt.step_execution_id FROM request_source_lineage lineage
      JOIN branch_attempts attempt ON attempt.id=substr(lineage.request_id,8)
        AND attempt.request_id=lineage.request_id
      WHERE lineage.request_id LIKE 'branch:%'
      UNION ALL
      SELECT attempt.id, attempt.step_execution_id FROM task_wake_sources source
      JOIN branch_attempts attempt ON attempt.id=source.source_id WHERE source.source_kind='branch_guidance'
    ) source_attempt JOIN branch_step_executions step ON step.id=source_attempt.step_execution_id
    WHERE ${executionHeldSql("step.execution_id", branch)})
    OR EXISTS (SELECT 1 FROM activation_sources source JOIN trigger_occurrences occurrence ON occurrence.id=source.source_id
      WHERE source.activation_id=${activation}.id AND source.source_kind='branch_schedule_update'
        AND (occurrence.branch_id=${branch} OR ${executionHeldSql("occurrence.branch_execution_id", branch)})))`;
}

export function branchAdmissionHoldsRun(db: Database.Database, runId: string): boolean {
  return heldBranches.has(db) && Boolean(db.prepare(`SELECT 1 FROM scheduler_run_activations attached
    JOIN agent_activations a ON a.id=attached.activation_id
    WHERE attached.run_id=? AND ${branchAdmissionHoldActivationSql(db, "a")} LIMIT 1`).get(runId));
}
