import type Database from "better-sqlite3";

export const mappedSteeringRecoveryJoins = (activationId: string) => `
  FROM scheduler_steering_recoveries recovery
  LEFT JOIN scheduler_steering_recovery_activations mapping
    ON mapping.injection_id = recovery.injection_id AND mapping.source_activation_id = ${activationId}
  LEFT JOIN agent_activations recovery_activation ON recovery_activation.id = mapping.recovery_activation_id
`;

export const mappedSteeringRecoverySettledSql =
  "recovery.state <> 'grace_period' AND recovery_activation.state = 'consumed'";

export const deliveryInjectionOrder = "injection.created_at DESC, injection.sequence DESC, injection.id DESC";

export function settledSteeringDeliveries(db: Database.Database, activationIds: string[]): ReadonlySet<string> {
  if (!activationIds.length) return new Set();
  const indexed = db.prepare("SELECT complete FROM prompt_injection_backfill WHERE singleton=1").pluck().get();
  const membership = indexed
    ? `FROM prompt_injection_members member
        JOIN scheduler_prompt_injections injection ON injection.id=member.injection_id
        WHERE member.activation_id IN (SELECT value FROM json_each(?))`
    : `FROM scheduler_prompt_injections injection
        JOIN json_each(injection.activation_ids_json) member
        WHERE member.value IN (SELECT value FROM json_each(?))`;
  const activation = indexed ? "member.activation_id" : "member.value";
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
