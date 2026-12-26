import type Database from "better-sqlite3";

// A legacy recovery records its origin independently of the mapping row.
export const mappedSteeringRecoveryJoins = (activationId: string) => `
  FROM scheduler_steering_recoveries recovery
  JOIN agent_activations source_activation ON source_activation.id = ${activationId}
  LEFT JOIN scheduler_prompt_injections source_injection
    ON source_injection.id = recovery.injection_id AND source_injection.run_id = recovery.run_id
    AND source_injection.kind = 'steer'
  LEFT JOIN scheduler_runs source_run
    ON source_run.id = source_injection.run_id AND source_run.agent_id = recovery.agent_id
    AND source_run.project_id = source_activation.project_id AND source_run.agent_id = source_activation.agent_id
    AND source_run.scope_key = source_activation.scope_key AND source_activation.scope_key <> ''
  LEFT JOIN scheduler_steering_recovery_activations mapping
    ON mapping.injection_id = recovery.injection_id AND mapping.source_activation_id = source_activation.id
  LEFT JOIN agent_activations recovery_activation
    ON source_run.id IS NOT NULL AND recovery_activation.id = mapping.recovery_activation_id
    AND recovery_activation.project_id = source_activation.project_id
    AND recovery_activation.agent_id = source_activation.agent_id
    AND recovery_activation.scope_key = source_activation.scope_key
    AND recovery_activation.kind = 'steering_recovery'
    AND EXISTS (
      SELECT 1 FROM activation_sources provenance
      WHERE provenance.activation_id = recovery_activation.id AND provenance.source_kind = 'steering_recovery'
        AND provenance.source_id = recovery.injection_id || ':' || source_activation.id
    )
    AND CASE WHEN json_valid(recovery_activation.payload_json) THEN
      json_extract(recovery_activation.payload_json, '$.steeringRecovery.sourceRunId') = source_run.id
      AND json_extract(recovery_activation.payload_json, '$.steeringRecovery.sourceInjectionId') = recovery.injection_id
      AND json_extract(recovery_activation.payload_json, '$.steeringRecovery.sourceActivationId') = source_activation.id
    END
`;

export const mappedSteeringRecoverySettledSql =
  "recovery.state <> 'grace_period' AND recovery_activation.state = 'consumed'";

export const deliveryInjectionOrder = "injection.created_at DESC, injection.sequence DESC, injection.id DESC";

/** Use the attachment-independent projection after its canonical backfill. */
export function deliveryInjectionMembership(db: Database.Database) {
  const indexed = db.prepare("SELECT complete FROM prompt_injection_backfill WHERE singleton=1").pluck().get();
  const membership = indexed
    ? `FROM prompt_injection_members member
        JOIN scheduler_prompt_injections injection ON injection.id=member.injection_id
        WHERE member.activation_id IN (SELECT value FROM json_each(?))`
    : `FROM scheduler_prompt_injections injection
        JOIN json_each(injection.activation_ids_json) member
        WHERE member.value IN (SELECT value FROM json_each(?))`;
  const activation = indexed ? "member.activation_id" : "member.value";
  return { membership, activation };
}

export function settledSteeringDeliveries(db: Database.Database, activationIds: string[]): ReadonlySet<string> {
  if (!activationIds.length) return new Set();
  const { membership, activation } = deliveryInjectionMembership(db);
  const rows = db.prepare(`
    WITH latest AS (
      SELECT ${activation} AS activation_id, injection.id,
        ROW_NUMBER() OVER (PARTITION BY ${activation} ORDER BY ${deliveryInjectionOrder}) AS rank
      ${membership}
    )
    SELECT latest.activation_id FROM latest
    WHERE latest.rank=1 AND EXISTS (
      SELECT 1 ${mappedSteeringRecoveryJoins("latest.activation_id")}
      WHERE recovery.injection_id=latest.id AND ${mappedSteeringRecoverySettledSql}
    )
  `).pluck().all(JSON.stringify(activationIds)) as string[];
  return new Set(rows);
}
