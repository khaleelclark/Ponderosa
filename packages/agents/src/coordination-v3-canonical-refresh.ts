import type Database from "better-sqlite3";
import { CAPABILITY_IDS, runtimeRestrictions } from "@ponderosa/core";
import { CapabilityPolicyStore } from "./capability-policy-store.js";
import { chatArchiveActivationSql } from "./chat-archive.js";
import { payloadHash } from "./coordination-v3-canonical-json.js";
import type { CoordinationV3RuntimeScopeAuthority } from "./coordination-v3-runtime-scope-authority.js";

type RefreshReview = {
  deliverySha256: string;
  policySha256: string;
  engineId: string;
};

export function canonicalRefreshDeliverySha256(db: Database.Database, activationId: string): string | undefined {
  const row = db.prepare(`SELECT payload_json, project_id, agent_id, scope_key,
      (SELECT source_id FROM activation_sources WHERE activation_id=a.id AND source_kind='queued_message_revision') revision
    FROM agent_activations a WHERE id=?`).get(activationId);
  return row ? payloadHash(row) : undefined;
}

export function canonicalRefreshPolicySha256(db: Database.Database, agentId: string, engineId: string, runId?: string): string | undefined {
  const policies = new CapabilityPolicyStore(db);
  const policy = policies.resolveForAgent(agentId);
  const restrictions = runtimeRestrictions(policy, engineId);
  if (!restrictions.restrictedCapabilityIds.includes(CAPABILITY_IDS.browserInteract)) return undefined;
  if (runId && payloadHash(runtimeRestrictions(policies.resolveForAgent(agentId, runId), engineId)) !== payloadHash(restrictions)) return undefined;
  return payloadHash({
    engineId, restrictions,
    revisions: policy.layers.map(({ scopeKind, scopeId }) => [scopeKind, scopeId, policies.get(scopeKind, scopeId)?.revision ?? 0]),
  });
}

const sourceKind = 'canonical_refresh_review';

export function pinCanonicalRefresh(db: Database.Database, input: RefreshReview & {
  rolloverId: string; activationId: string; agentId: string; sourceFence: number;
}): void {
  const { working_copy_json } = db.prepare("SELECT working_copy_json FROM agents WHERE id=?")
    .get(input.agentId) as { working_copy_json: string };
  const { id: workingCopyId, rootPath: cwd } = JSON.parse(working_copy_json) as { id: string; rootPath: string };
  const { latest } = db.prepare("SELECT MAX(rowid) AS latest FROM agent_activations WHERE agent_id=?")
    .get(input.agentId) as { latest: number };
  db.prepare("INSERT INTO activation_sources(activation_id,source_kind,source_id) VALUES(?,?,?)")
    .run(input.activationId, sourceKind, JSON.stringify({ ...input, latest, workingCopyId, cwd }));
}

// Keep the review through expiry, retry and uncertain submission. Only the
// exact acknowledged turn releases the Agent-wide barrier.
function openReviewSql(alias: string): string {
  return `${alias}.source_kind='${sourceKind}' AND NOT EXISTS (
    SELECT 1 FROM scheduler_run_activations prior JOIN scheduler_prompt_injections receipt ON receipt.run_id=prior.run_id
    WHERE prior.activation_id=${alias}.activation_id AND receipt.kind='turn' AND receipt.state='acknowledged'
      AND receipt.activation_ids_json=json_array(${alias}.activation_id))`;
}

export function hasCanonicalRefreshReviewSql(activation: string): string {
  return `EXISTS (SELECT 1 FROM activation_sources pin
    WHERE pin.activation_id=${activation}.id AND ${openReviewSql('pin')})`;
}

