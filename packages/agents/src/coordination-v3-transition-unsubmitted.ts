function noSubmissionSql(run:string):string {
  return `(${run}.prompt_injection_state='not_injected'
    AND NOT EXISTS(SELECT 1 FROM scheduler_prompt_injections injection WHERE injection.run_id=${run}.id
      AND (injection.state NOT IN ('pending','cancelled') OR injection.submitted_at IS NOT NULL
        OR injection.acknowledged_at IS NOT NULL OR injection.provider_turn_id IS NOT NULL)))`;
}

function runUnsubmittedSql(run:string):string {
  return `(${noSubmissionSql(run)} AND ${run}.started_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM provider_inputs input WHERE input.scheduler_run_id=${run}.id OR input.execution_id=${run}.id))`;
}

/** The fresh memory replacement packet can only use the native guarded write
 * path. Its immutable membership and absence of write/process evidence let
 * startup return the input without reopening the retired generation. */
export function assistantMemoryRefreshUnsubmittedSql(run:string):string {
  return `(${noSubmissionSql(run)}
    AND ${run}.context_disposition IN ('fresh_task','reseeded')
    AND NOT ${runExitUnprovenSql(`${run}.id`,`${run}.prompt_injection_state`)}
    AND EXISTS(SELECT 1 FROM scheduler_run_activations attached
      JOIN agent_activations a ON a.id=attached.activation_id AND a.kind='human_message'
      JOIN activation_sources marker ON marker.activation_id=a.id AND marker.source_kind='assistant_memory_refresh'
      JOIN scheduler_runs retired ON retired.id=marker.source_id AND retired.agent_id=${run}.agent_id
        AND retired.project_id=${run}.project_id AND retired.scope_key=${run}.scope_key
        AND retired.status='completed' AND retired.prompt_injection_state='injected'
        AND retired.fencing_token<${run}.fencing_token
      JOIN memory_exposure_runs receipt ON receipt.run_id=retired.id
        AND json_type(receipt.assistant_retirement_json,'$.cutoff_ordinal') IN ('integer','real')
      JOIN provider_inputs packet ON packet.scheduler_run_id=${run}.id AND packet.execution_id=${run}.id
        AND packet.agent_id=${run}.agent_id AND packet.project_id=${run}.project_id
      JOIN scheduler_prompt_injections injection ON injection.run_id=${run}.id AND injection.kind='turn'
      WHERE attached.run_id=${run}.id AND attached.consumed_at IS NULL
        AND a.agent_id=${run}.agent_id AND a.project_id=${run}.project_id AND a.scope_key=${run}.scope_key
        AND json_extract(packet.source_manifest_json,'$.schemaVersion')=3
        AND json_extract(packet.source_manifest_json,'$.providerSessionDisposition')=${run}.context_disposition
        AND json_array_length(packet.source_manifest_json,'$.activationIds')=1
        AND json_extract(packet.source_manifest_json,'$.activationIds[0]')=a.id
        AND json_array_length(injection.activation_ids_json)=1
        AND json_extract(injection.activation_ids_json,'$[0]')=a.id
        AND NOT EXISTS(SELECT 1 FROM scheduler_run_activations other WHERE other.run_id=${run}.id AND other.activation_id<>a.id)))`;
}

// A fenced host return can attest a prepared packet only before submission.
// The receipt, packet, and cancelled injection must name the same work.
function deferredPreparedPromptSql(activation:string, run:string):string {
  return `(${noSubmissionSql(run)} AND ${run}.status='cancelled' AND ${run}.side_effects_fenced_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM provider_inputs packet
      JOIN activation_sources receipt ON receipt.activation_id=${activation}.id AND receipt.source_id=${run}.id
      WHERE packet.execution_id=${run}.id AND packet.scheduler_run_id=${run}.id
        AND packet.agent_id=${run}.agent_id AND packet.project_id=${run}.project_id
        AND EXISTS (SELECT 1 FROM json_each(packet.source_manifest_json,'$.activationIds') item WHERE item.value=${activation}.id)
        AND ((receipt.source_kind='retained_prompt_admission_deferred' AND ${run}.context_disposition='continued_session')
          OR (receipt.source_kind='moderator_prompt_admission_deferred' AND EXISTS (
            SELECT 1 FROM moderator_followups plan
            JOIN json_each(packet.source_manifest_json,'$.moderatorChallengeScope') challenge
              ON challenge.key='moderator-followup:' || plan.id AND challenge.type='array'
            WHERE plan.reminder_activation_id=${activation}.id AND plan.project_id=${activation}.project_id
              AND plan.respondent_id=${activation}.agent_id AND ${activation}.scope_key='conversation:' || plan.conversation_id
              AND plan.id=json_extract(${activation}.payload_json,'$.moderatorFollowupId')))))
    AND EXISTS (SELECT 1 FROM scheduler_prompt_injections delivery WHERE delivery.run_id=${run}.id
      AND delivery.kind='turn' AND delivery.state='cancelled'
      AND EXISTS (SELECT 1 FROM json_each(delivery.activation_ids_json) item WHERE item.value=${activation}.id)))`;
}

