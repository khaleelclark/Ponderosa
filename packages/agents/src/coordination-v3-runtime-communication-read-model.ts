import { unresolvedSteeringMemberSql } from "./coordination-v3-prompt-evidence.js";
import { deliveryInjectionMembership, deliveryInjectionOrder, mappedSteeringRecoveryJoins, mappedSteeringRecoverySettledSql } from "./coordination-v3-steering-recovery-read.js";
import { readSchedulerDeliveryEligibility } from "./coordination-v3-scheduler-lease-authority.js";
import { settingsTransitionDeliveryHolds } from "./coordination-v3-settings-transition-hold.js";
import {heldTaskDecisionRepairs,heldTaskDecisionRepairRuns} from './coordination-v3-task-decision-repair-hold.js';
import {heldHumanRollovers,heldHumanRolloverKey,canRetryHeldHumanRollover} from './coordination-v3-rollover-held-task.js';
import { providerResetAt, PROVIDER_QUOTA_LIMITS, type ProviderQuotaLimit, PONDEROSA_BROWSER_TOOLS, type MessageDeliveryReceiptDto } from "@ponderosa/core";
import type Database from "better-sqlite3";
import { communicationRecipientQuery } from "./communication-recipient-query.js";
import type {
  RuntimeArtifactV3,
  RuntimeCommunicationV3View,
} from "./coordination-v3-types.js";
import type { CoordinationV3RuntimeScopeAuthority } from "./coordination-v3-runtime-scope-authority.js";
import { AgentPhaseReadModel } from "./store-agent-phase-read-model.js";
import { payloadHash } from "./coordination-v3-canonical-json.js";

const browserTools = new Set(PONDEROSA_BROWSER_TOOLS.map(tool => tool.name));

function deliveryRuntime(payloadJson: string): MessageDeliveryReceiptDto["runtime"] {
  try {
    const payload = JSON.parse(payloadJson) as { dispatch?: Record<string, unknown> };
    const dispatch = payload.dispatch;
    if (!dispatch) return undefined;
    const runtime = Object.fromEntries(
      ["engine", "model", "effort", "speed"].flatMap(key => {
        const value = dispatch[key];
        return typeof value === "string" && value.trim() ? [[key, value.trim()]] : [];
      }),
    );
    return Object.keys(runtime).length ? runtime : undefined;
  } catch {
    return undefined;
  }
}

export class CoordinationV3RuntimeCommunicationReadModel {
  private readonly phaseReadModel: AgentPhaseReadModel;
  constructor(
    private readonly sqlite: Database.Database,
    private readonly runtimeScopeAuthority: CoordinationV3RuntimeScopeAuthority,
  ) { this.phaseReadModel = new AgentPhaseReadModel(sqlite); }

  private steeringWaitReason(activation: {
    id: string; agent_id: string; scope_key: string; dispatch_policy: string; kind: string;
    state: string; steering_wait_reason: string | null;
  }): MessageDeliveryReceiptDto["steeringWaitReason"] {
    if (activation.dispatch_policy === "next_run" && activation.state === "retry_pending" &&
        activation.steering_wait_reason === "provider_unsupported") return "provider_unsupported";
    if (activation.dispatch_policy !== "steer_or_run" ||
      !["pending", "retry_pending"].includes(activation.state)) return undefined;
    const now = new Date().toISOString();
    const barrier = this.sqlite.prepare(`
      SELECT run.status,
        EXISTS (SELECT 1 FROM context_rollovers rollover
          WHERE rollover.agent_id = run.agent_id
            AND (rollover.state IN ('handoff_committed', 'session_retiring', 'continuation_ready')
              OR rollover.state = 'requested' AND rollover.source_run_id <> run.id)) AS rollover,
        EXISTS (SELECT 1 FROM scheduler_prompt_injections injection
          WHERE injection.run_id = run.id AND injection.kind = 'steer'
            AND injection.state IN ('pending', 'submitted')) AS prior_steering,
        EXISTS (SELECT 1 FROM activation_outbox outbox WHERE outbox.activation_id = ?
          AND outbox.event_kind = 'communication_revision' AND outbox.processed_at IS NULL) AS revision
      FROM scheduler_runs run
      WHERE run.agent_id = ? AND run.scope_key = ? AND run.status IN ('leased', 'running')
        AND run.lease_expires_at > ?
      ORDER BY run.created_at DESC LIMIT 1
    `).get(activation.id, activation.agent_id, activation.scope_key, now) as {
      status: string; rollover: number; prior_steering: number; revision: number;
    } | undefined;
    if (!barrier) return undefined; // Steer-or-run now awaits a new Run, not active steering.
    if (barrier.revision) return "revision_pending";
    if (barrier.rollover && activation.kind !== "context_rollover_handoff") return "context_refresh";
    if (barrier.prior_steering) return "prior_steering";
    if (barrier.status === "leased") return "run_starting";
    // The last observed deferral remains useful until another attempt is
    // admitted. Passing available_at only permits a retry; it proves neither
    // provider readiness nor an attempted/accepted steer.
    if (activation.state === "retry_pending") {
      if (activation.steering_wait_reason === "provider_not_ready") return "provider_not_ready";
      if (activation.steering_wait_reason === "provider_unsupported") return "provider_unsupported";
      if (activation.steering_wait_reason === "preparation_retry") return "preparation_retry";
    }
    return "scheduler_pending";
  }

