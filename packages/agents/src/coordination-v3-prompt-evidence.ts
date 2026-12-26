import type Database from "better-sqlite3";

/** Existing markers prove a pending claim has never passed its submission boundary. */
export function pendingPromptUnsubmittedSql(attempt: string): string {
  return `(${attempt}.state='pending' AND ${attempt}.submitted_at IS NULL
    AND ${attempt}.acknowledged_at IS NULL AND ${attempt}.provider_turn_id IS NULL)`;
}

/** Orphan recovery can close a never-submitted opening without changing its proof. */
export function openingPromptUnsubmittedSql(attempt: string): string {
  return `(${attempt}.kind='turn' AND ${attempt}.sequence=0
    AND (${pendingPromptUnsubmittedSql(attempt)} OR (
      ${attempt}.state='cancelled' AND ${attempt}.terminal_at IS NOT NULL AND ${attempt}.submitted_at IS NULL
      AND ${attempt}.acknowledged_at IS NULL AND ${attempt}.provider_turn_id IS NULL)))`;
}

/** Cancelled steering is only negative evidence with a receipt for this exact member. */
export function refusedSteeringMemberSql(attempt: string, member: string): string {
  return `(${attempt}.kind='steer' AND ${attempt}.state='cancelled'
    AND ${attempt}.terminal_at IS NOT NULL AND ${attempt}.acknowledged_at IS NULL AND ${attempt}.provider_turn_id IS NULL
    AND EXISTS (SELECT 1 FROM activation_sources proof WHERE proof.activation_id=${member}
      AND proof.source_id=${attempt}.id AND (
        proof.source_kind='steering_not_written' AND ${attempt}.submitted_at IS NULL
        OR proof.source_kind='steering_definitively_refused' AND ${attempt}.submitted_at IS NOT NULL)))`;
}

/** A separate proven refusal may coexist with an exact uninjected opening. */
export function refusedSteeringAttemptSql(attempt: string): string {
  return `(${attempt}.kind='steer' AND json_array_length(${attempt}.activation_ids_json)>0
    AND NOT EXISTS (SELECT 1 FROM json_each(${attempt}.activation_ids_json) member
      JOIN scheduler_runs owner ON owner.id=${attempt}.run_id
      LEFT JOIN agent_activations activation ON activation.id=member.value
      WHERE activation.id IS NULL OR activation.agent_id<>owner.agent_id OR activation.project_id<>owner.project_id
        OR activation.scope_key<>owner.scope_key OR NOT ${refusedSteeringMemberSql(attempt, 'member.value')}))`;
}

/** Keep possible writes out of automatic admission and ordinary Retry. */
export function unresolvedSteeringMemberSql(attempt: string, member: string): string {
  return `(${attempt}.kind='steer' AND (${attempt}.state IN ('submitted','outcome_unknown')
    OR ${attempt}.state='cancelled' AND NOT ${refusedSteeringMemberSql(attempt, member)}))`;
}

/** Avoid a legacy membership scan once the indexed backfill is complete. */
export function unresolvedSteeringForActivationSql(activationId: string, includeUnknownOpening = false): string {
  const unresolved = (member: string) => `(${unresolvedSteeringMemberSql('attempt', member)}
    ${includeUnknownOpening ? "OR attempt.kind='turn' AND attempt.state='outcome_unknown'" : ""})`;
  return `(CASE WHEN (SELECT complete FROM prompt_injection_backfill WHERE singleton=1)=1 THEN EXISTS (
    SELECT 1 FROM prompt_injection_members member JOIN scheduler_prompt_injections attempt ON attempt.id=member.injection_id
    WHERE member.activation_id=${activationId} AND ${unresolved('member.activation_id')}
  ) ELSE EXISTS (
    SELECT 1 FROM scheduler_prompt_injections attempt, json_each(attempt.activation_ids_json) member
    WHERE member.value=${activationId} AND ${unresolved('member.value')}
  ) END)`;
}

/** Return a separately attached pending steer before its Run is fenced or closed.
 * The caller owns the same transaction as the Run transition. */
export function returnPendingSteering(sqlite: Database.Database, runId: string, now: string): void {
  const attempts = sqlite.prepare(`
    SELECT attempt.id, attempt.activation_ids_json
    FROM scheduler_prompt_injections attempt
    WHERE attempt.run_id=? AND attempt.kind='steer' AND ${pendingPromptUnsubmittedSql('attempt')}
      AND EXISTS (SELECT 1 FROM scheduler_prompt_injections opening
        WHERE opening.run_id=attempt.run_id AND opening.kind='turn' AND opening.sequence=0
          AND opening.state='acknowledged' AND opening.submitted_at IS NOT NULL AND opening.acknowledged_at IS NOT NULL)
  `).all(runId) as {id:string;activation_ids_json:string}[];
  const exactMember = sqlite.prepare(`SELECT EXISTS (SELECT 1 FROM activation_sources source
      WHERE source.activation_id=activation.id AND source.source_kind='branch_schedule_update') AS scheduled
    FROM scheduler_run_activations attached JOIN scheduler_runs owner ON owner.id=attached.run_id
    JOIN agent_activations activation ON activation.id=attached.activation_id
    WHERE attached.run_id=? AND attached.activation_id=? AND attached.consumed_at IS NULL
      AND activation.state='attached' AND activation.agent_id=owner.agent_id
      AND activation.project_id=owner.project_id AND activation.scope_key=owner.scope_key
      AND NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections prior, json_each(prior.activation_ids_json) member
        WHERE member.value=activation.id AND prior.id<>? AND NOT ${refusedSteeringMemberSql('prior','member.value')})`);
  const proof = sqlite.prepare("INSERT INTO activation_sources(activation_id,source_kind,source_id) VALUES (?,'steering_not_written',?)");
  const detach = sqlite.prepare("DELETE FROM scheduler_run_activations WHERE run_id=? AND activation_id=? AND consumed_at IS NULL");
  const release = sqlite.prepare(`UPDATE agent_activations SET state=CASE WHEN ? THEN 'cancelled' ELSE 'pending' END,
    updated_at=?,available_at=?,terminal_at=CASE WHEN ? THEN ? ELSE NULL END,steering_wait_reason=NULL WHERE id=?`);
  const finish = sqlite.prepare("UPDATE scheduler_prompt_injections SET state='cancelled',terminal_at=?,updated_at=? WHERE id=?");
  for (const attempt of attempts) {
    const ids = JSON.parse(attempt.activation_ids_json) as string[];
    if (!ids.length || new Set(ids).size !== ids.length) continue;
    const members = ids.map(id => ({id, row: exactMember.get(runId,id,attempt.id) as {scheduled:number}|undefined}));
    if (members.some(member => !member.row)) continue;
    for (const {id, row} of members) {
      proof.run(id,attempt.id);
      detach.run(runId,id);
      release.run(row!.scheduled,now,now,row!.scheduled,now,id);
    }
    finish.run(now,now,attempt.id);
  }
}