/** Exact queued work requires an unstarted Run or an attributable no-write
 * proof. Branch report recovery uses its own proof. */
export function transitionUnsubmittedActivationSql(activation:string):string {
  return `(NOT (${activation}.kind='coordination_request' AND json_type(${activation}.payload_json,'$.resultRepair') IS NOT NULL)
    AND ((${activation}.state='pending' AND NOT EXISTS (
      SELECT 1 FROM scheduler_run_activations attached WHERE attached.activation_id=${activation}.id))
    OR (${activation}.state IN ('pending','retry_pending')
      AND EXISTS (SELECT 1 FROM scheduler_run_activations attached WHERE attached.activation_id=${activation}.id)
      AND NOT EXISTS (
        SELECT 1 FROM scheduler_run_activations attached
        LEFT JOIN scheduler_runs run ON run.id=attached.run_id
        WHERE attached.activation_id=${activation}.id AND (
          run.id IS NULL OR run.project_id<>${activation}.project_id OR run.agent_id<>${activation}.agent_id
          OR run.scope_key<>${activation}.scope_key OR run.status NOT IN ('failed','cancelled')
          OR run.terminal_at IS NULL OR attached.consumed_at IS NOT NULL
          OR NOT (${runUnsubmittedSql('run')} OR ${deferredPreparedPromptSql(activation,'run')}
            OR ${assistantMemoryRefreshUnsubmittedSql('run')})
        )
      ))
    OR CASE WHEN ${activation}.state='retry_pending' THEN
      CASE WHEN (SELECT complete FROM prompt_injection_backfill WHERE singleton=1)=1
        THEN ${steeringRefusalSql(activation, true)}
        ELSE ${steeringRefusalSql(activation, false)} END
      ELSE 0 END))`;
}

// CASE prevents SQLite from planning a correlated legacy membership walk on
// the indexed execution path.
function steeringRefusalSql(activation: string, indexed: boolean): string {
  const members = (injection: string): string => indexed
    ? `prompt_injection_members ${injection}_member JOIN scheduler_prompt_injections ${injection}
        ON ${injection}.id=${injection}_member.injection_id`
    : `scheduler_prompt_injections ${injection} JOIN json_each(${injection}.activation_ids_json) ${injection}_member`;
  const matched = (injection: string): string =>
    `${injection}_member.${indexed ? 'activation_id' : 'value'}=${activation}.id`;
  return `    ((CASE WHEN ${activation}.state='retry_pending'
      AND ${activation}.kind IN ('human_message','ordinary_message','urgent_message','coordination_request')
      THEN (
        -- Steer can leave attachments to a completed Run even though none
        -- of the attempts were accepted. Every attempt must agree.
        WITH attempts AS (
          SELECT injection.run_id, CASE WHEN
            injection.kind='steer' AND injection.state='cancelled'
            AND injection.terminal_at IS NOT NULL AND injection.acknowledged_at IS NULL
            AND injection.provider_turn_id IS NULL AND source.status='completed'
            AND source.terminal_at IS NOT NULL AND source.prompt_injection_state='injected'
            AND source.project_id=${activation}.project_id AND source.agent_id=${activation}.agent_id
            AND source.scope_key=${activation}.scope_key
            THEN 1 ELSE 0 END AS refused
          FROM ${members('injection')}
          LEFT JOIN scheduler_runs source ON source.id=injection.run_id
          WHERE ${matched('injection')}
        )
        SELECT coalesce(min(refused),0)=1 AND NOT EXISTS (
          SELECT 1 FROM scheduler_run_activations attached
          WHERE attached.activation_id=${activation}.id
            AND attached.run_id NOT IN (SELECT run_id FROM attempts)
        )
        FROM attempts
      )
      ELSE 0 END)
    OR (CASE WHEN ${activation}.state='retry_pending' AND ${activation}.dispatch_policy='next_run'
      AND ${activation}.steering_wait_reason='provider_unsupported'
      AND (${activation}.kind IN ('coordination_request','ordinary_message')
        OR (${activation}.kind='urgent_message' AND ${activation}.prompt_class<>'human'))
      THEN NOT EXISTS (SELECT 1 FROM scheduler_run_activations attached WHERE attached.activation_id=${activation}.id)
      -- The unsupported result is a definite no-write refusal. Its cancelled
      -- steer remains exact audit evidence after the old attachment is removed.
      AND EXISTS (
        SELECT 1 FROM ${members('refused')}
        JOIN scheduler_runs source ON source.id=refused.run_id
        WHERE ${matched('refused')} AND refused.kind='steer' AND refused.state='cancelled'
          AND refused.submitted_at IS NOT NULL AND refused.terminal_at IS NOT NULL
          AND refused.acknowledged_at IS NULL AND refused.provider_turn_id IS NULL
          AND source.project_id=${activation}.project_id AND source.agent_id=${activation}.agent_id
          AND source.scope_key=${activation}.scope_key AND source.status='completed'
          AND source.terminal_at IS NOT NULL AND source.prompt_injection_state='injected'
          AND NOT EXISTS (
            SELECT 1 FROM ${members('prior')}
            WHERE ${matched('prior')} AND prior.id<>refused.id
              AND (prior.state<>'cancelled' OR prior.submitted_at IS NOT NULL
                OR prior.acknowledged_at IS NOT NULL OR prior.provider_turn_id IS NOT NULL)
          )
      )
      ELSE 0 END))`;
}