  private liveProgressActivity(agentId: string, executionId: string): NonNullable<MessageDeliveryReceiptDto["liveProgress"]>["activity"] {
    // Reuse the exact open-call projection: missing call IDs, completed calls,
    // unrelated Runs and prose do not establish an ongoing activity.
    const phase = this.phaseReadModel.activeExecutionPhase(agentId, executionId);
    if (phase?.kind === "running_command") return "command";
    if (phase?.kind !== "using_tool") return "working";
    const tool = this.sqlite.prepare(`
      SELECT substr(json_extract(event_json, '$.name'), 1, 256) AS name
      FROM activity_projection
      WHERE agent_id = ? AND execution_id = ? AND event_type = 'tool_call'
        AND json_extract(event_json, '$.id') = ?
      ORDER BY seq DESC LIMIT 1
    `).get(agentId, executionId, phase.callId) as { name: string | null } | undefined;
    const name = typeof tool?.name === "string" ? tool.name.split(/\.|__/u).at(-1) : undefined;
    return name && browserTools.has(name) ? "browser" : "tool";
  }

  /** Scope comes from a canonical human delivery, never from an Agent roster,
   * message prose, or the merged Work log. Unknown historical evidence fails closed. */
  private liveProgress(projectId: string, agentId: string, activationId: string, injection: {
    id: string; run_id: string; state: string; execution_id: string | null; acknowledged_at: string | null;
  }): MessageDeliveryReceiptDto["liveProgress"] {
    if (injection.state !== "acknowledged" || !injection.execution_id || !injection.acknowledged_at) return undefined;
    const eligible = this.sqlite.prepare(`
      SELECT agent.handle
      FROM scheduler_runs run
      JOIN agents agent ON agent.id = run.agent_id
      JOIN agent_activations cause ON cause.id = ? AND cause.scope_key = run.scope_key
      WHERE run.id = ? AND run.project_id = ? AND run.agent_id = ?
        AND run.status = 'running' AND run.lease_expires_at > ?
        AND agent.deleted_at IS NULL
        AND json_extract(cause.payload_json, '$.communication.sender.kind') = 'user'
        AND json_extract(cause.payload_json, '$.communication.intent') IN ('broadcast', 'user_dm')
        AND NOT EXISTS (
          SELECT 1 FROM runtime_communications reply
          WHERE reply.project_id = run.project_id
            AND json_extract(reply.sender_json, '$.agentId') = run.agent_id
            AND json_extract(reply.sender_json, '$.executionId') = ?
            AND reply.created_at >= ?
            AND reply.intent = json_extract(cause.payload_json, '$.communication.intent')
            AND json_extract(reply.payload_json, '$.communication.conversationId')
              IS json_extract(cause.payload_json, '$.communication.conversationId')
        )
        AND (SELECT latest.id FROM scheduler_prompt_injections latest
             WHERE latest.run_id = run.id ORDER BY latest.sequence DESC LIMIT 1) = ?
        AND (SELECT candidate.id FROM scheduler_prompt_injections current, json_each(current.activation_ids_json) member
             JOIN agent_activations candidate ON candidate.id = member.value
             WHERE current.id = ? ORDER BY candidate.created_at DESC, candidate.id DESC LIMIT 1) = ?
    `).get(activationId, injection.run_id, projectId, agentId, new Date().toISOString(),
      injection.execution_id, injection.acknowledged_at, injection.id,
      injection.id, activationId) as { handle: string } | undefined;
    if (!eligible) return undefined;
    // substr runs in SQLite, before a possibly large delta crosses into JS.
    const progress = this.sqlite.prepare(`
      SELECT substr(json_extract(payload_json, '$.delta'), 1, 1201) AS text, seq, created_at
      FROM events
      WHERE agent_id = ? AND json_extract(payload_json, '$.executionId') = ?
        AND json_extract(payload_json, '$.progressInjectionId') = ?
        AND type = 'text' AND json_extract(payload_json, '$.presentation') = 'progress'
      ORDER BY seq DESC LIMIT 1
    `).get(agentId, injection.execution_id, injection.id) as { text: string; seq: number; created_at: string } | undefined;
    if (!progress || typeof progress.text !== "string" || !progress.text.trim()) return undefined;
    const characters = Array.from(progress.text);
    return { text: characters.slice(0, 1200).join("").trimEnd(), createdAt: progress.created_at,
      seq: progress.seq, recipientHandle: eligible.handle, activity: this.liveProgressActivity(agentId, injection.execution_id),
      ...(characters.length > 1200 ? { truncated: true as const } : {}) };
  }