export function canonicalRefreshLeaseSql(activation: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM agent_activations target JOIN activation_sources pin ON pin.activation_id=target.id
    WHERE target.agent_id=${activation}.agent_id AND ${openReviewSql('pin')} AND (
      target.id<>${activation}.id OR NOT EXISTS (
        SELECT 1 FROM context_rollovers r WHERE r.id=json_extract(pin.source_id,'$.rolloverId')
          AND r.continuation_ready_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM agent_activations competing WHERE competing.agent_id=target.agent_id
        AND competing.rowid>json_extract(pin.source_id,'$.latest'))
    ))`;
}

type ReviewPin = RefreshReview & {
  activationId: string; rolloverId: string; latest: number; sourceFence: number; workingCopyId: string; cwd: string;
};
function openReviews(db: Database.Database, agentId: string): ReviewPin[] {
  const rows = db.prepare(`SELECT pin.source_id FROM agent_activations target
    JOIN activation_sources pin ON pin.activation_id=target.id WHERE target.agent_id=? AND ${openReviewSql('pin')}`)
    .all(agentId) as { source_id: string }[];
  return rows.map(row => JSON.parse(row.source_id) as ReviewPin);
}

export function assertCanonicalRefreshDispatch(db: Database.Database, scope: CoordinationV3RuntimeScopeAuthority, input: {
  agentId: string; projectId: string; scopeKey: string; activationIds: string[];
  runId?: string; engineId?: string; providerSessionId?: string;
}): boolean {
  const pins = openReviews(db, input.agentId);
  if (pins.length === 0) return false;
  const pin = pins[0]!;
  const eligible = db.prepare(`SELECT 1 FROM context_rollovers r
    JOIN agents owner ON owner.id=r.agent_id AND owner.project_id=r.project_id
    JOIN scheduler_runs original ON original.id=r.source_run_id AND original.agent_id=r.agent_id
      AND original.project_id=r.project_id AND original.scope_key=r.scope_key
    JOIN agent_activations target ON target.agent_id=r.agent_id
      AND target.project_id=r.project_id AND target.scope_key=r.scope_key
    WHERE r.id=? AND r.agent_id=? AND r.project_id=? AND r.scope_key=? AND target.id=?
      AND r.state='completed' AND r.completion_reason='no_continuation_required' AND r.continuation_ready_at IS NOT NULL
      AND r.handoff_event_id IS NULL AND r.old_provider_session_id IS NOT ?
      AND owner.deleted_at IS NULL AND owner.conversation_id=r.conversation_id AND owner.active_engine=?
      AND owner.active_session_id IS NULL AND NOT ${chatArchiveActivationSql('target')}
      AND json_extract(owner.working_copy_json,'$.id')=? AND json_extract(owner.working_copy_json,'$.rootPath')=?
      AND original.fencing_token=? AND original.status='completed' AND original.prompt_injection_state='injected'
      AND original.provider_session_id=r.old_provider_session_id
      AND target.kind='human_message' AND target.dispatch_policy='next_run'
      AND target.state IN ('pending','retry_pending','attached')
      AND NOT EXISTS (SELECT 1 FROM agent_activations other WHERE other.agent_id=r.agent_id AND other.id<>target.id
        AND (other.rowid>? OR other.state IN ('pending','retry_pending','attached','outcome_unknown')))
      AND NOT EXISTS (SELECT 1 FROM context_rollovers other WHERE other.agent_id=r.agent_id AND other.id<>r.id
        AND other.state IN ('requested','handoff_committed','session_retiring','continuation_ready','outcome_unknown'))
      AND NOT EXISTS (SELECT 1 FROM provider_process_authority old WHERE old.agent_id=r.agent_id
        AND (? IS NULL OR old.run_id IS NOT ?))
      AND NOT EXISTS (SELECT 1 FROM provider_operation_outbox operation
        JOIN scheduler_runs run ON run.id=operation.run_id
        WHERE run.agent_id=r.agent_id AND operation.state<>'completed')
      AND NOT EXISTS (SELECT 1 FROM scheduler_run_activations attached
        JOIN scheduler_prompt_injections receipt ON receipt.run_id=attached.run_id
        WHERE attached.activation_id=target.id AND receipt.kind='turn'
          AND (receipt.submitted_at IS NOT NULL OR receipt.acknowledged_at IS NOT NULL OR receipt.provider_turn_id IS NOT NULL
            OR receipt.state NOT IN ('pending','cancelled')))`)
    .get(pin.rolloverId, input.agentId, input.projectId, input.scopeKey, pin.activationId,
      input.providerSessionId ?? null, pin.engineId, pin.workingCopyId, pin.cwd, pin.sourceFence,
      pin.latest, input.runId ?? null, input.runId ?? null);
  if (pins.length !== 1 || input.activationIds.length !== 1 || input.activationIds[0] !== pin.activationId ||
      (input.engineId !== undefined && input.engineId !== pin.engineId) || !eligible ||
      !scope.recipientAuthorizedForActivationScope(input.projectId, input.agentId, input.scopeKey) ||
      canonicalRefreshDeliverySha256(db, pin.activationId) !== pin.deliverySha256 ||
      canonicalRefreshPolicySha256(db, input.agentId, pin.engineId, input.runId) !== pin.policySha256) {
    throw new Error("The reviewed canonical refresh delivery, access or runtime boundary changed. The queued work remains held for review.");
  }
  return true;
}

export function canonicalRefreshCandidateEligible(db: Database.Database, scope: CoordinationV3RuntimeScopeAuthority, candidate: {
  activationId: string; projectId: string; agentId: string; scopeKey: string;
}): boolean {
  try {
    assertCanonicalRefreshDispatch(db, scope, { ...candidate, activationIds: [candidate.activationId] });
    return true;
  } catch {
    // Missing or stale proof leaves the work held for review.
    return false;
  }
}

export function pendingCanonicalRefreshRetirements(db: Database.Database): { id: string; agent_id: string; project_id: string }[] {
  return db.prepare(`SELECT r.id,r.agent_id,r.project_id FROM context_rollovers r
    JOIN activation_sources pin ON pin.source_kind=? AND json_extract(pin.source_id,'$.rolloverId')=r.id
    WHERE r.state='completed' AND r.completion_reason='no_continuation_required'
      AND r.continuation_ready_at IS NULL`).all(sourceKind) as { id: string; agent_id: string; project_id: string }[];
}

export function canonicalRefreshRetirementPending(db: Database.Database, agentId: string, rolloverId: string): boolean {
  return openReviews(db, agentId).some(pin => pin.rolloverId === rolloverId);
}