/** True when nothing yet proves the exact Run's provider processes exited: an
 * unexited registration, a live authority, an unsettled or unknown start, or no
 * registration at all. A never-injected Run with no durable start admission is
 * proven never started, because every provider spawn requires one. */
export function runExitUnprovenSql(run:string,injection:string):string {
  return `(EXISTS(SELECT 1 FROM provider_process_authority live WHERE live.run_id=${run})
    OR EXISTS(SELECT 1 FROM host_lifecycle_commits registration WHERE registration.kind='provider-process-registration'
      AND json_extract(registration.receipt_json,'$.runId')=${run} AND NOT EXISTS(SELECT 1 FROM host_lifecycle_commits exited
        WHERE exited.kind='provider-process-exit' AND exited.identity=json_extract(registration.receipt_json,'$.authorityId')
          AND json_extract(exited.receipt_json,'$.result')='observed_exited'))
    OR EXISTS(SELECT 1 FROM host_lifecycle_commits claim WHERE claim.kind='provider-start-admission'
      AND json_extract(claim.receipt_json,'$.runId')=${run} AND (EXISTS(SELECT 1 FROM host_lifecycle_commits unknown
        WHERE unknown.kind='provider-start-unknown' AND unknown.identity=claim.identity) OR NOT EXISTS(SELECT 1 FROM host_lifecycle_commits settled
        WHERE settled.kind='provider-start-settlement' AND settled.identity=claim.identity)))
    OR NOT EXISTS(SELECT 1 FROM host_lifecycle_commits WHERE kind='provider-process-registration' AND json_extract(receipt_json,'$.runId')=${run})
      AND (${injection}<>'not_injected' OR EXISTS(SELECT 1 FROM host_lifecycle_commits WHERE kind='provider-start-admission' AND json_extract(receipt_json,'$.runId')=${run})))`;
}

/** Every handoff Run must be terminal, unsubmitted and drained. Keep all
 * failed Runs and receipts as history when a new rollover is later reserved. */
export function failedSettingsHandoffUnsubmittedSql(rollover:string):string {
  return `(${rollover}.state='failed' AND ${rollover}.terminal_at IS NOT NULL
    AND ${rollover}.handoff_event_id IS NULL AND ${rollover}.replacement_run_id IS NULL
    AND ${rollover}.continuation_activation_id IS NULL AND ${rollover}.replacement_session_id IS NULL
    AND NOT EXISTS(
      SELECT 1 FROM activation_sources source
      JOIN agent_activations handoff ON handoff.id=source.activation_id
      LEFT JOIN scheduler_run_activations attached ON attached.activation_id=handoff.id
      LEFT JOIN scheduler_runs run ON run.id=attached.run_id
      WHERE source.source_kind='context_rollover' AND source.source_id=${rollover}.id
        AND (handoff.kind<>'context_rollover_handoff' OR handoff.project_id<>${rollover}.project_id
          OR handoff.agent_id<>${rollover}.agent_id OR handoff.scope_key<>${rollover}.scope_key
          OR handoff.state NOT IN ('failed','cancelled') OR handoff.terminal_at IS NULL
          OR attached.run_id IS NOT NULL AND (
            run.id IS NULL OR run.project_id<>handoff.project_id OR run.agent_id<>handoff.agent_id
            OR run.scope_key<>handoff.scope_key OR run.status NOT IN ('failed','cancelled')
            OR run.terminal_at IS NULL OR attached.consumed_at IS NOT NULL OR NOT ${runUnsubmittedSql('run')}
            OR ${runExitUnprovenSql('run.id','run.prompt_injection_state')}
            OR EXISTS(SELECT 1 FROM provider_operation_outbox operation WHERE operation.run_id=run.id AND operation.state<>'completed')
          ))
    ))`;
}