  runtimeCommunications(projectId?: string): RuntimeCommunicationV3View[] {
    const rows = this.sqlite.prepare(`
      SELECT id, project_id, audience_json, payload_json, created_at
      FROM runtime_communications
      WHERE (? IS NULL OR project_id = ?)
      ORDER BY created_at, id
    `).all(projectId ?? null, projectId ?? null) as Array<{
      id: string;
      project_id: string;
      audience_json: string;
      payload_json: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      audience: JSON.parse(row.audience_json) as unknown,
      payload: JSON.parse(row.payload_json) as unknown,
      createdAt: row.created_at,
      sourceKind: "runtime" as const,
    }));
  }

  /** Provider coordination commits its deterministic Communication identity in
   * the Request transaction. Return only rows whose Agent audit projection is
   * incomplete so startup can close the post-commit projection crash window. */
  requestCommunicationsNeedingProjection(projectId?: string, communicationEventId?: string): RuntimeCommunicationV3View[] {
    const rows = this.sqlite.prepare(`
      SELECT request.id, request.project_id, request.conversation_id,
        request.requester_agent_id, request.recipient_agent_id,
        request.communication_event_id, request.payload_json, request.created_at
      FROM coordination_requests request
      WHERE (? IS NULL OR request.project_id = ?)
        ${communicationEventId === undefined ? "" : "AND request.communication_event_id = ?"}
        AND request.conversation_id IS NOT NULL
        AND request.requester_agent_id IS NOT NULL
        AND request.communication_event_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM runtime_communications runtime_communication
          WHERE runtime_communication.id = request.communication_event_id
        )
        AND (
          NOT EXISTS (
            SELECT 1 FROM messages sender_projection
            WHERE sender_projection.agent_id = request.requester_agent_id
              AND sender_projection.communication_event_id = request.communication_event_id
          ) OR NOT EXISTS (
            SELECT 1 FROM messages recipient_projection
            WHERE recipient_projection.agent_id = request.recipient_agent_id
              AND recipient_projection.communication_event_id = request.communication_event_id
          )
        )
      ORDER BY request.created_at, request.id
    `).all(projectId ?? null, projectId ?? null, ...(communicationEventId === undefined ? [] : [communicationEventId])) as Array<{
      id: string;
      project_id: string;
      conversation_id: string;
      requester_agent_id: string;
      recipient_agent_id: string;
      communication_event_id: string;
      payload_json: string;
      created_at: string;
    }>;
    return rows.flatMap((row) => {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json) as unknown;
      } catch {
        return [];
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
      const request = payload as Record<string, unknown>;
      if (typeof request.text !== "string" || !request.text.trim()) return [];
      const requesterRunId = typeof request.requesterRunId === "string"
        ? request.requesterRunId
        : undefined;
      const event = {
        eventId: row.communication_event_id,
        schemaVersion: 2,
        projectId: row.project_id,
        conversationId: row.conversation_id,
        sender: {
          kind: "agent",
          agentId: row.requester_agent_id,
          ...(requesterRunId ? { executionId: requesterRunId } : {}),
        },
        intent: "collaboration",
        audience: { kind: "agents", agentIds: [row.recipient_agent_id] },
        text: request.text,
        createdAt: row.created_at,
        idempotencyKey: `v3-request:${row.id}`,
      };
      return [{
        id: row.id,
        projectId: row.project_id,
        audience: event.audience,
        payload: { communication: event },
        createdAt: row.created_at,
        sourceKind: "request" as const,
        recipientAgentIds: [row.recipient_agent_id],
      }];
    });
  }

  runtimeCommunication(id: string): RuntimeCommunicationV3View | undefined {
    const row = this.sqlite.prepare(`
      SELECT id, project_id, audience_json, payload_json, created_at
      FROM runtime_communications WHERE id = ?
    `).get(id) as {
      id: string;
      project_id: string;
      audience_json: string;
      payload_json: string;
      created_at: string;
    } | undefined;
    if (!row) return undefined;
    const activations = this.sqlite.prepare(`
      SELECT activation_id, agent_id
      FROM runtime_communication_activation_intake
      WHERE communication_id = ?
      ORDER BY recipient_index
    `).all(id) as Array<{ activation_id: string; agent_id: string }>;
    return {
        id: row.id,
        projectId: row.project_id,
        audience: JSON.parse(row.audience_json) as unknown,
        payload: JSON.parse(row.payload_json) as unknown,
        createdAt: row.created_at,
        ...(activations.length ? {
          activations: activations.map((activation) => ({
            id: activation.activation_id,
            agentId: activation.agent_id,
          })),
        } : {}),
      };
  }

  runtimeArtifacts(
    ownerKind?: RuntimeArtifactV3["ownerKind"],
    ownerId?: string,
  ): RuntimeArtifactV3[] {
    const rows = this.sqlite.prepare(`
      SELECT id, owner_kind, owner_id, project_id, role, title, media_type, blob_path,
        blob_hash, byte_length, origin_agent_id, execution_id, created_at
      FROM runtime_artifacts
      WHERE (? IS NULL OR owner_kind = ?) AND (? IS NULL OR owner_id = ?)
      ORDER BY created_at, id
    `).all(ownerKind ?? null, ownerKind ?? null, ownerId ?? null, ownerId ?? null) as Array<{
      id: string;
      owner_kind: "communication" | "request_update";
      owner_id: string;
      project_id: string;
      role: "long_text" | "document";
      title: string;
      media_type: "text/markdown";
      blob_path: string;
      blob_hash: string;
      byte_length: number;
      origin_agent_id: string | null;
      execution_id: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      ownerKind: row.owner_kind,
      ownerId: row.owner_id,
      projectId: row.project_id,
      role: row.role,
      title: row.title,
      mediaType: row.media_type,
      blobPath: row.blob_path,
      blobHash: row.blob_hash,
      byteLength: row.byte_length,
      createdAt: row.created_at,
      ...(row.origin_agent_id ? { originAgentId: row.origin_agent_id } : {}),
      ...(row.execution_id ? { executionId: row.execution_id } : {}),
    }));
  }

  runtimeArtifact(id: string): RuntimeArtifactV3 | undefined {
    const row = this.sqlite.prepare(`
      SELECT id, owner_kind, owner_id, project_id, role, title, media_type, blob_path,
        blob_hash, byte_length, origin_agent_id, execution_id, created_at
      FROM runtime_artifacts WHERE id = ?
    `).get(id) as {
      id: string;
      owner_kind: "communication" | "request_update";
      owner_id: string;
      project_id: string;
      role: "long_text" | "document";
      title: string;
      media_type: "text/markdown";
      blob_path: string;
      blob_hash: string;
      byte_length: number;
      origin_agent_id: string | null;
      execution_id: string | null;
      created_at: string;
    } | undefined;
    return row
      ? {
        id: row.id,
        ownerKind: row.owner_kind,
        ownerId: row.owner_id,
        projectId: row.project_id,
        role: row.role,
        title: row.title,
        mediaType: row.media_type,
        blobPath: row.blob_path,
        blobHash: row.blob_hash,
        byteLength: row.byte_length,
        createdAt: row.created_at,
        ...(row.origin_agent_id ? { originAgentId: row.origin_agent_id } : {}),
        ...(row.execution_id ? { executionId: row.execution_id } : {}),
      }
      : undefined;
  }

  deliveryReceiptsForCommunication(
    projectId: string,
    communicationEventId: string,
  ): MessageDeliveryReceiptDto[] {
    return this.deliveryReceiptsForCommunications(projectId, [communicationEventId])
      .get(communicationEventId) ?? [];
  }

  deliveryReceiptsForCommunications(
    projectId: string,
    requestedCommunicationEventIds: readonly string[],
  ): Map<string, MessageDeliveryReceiptDto[]> {
    const communicationEventIds = [...new Set(
      requestedCommunicationEventIds.map((eventId) => eventId.trim()).filter(Boolean),
    )];
    const receiptsByCommunication = new Map<string, MessageDeliveryReceiptDto[]>(
      communicationEventIds.map((eventId) => [eventId, []]),
    );
    if (!projectId.trim() || communicationEventIds.length === 0) {
      return receiptsByCommunication;
    }
    const eventBindings = Object.fromEntries(
      communicationEventIds.map((eventId, index) => [`event${index}`, eventId]),
    );
    const eventPlaceholders = communicationEventIds
      .map((_, index) => `@event${index}`)
      .join(", ");
    const activations = this.sqlite.prepare(`
      SELECT DISTINCT CASE WHEN runtime.id IN (${eventPlaceholders}) THEN runtime.id
          ELSE json_extract(runtime.payload_json, '$.communication.eventId') END AS communication_event_id,
        activation.id, activation.project_id, activation.agent_id,
        activation.scope_key, activation.kind, activation.state, activation.updated_at,
        activation.dispatch_policy, activation.steering_wait_reason,
        activation.rowid AS row_sequence,
        COALESCE(retry_lineage.attempt_number, 0) AS attempt_number,
        runtime.sender_json, runtime.intent, runtime.audience_json, runtime.payload_json
      FROM activation_sources source
      JOIN runtime_communications runtime ON runtime.id = source.source_id
      JOIN agent_activations activation ON activation.id = source.activation_id
      LEFT JOIN activation_delivery_retry_lineage retry_lineage
        ON retry_lineage.successor_activation_id = activation.id
      WHERE source.source_kind = 'communication'
        AND runtime.project_id = @projectId
        AND activation.project_id = runtime.project_id
        AND (
          runtime.id IN (${eventPlaceholders}) OR
          CASE WHEN json_valid(runtime.payload_json)
            THEN json_extract(runtime.payload_json, '$.communication.eventId')
            ELSE NULL
          END IN (${eventPlaceholders})
        )
      ORDER BY communication_event_id, attempt_number, row_sequence
    `).all({ projectId, ...eventBindings }) as Array<{
      communication_event_id: string;
      id: string;
      project_id: string;
      agent_id: string;
      scope_key: string;
      kind: string;
      state: string;
      updated_at: string;
      dispatch_policy: string;
      steering_wait_reason: string | null;
      row_sequence: number;
      attempt_number: number;
      sender_json: string;
      intent: string;
      audience_json: string;
      payload_json: string;
    }>;
    const activationIds = [...new Set(activations.map((activation) => activation.id))];
    // Cancellation idempotency survives outbox pruning and predates this UI.
    const cancellationCandidates = activations.filter(value => value.state === "cancelled" &&
      value.dispatch_policy === "next_run" && value.kind === "human_message");
    const cancellationHashes = new Set(cancellationCandidates.length ? (this.sqlite.prepare(`
      SELECT payload_hash FROM coordination_idempotency
      WHERE project_id = ? AND actor_scope = 'user:local-operator' AND operation = 'cancel_activation'
        AND payload_hash IN (SELECT value FROM json_each(?))
        AND CASE WHEN json_valid(result_json) THEN json_type(result_json, '$.cancelled') = 'true'
          AND json_extract(result_json, '$.status') = 'cancelled' ELSE 0 END
    `).all(projectId, JSON.stringify(cancellationCandidates.map(value => payloadHash({activationId:value.id})))) as
      Array<{payload_hash:string}>).map(value => value.payload_hash) : []);
    const submittedActivations = new Set(cancellationCandidates.length ? (this.sqlite.prepare(`
      SELECT DISTINCT member.value AS activation_id
      FROM scheduler_prompt_injections injection, json_each(injection.activation_ids_json) member
      WHERE member.value IN (SELECT value FROM json_each(?))
        AND (injection.submitted_at IS NOT NULL OR injection.acknowledged_at IS NOT NULL
          OR injection.provider_turn_id IS NOT NULL
          OR injection.state IN ('submitted', 'acknowledged', 'outcome_unknown'))
    `).all(JSON.stringify(activationIds)) as Array<{activation_id:string}>).map(value => value.activation_id) : []);
    const deletionRecipients = new Map<string, Set<string>>();
    const incompleteCommunications = new Set<string>();
    const requiredReplySummaries = new Map<string, {
      attemptCount: number;
      latestAttemptAt: string;
      exhausted: boolean;
    }>();
    if (activationIds.length > 0) {
      const rootBindings = Object.fromEntries(
        activationIds.map((activationId, index) => [`root${index}`, activationId]),
      );
      const rootPlaceholders = activationIds
        .map((_, index) => `@root${index}`)
        .join(", ");
      const rows = this.sqlite.prepare(`
        WITH RECURSIVE required_reply_chain (
          root_activation_id, source_activation_id, attempt_count, state, updated_at
        ) AS (
          SELECT source_activation_id, source_activation_id, attempt_count, state, updated_at
          FROM required_reply_obligations
          WHERE source_activation_id IN (${rootPlaceholders})
          UNION
          SELECT chain.root_activation_id, child.source_activation_id,
            child.attempt_count, child.state, child.updated_at
          FROM required_reply_chain chain
          JOIN required_reply_obligations parent
            ON parent.source_activation_id = chain.source_activation_id
          JOIN required_reply_obligations child
            ON child.source_activation_id = parent.recovery_activation_id
              AND child.attempt_count = chain.attempt_count + 1
        )
        SELECT root_activation_id,
          MAX(MAX(attempt_count) + 1, COALESCE((SELECT root.delivery_failures FROM agent_activations root
            WHERE root.id = required_reply_chain.root_activation_id), 0)) AS attempt_count,
          MAX(updated_at) AS latest_attempt_at,
          MAX(CASE WHEN state = 'failed' AND EXISTS (SELECT 1 FROM agent_activations root
            WHERE root.id = required_reply_chain.root_activation_id AND root.terminal_outcome = 'retry_exhausted')
            THEN 1 ELSE 0 END) AS exhausted
        FROM required_reply_chain
        GROUP BY root_activation_id
      `).all(rootBindings) as Array<{
        root_activation_id: string;
        attempt_count: number;
        latest_attempt_at: string;
        exhausted: number;
      }>;
      for (const row of rows) requiredReplySummaries.set(row.root_activation_id, {
        attemptCount: row.attempt_count,
        latestAttemptAt: row.latest_attempt_at,
        exhausted: Boolean(row.exhausted),
      });
    }
    const latestByCommunication = new Map<
      string,
      Map<string, {
        activation: typeof activations[number];
        attemptCount: number;
        latestAttemptAt: string;
        requiredReplyExhausted: boolean;
        recipientCurrentlyAuthorized: boolean;
        mayHaveBeenDelivered: boolean;
        explicitlyCancelledQueue: boolean;
      }>
    >();
    for (const activation of activations) {
      let sender: unknown;
      let audience: unknown;
      let payload: unknown;
      try {
        sender = JSON.parse(activation.sender_json) as unknown;
        audience = JSON.parse(activation.audience_json) as unknown;
        payload = JSON.parse(activation.payload_json) as unknown;
      } catch {
        incompleteCommunications.add(activation.communication_event_id);
        continue;
      }
      const authorityInput = {
        projectId,
        sender,
        intent: activation.intent,
        audience,
        payload,
        activations: [{
          agentId: activation.agent_id,
          kind: activation.kind,
          scopeKey: activation.scope_key,
        }],
      };
      if (!this.runtimeScopeAuthority.runtimeCommunicationAuthorityAgrees(
        authorityInput,
        false,
      )) { incompleteCommunications.add(activation.communication_event_id); continue; }
      const root = payload as { communication?: { sender?: {kind?:string;userId?:string} };
        dispatch?: {recipients?: Array<{agentId:string}>} };
      const target = audience as {kind:string;agentIds?:string[];agentId?:string};
      const recipients = target.kind === "user_agents" ? target.agentIds
        : target.kind === "user_agent" && target.agentId ? [target.agentId]
        : root.dispatch?.recipients?.map(value => value.agentId);
      if (recipients?.length) deletionRecipients.set(activation.communication_event_id, new Set(recipients));
      const recipientCurrentlyAuthorized =
        this.runtimeScopeAuthority.runtimeCommunicationAuthorityAgrees(authorityInput);
      let latestByRecipient = latestByCommunication.get(activation.communication_event_id);
      if (!latestByRecipient) {
        latestByRecipient = new Map();
        latestByCommunication.set(activation.communication_event_id, latestByRecipient);
      }
      const previous = latestByRecipient.get(activation.agent_id);
      const requiredReply = requiredReplySummaries.get(activation.id);
      const latestAttemptAt = [
        previous?.latestAttemptAt,
        requiredReply?.latestAttemptAt,
        activation.updated_at,
      ].filter((value): value is string => Boolean(value)).sort().at(-1)!;
      latestByRecipient.set(activation.agent_id, {
        activation,
        attemptCount: (previous?.attemptCount ?? 0) + (requiredReply?.attemptCount ?? 1),
        latestAttemptAt,
        requiredReplyExhausted: requiredReply?.exhausted ?? false,
        recipientCurrentlyAuthorized,
        mayHaveBeenDelivered: Boolean(previous?.mayHaveBeenDelivered || submittedActivations.has(activation.id) ||
          ["consumed", "outcome_unknown"].includes(activation.state)),
        explicitlyCancelledQueue: activation.kind === "human_message" && activation.dispatch_policy === "next_run" &&
          activation.state === "cancelled" && root.communication?.sender?.kind === "user" &&
          root.communication.sender.userId === "local-operator" && cancellationHashes.has(payloadHash({activationId:activation.id})),
      });
    }
    // Read history once per batch. Keep older uncertainty even when a later
    // receipt is newer, and enrich only the latest attempt.
    const { membership, activation: member } = deliveryInjectionMembership(this.sqlite);
    const latestInjections = (ids: string[]) => {
      const rows = ids.length ? this.sqlite.prepare(`
        WITH matches AS MATERIALIZED (
          SELECT ${member} AS activation_id, injection.id, injection.run_id, injection.kind,
            injection.state, injection.updated_at, injection.acknowledged_at,
            ROW_NUMBER() OVER (PARTITION BY ${member}
              ORDER BY ${deliveryInjectionOrder}) AS receipt_rank,
            MAX(CASE WHEN injection.kind='steer' THEN ${unresolvedSteeringMemberSql('injection', member)} ELSE 0 END)
              OVER (PARTITION BY ${member}) AS unresolved_steering,
            MAX(injection.kind='turn' AND injection.state='outcome_unknown')
              OVER (PARTITION BY ${member}) AS unknown_opening
          ${membership}
        )
        SELECT activation_id, id, run_id, kind, state, updated_at, acknowledged_at, unresolved_steering, unknown_opening,
          (SELECT operation.state FROM provider_operation_outbox operation
            WHERE operation.run_id = matches.run_id AND operation.operation = 'interrupt'
              AND operation.idempotency_key LIKE 'cancel:%'
            ORDER BY operation.id DESC LIMIT 1) AS run_stop_operation_state,
          (SELECT provider.execution_id FROM provider_inputs provider
            WHERE provider.scheduler_run_id = matches.run_id
            ORDER BY provider.created_at DESC, provider.execution_id DESC LIMIT 1) AS execution_id
        FROM matches WHERE receipt_rank = 1
      `).all(JSON.stringify(ids)) as Array<{
        activation_id: string; id: string; run_id: string; kind: "turn" | "steer";
        state: string; updated_at: string; acknowledged_at: string | null;
        execution_id: string | null; run_stop_operation_state: string | null; unresolved_steering: number; unknown_opening: number;
      }> : [];
      return new Map(rows.map(row => [row.activation_id, row]));
    };
    const selected = [...latestByCommunication.values()].flatMap(recipients =>
      [...recipients.values()].map(({ activation }) => activation));
    const heldRollovers = heldHumanRollovers(this.sqlite,projectId,selected.map(activation=>({
      activationId:activation.id,communicationEventId:activation.communication_event_id,
    })));
    const decisionRepairs = heldTaskDecisionRepairs(this.sqlite,projectId,selected.map(activation=>({
      activationId:heldRollovers.get(heldHumanRolloverKey(activation.id,activation.communication_event_id))?.root_activation_id ?? activation.id,
      communicationEventId:activation.communication_event_id,
    })));
    const decisionRepairRuns = heldTaskDecisionRepairRuns(this.sqlite,projectId,[...new Set([...heldRollovers.values()].map(held=>held.candidate_run_id))]);
    const injections = latestInjections(selected.map(activation => activation.id));
    const unresolvedSteering = new Set([...injections.values()]
      .filter(row => row.unresolved_steering).map(row => row.activation_id));
    const unresolvedDelivery = new Set([...injections.values()]
      .filter(row => row.unresolved_steering || row.unknown_opening).map(row => row.activation_id));
    const settingsHolds = settingsTransitionDeliveryHolds(
      this.sqlite,projectId,selected.map(activation=>activation.id),"human",unresolvedDelivery,
    );
    const failures = this.deliveryProviderFailures(projectId, selected.map(activation => activation.id));
    const recoveries = new Map(selected.map(activation => {
      const injection = injections.get(activation.id);
      const recovery = injection
          ? this.sqlite.prepare(`
            SELECT recovery.state, recovery.recover_at, recovery.updated_at,
              recovery_activation.id AS recovery_activation_id, recovery_activation.state AS recovery_activation_state,
              (source_run.id IS NOT NULL AND (recovery_activation.id IS NOT NULL OR
                (mapping.recovery_activation_id IS NULL AND recovery.state <> 'recovery_queued'))) AS valid,
              (${mappedSteeringRecoverySettledSql}) AS settled
            ${mappedSteeringRecoveryJoins("?")}
            WHERE recovery.injection_id = ?
          `).get(activation.id, injection.id) as {
            state: "grace_period" | "wait_for_run" | "recovery_queued";
            recover_at: string;
            updated_at: string;
            recovery_activation_id: string | null;
            recovery_activation_state: string | null;
            valid: number;
            settled: number | null;
          } | undefined
          : undefined;
      return [activation.id, recovery] as const;
    }));
    const settledSteering = new Set([...recoveries].flatMap(([activationId, recovery]) =>
      recovery?.settled ? [activationId] : []));
    const pendingEligibility = new Map(readSchedulerDeliveryEligibility(this.sqlite, {
      projectId, activationIds: selected.filter(row => ["pending", "retry_pending", "attached", "outcome_unknown"].includes(row.state)).map(row => row.id),
    }, settledSteering, unresolvedDelivery).map(row => [row.activationId, row.eligibility]));
    const recoveryInjections = latestInjections([...recoveries.values()].flatMap(recovery =>
      recovery?.recovery_activation_id ? [recovery.recovery_activation_id] : []));
    for (const [communicationEventId, latestByRecipient] of latestByCommunication) {
      const expected = deletionRecipients.get(communicationEventId);
      const deleted = !incompleteCommunications.has(communicationEventId) && expected !== undefined && expected.size === latestByRecipient.size &&
        [...expected].every(id => { const recipient = latestByRecipient.get(id);
          return recipient?.explicitlyCancelledQueue && !recipient.mayHaveBeenDelivered; });
      const receipts = [...latestByRecipient.values()].map(({
        activation,
        attemptCount,
        latestAttemptAt,
        requiredReplyExhausted,
        mayHaveBeenDelivered,
        explicitlyCancelledQueue,
        recipientCurrentlyAuthorized,
      }) => {
        const injection = injections.get(activation.id);
        const recovery = recoveries.get(activation.id);
        const recoveryInjection = recovery?.recovery_activation_id
          ? recoveryInjections.get(recovery.recovery_activation_id) : undefined;
        const heldRollover = heldRollovers.get(heldHumanRolloverKey(activation.id,activation.communication_event_id));
        const settingsHold = settingsHolds.get(activation.id);
        const decisionRepair = decisionRepairs.has(heldRollover?.root_activation_id ?? activation.id) || Boolean(heldRollover && decisionRepairRuns.has(heldRollover.candidate_run_id));
        let state: MessageDeliveryReceiptDto["state"];
        if (activation.state === "cancelled") state = "cancelled";
        else if (settingsHold || decisionRepair) state = "unconfirmed";
        else if (heldRollover) state = "run_unconfirmed";
        else if (requiredReplyExhausted) state = "retry_exhausted";
        else if (activation.state === "outcome_unknown") {
          if (!recovery) state = injection?.kind === "steer" && injection.state === "outcome_unknown"
            ? "unconfirmed" : injection?.state === "acknowledged" ? "run_unconfirmed" : "undelivered";
          else if (!recovery.valid || recovery.state === "grace_period" ||
            (injection?.kind === "steer" && injection.state === "outcome_unknown" &&
             ["pending","retry_pending"].includes(recovery.recovery_activation_state ?? ""))) state = "unconfirmed";
          else if (recovery.settled) state = "recovered";
          else if (
            ["failed", "outcome_unknown", "cancelled"]
              .includes(recovery.recovery_activation_state ?? "")
          ) state = "failed";
          else if (recovery.recovery_activation_state === "attached") state = "recovering";
          else {
            state = recovery.state === "wait_for_run" ? "waiting_for_run" : "recovery_queued";
          }
        } else if ((unresolvedDelivery.has(activation.id) && ["pending", "retry_pending"].includes(activation.state)) ||
          (unresolvedSteering.has(activation.id) && activation.state === "failed")) state = "unconfirmed";
        else if (activation.state === "failed") state = "failed";
        else if (activation.state === "consumed") state = "processed";
        else if (injection?.state === "acknowledged") state = "delivered";
        else if (
          injection?.kind === "steer"
          && (injection.state === "pending" || injection.state === "submitted")
        ) state = "steering";
        else if (injection?.kind === "turn" && injection.state === "submitted") state = "started";
        else if (activation.state === "attached") state = "preparing";
        else if (activation.state === "retry_pending") state = "retrying";
        else state = "queued";
        const runtime = deliveryRuntime(activation.payload_json);
        const steeringWaitReason = recipientCurrentlyAuthorized && (state === "queued" || state === "retrying")
          ? this.steeringWaitReason(activation) : undefined;
        const liveProgress = injection && recipientCurrentlyAuthorized && state === "delivered"
          ? this.liveProgress(projectId, activation.agent_id, activation.id, injection) : undefined;
        let eligibility: MessageDeliveryReceiptDto["eligibility"];
        if (recipientCurrentlyAuthorized) {
          if (["processed", "recovered", "cancelled"].includes(state)) {
            eligibility = { state: "finished", since: latestAttemptAt };
          } else if (state === "unconfirmed" || state === "run_unconfirmed" || activation.state === "outcome_unknown") {
            eligibility = activation.state === "outcome_unknown" ? pendingEligibility.get(activation.id) : undefined;
            eligibility ??= { state: "held", reason: settingsHold ? "settings_transition" : "recovery_required", since: latestAttemptAt };
          } else if (state === "failed" || state === "retry_exhausted") {
            eligibility = { state: "finished", since: latestAttemptAt };
          } else if (injection?.state === "acknowledged") {
            eligibility = { state: "acknowledged", since: injection.acknowledged_at ?? injection.updated_at };
          } else if (state === "preparing" || state === "started" || state === "steering") {
            eligibility = { state: "attached", since: latestAttemptAt };
          } else eligibility = pendingEligibility.get(activation.id);
        }
        return {
          activationId: heldRollover?.root_activation_id ?? activation.id,
          targetAgentId: activation.agent_id,
          ...(failures.has(activation.id) ? { providerFailure: { ...failures.get(activation.id)!, ...(requiredReplyExhausted ? { recovery: "stopped" as const, nextRetryAt: undefined } : {}) } } : {}),
          ...(runtime ? { runtime } : {}),
          ...(injection?.execution_id ? { executionId: injection.execution_id } : {}),
          ...(recoveryInjection?.execution_id
            ? { recoveryExecutionId: recoveryInjection.execution_id }
            : {}),
          state,
          ...(eligibility ? { eligibility } : {}),
          ...(deleted ? { queueDeletionConfirmed: true as const } : {}),
          ...(explicitlyCancelledQueue && !mayHaveBeenDelivered ? { queueDeliveryCancelled: true as const } : {}),
          ...(decisionRepair ? {taskDecisionRepairHold:true as const} : {}),
          ...(settingsHold ? {settingsTransitionHold:settingsHold.retryable && !heldRollover && !decisionRepair ? "retry_available" as const : "review_required" as const} : {}),
          ...(heldRollover ? {contextRolloverHold:!decisionRepair && canRetryHeldHumanRollover(heldRollover)
            ? "retry_available" as const : "review_required" as const,
            contextRolloverAttemptId:heldRollover.continuation_activation_id} : {}),
          ...(activation.dispatch_policy === "next_run" && ["pending", "retry_pending"].includes(activation.state)
            ? { queuedForNextRun: true as const } : {}),
          ...(steeringWaitReason ? { steeringWaitReason } : {}),
          updatedAt: [
            latestAttemptAt,
            recovery?.valid ? recovery.updated_at : undefined,
            recoveryInjection?.updated_at,
            injection?.updated_at,
            activation.updated_at,
          ].filter((value): value is string => Boolean(value)).sort().at(-1)!,
          attemptCount,
          ...(injection?.state === "acknowledged" ? { providerAcknowledged: true as const } : {}),
          ...(state === "cancelled" && requiredReplyExhausted ? { replyRecoveryCancelled: true as const } : {}),
          ...(state === "cancelled" && !requiredReplyExhausted && injection?.state === "acknowledged" ? {
            // A scheduler cancellation is a fence, not an observed process
            // exit. Only the completed teardown operation confirms stopping.
            runStopState: injection.run_stop_operation_state === "completed" ? "stopped" as const
              : injection.run_stop_operation_state === "pending" || injection.run_stop_operation_state === "claimed" ? "stopping" as const
              : "unconfirmed" as const,
          } : {}),
          ...(
            ((settingsHold?.retryable === true) || (!settingsHold &&
              (state === "undelivered" || state === "run_unconfirmed" || state === "retry_exhausted" || state === "failed")))
            && !unresolvedSteering.has(activation.id) && !decisionRepair && (!settingsHold || !heldRollover)
            && (!heldRollover || canRetryHeldHumanRollover(heldRollover))
            && recipientCurrentlyAuthorized
            && this.runtimeScopeAuthority.recipientAuthorizedForActivationScope(
              activation.project_id,
              activation.agent_id,
              activation.scope_key,
            )
              ? {
                canRetry: true as const,
                ...(heldRollover || activation.state === "outcome_unknown" || (requiredReplyExhausted && mayHaveBeenDelivered)
                  ? { retryMayDuplicate: true as const }
                  : {}),
              }
              : {}
          ),
          ...(injection ? { injectionId: injection.id, injectionKind: injection.kind } : {}),
          ...(liveProgress ? { liveProgress } : {}),
          ...(recovery?.valid ? { recoveryAt: recovery.recover_at } : {}),
          ...(!decisionRepair && recovery?.valid && recovery.state === "grace_period" ? { canLetCurrentRunFinish: true } : {}),
          ...(recovery?.recovery_activation_id
            ? { recoveryActivationId: recovery.recovery_activation_id }
            : {}),
        };
      });
      receiptsByCommunication.set(communicationEventId, receipts);
    }
    return receiptsByCommunication;
  }

  private deliveryProviderFailures(projectId: string, ids: string[]): Map<string, NonNullable<MessageDeliveryReceiptDto["providerFailure"]>> {
    const failures = new Map<string, NonNullable<MessageDeliveryReceiptDto["providerFailure"]>>();
    if (!ids.length) return failures;
    // One exact-lineage batch; never use latest Agent failure or selected model
    // as evidence for a different message. Canonical recovery owns every clock.
    const rows = this.sqlite.prepare(`
      WITH RECURSIVE chain(root, id) AS (
        SELECT value, value FROM json_each(?)
        UNION
        SELECT chain.root, retry.predecessor_activation_id FROM chain
        JOIN activation_delivery_retry_lineage retry ON retry.successor_activation_id = chain.id
        UNION
        SELECT chain.root, reply.recovery_activation_id FROM chain
        JOIN required_reply_obligations reply ON reply.source_activation_id = chain.id
        JOIN agent_activations root ON root.id = chain.root
        WHERE reply.recovery_activation_id IS NOT NULL AND reply.project_id = root.project_id
          AND reply.agent_id = root.agent_id AND reply.scope_key = root.scope_key
      )
      SELECT chain.root, run.id, run.agent_id, run.status, run.provider_failure_json,
        CASE WHEN json_valid(run.provider_failure_json) THEN
          CASE WHEN run.status <> 'completed' AND json_extract(run.provider_failure_json, '$.category') IN ('quota_exhausted','rate_limit','throttled','capacity','unavailable') THEN
            (SELECT MAX(activity.seq) FROM activity_projection activity
          JOIN provider_inputs provider ON provider.execution_id = activity.execution_id
          WHERE provider.scheduler_run_id = run.id AND activity.agent_id = run.agent_id
            AND json_extract(activity.event_json, '$.type') = 'error')
          END END AS failure_activity_seq,
        wake.state AS wake_state, wake.available_at, wake.terminal_outcome,
        selected.state AS selected_state, selected.available_at AS selected_available_at
      FROM chain JOIN agent_activations selected ON selected.id = chain.root
      JOIN scheduler_run_activations attached ON attached.activation_id = chain.id
      JOIN scheduler_runs run ON run.id = attached.run_id AND run.project_id = ?
      LEFT JOIN required_reply_obligations reply ON reply.run_id = run.id AND reply.source_activation_id = chain.id
      JOIN agent_activations wake ON wake.id = COALESCE(reply.recovery_activation_id, chain.id)
      ORDER BY chain.root, run.created_at DESC, run.rowid DESC
    `).all(JSON.stringify(ids), projectId) as Array<{root:string;id:string;agent_id:string;failure_activity_seq:number|null;status:string;provider_failure_json:string|null;wake_state:string;available_at:string;terminal_outcome:string|null;selected_state:string;selected_available_at:string}>;
    const latest = new Map<string, typeof rows[number]>();
    const classified = new Set<string>();
    for (const row of rows) {
      if (!latest.has(row.root)) latest.set(row.root, row);
      const current = latest.get(row.root)!;
      if (classified.has(row.root) || current.status === "completed") continue;
      let detail: Record<string, unknown>;
      try { detail = JSON.parse(row.provider_failure_json ?? "null"); } catch { continue; }
      if (!detail || typeof detail !== "object") continue;
      classified.add(row.root);
      if (!["quota_exhausted", "rate_limit", "throttled", "capacity", "unavailable"].includes(String(detail.category))) continue;
      const resetAt = detail.category === "quota_exhausted" ? providerResetAt(detail.quotaResetAt) : undefined;
      const selectedPending = current.selected_state === "pending" || current.selected_state === "retry_pending";
      const pending = selectedPending || current.wake_state === "pending" || current.wake_state === "retry_pending";
      failures.set(row.root, {
        category: detail.category as NonNullable<MessageDeliveryReceiptDto["providerFailure"]>["category"],
        ...(Number.isSafeInteger(row.failure_activity_seq) && row.failure_activity_seq! > 0
          ? { activityId: `${row.agent_id}:activity:${row.failure_activity_seq}` } : {}),
        runId: row.id,
        ...(typeof detail.engineId === "string" && /^[a-z][a-z0-9_-]{0,63}$/u.test(detail.engineId) ? { providerId: detail.engineId } : {}),
        ...(typeof detail.model === "string" && detail.model.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(detail.model) ? { model: detail.model } : {}),
        ...(resetAt ? { resetAt } : {}),
        ...(detail.category === "quota_exhausted" && PROVIDER_QUOTA_LIMITS.includes(detail.quotaLimit as ProviderQuotaLimit) ? { quotaLimit: detail.quotaLimit as ProviderQuotaLimit } : {}),
        recovery: current.status === "leased" || current.status === "running" ? "retrying"
          : pending ? "scheduled" : current.terminal_outcome === "retry_exhausted" ? "stopped" : "action_required",
        ...(pending ? { nextRetryAt: selectedPending ? current.selected_available_at : current.available_at } : {}),
      });
    }
    return failures;
  }

  communicationRecipientAgentIds(projectId: string, communicationId: string): string[] {
    return (this.sqlite.prepare(`
      SELECT DISTINCT activation.agent_id
      ${communicationRecipientQuery}
      ORDER BY activation.agent_id
    `).all(communicationId, communicationId, projectId) as Array<{ agent_id: string }>)
      .map((row) => row.agent_id);
  }
}
