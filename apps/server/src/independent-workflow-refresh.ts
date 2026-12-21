import {createHash} from 'node:crypto';
import {runExitUnprovenSql, stableJson, type AgentStore, type CoordinationV3Store} from '@ponderosa/agents';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// Only native, first-attempt Requests on a root path with a directly verifiable input qualify.
export function independentWorkflowRefreshProof(
  store: AgentStore, coordination: CoordinationV3Store, activationId: string, sessionId: string, runId?: string,
): string | undefined {
  const db = store.sqlite;
  const owner = db.prepare(`
    SELECT a.agent_id agentId,a.project_id projectId,a.scope_key scopeKey,a.payload_json activation,
      r.id requestId,r.conversation_id chatId,r.payload_json payload,attempt.id attemptId,
      e.id executionId,e.revision,e.input_text executionInput,s.input_text input,attempt.input_hash inputHash,
      s.id stepExecutionId,s.step_id stepId,v.definition_json definition,
      prev.step_id previousStep,sealed.id sealId,sealed.content_hash sealHash,sealed.result_json sealedResult,
      binding.bindings_json bindings
    FROM agent_activations a
    JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='request'
    JOIN coordination_requests r ON r.id=source.source_id
    JOIN branch_attempts attempt ON attempt.request_id=r.id AND r.id='branch:'||attempt.id
    JOIN branch_step_executions s ON s.id=attempt.step_execution_id
    JOIN branch_executions e ON e.id=s.execution_id
    JOIN branches b ON b.id=e.branch_id
    JOIN branch_versions v ON v.id=e.version_id AND v.branch_id=b.id
    JOIN branch_bindings binding ON binding.id=e.binding_revision_id AND binding.branch_id=b.id
    JOIN agents agent ON agent.id=a.agent_id AND agent.project_id=a.project_id AND agent.conversation_id=r.conversation_id
    JOIN branch_paths path ON path.id=s.path_id AND path.execution_id=e.id AND path.step_execution_id=s.id
    LEFT JOIN branch_sealed_results sealed ON sealed.id=path.last_result_id AND sealed.execution_id=e.id AND sealed.path_id=path.id
    LEFT JOIN branch_step_executions prev ON prev.id=sealed.step_execution_id AND prev.execution_id=e.id AND prev.path_id=path.id
    LEFT JOIN branch_attempts terminal ON terminal.id=sealed.terminal_attempt_id AND terminal.step_execution_id=prev.id
    LEFT JOIN coordination_requests result ON result.id=terminal.request_id
    WHERE a.id=? AND a.kind='coordination_request' AND a.scope_key='conversation:'||r.conversation_id
      AND r.project_id=a.project_id AND r.recipient_agent_id=a.agent_id AND r.state='open' AND r.version=0
      AND r.requester_agent_id IS NULL AND r.origin_run_id IS NULL AND r.communication_event_id IS NULL AND r.reply_authority_json IS NULL
      AND agent.deleted_at IS NULL AND agent.active_session_id=? AND b.deleting=0
      AND e.state IN ('running','waiting') AND e.cancel_requested=0 AND e.parent_execution_id IS NULL
      AND json_extract(e.provenance_json,'$.source') IN ('manual','trigger')
      AND attempt.purpose='step' AND attempt.number=1 AND attempt.state='waiting' AND attempt.cancel_requested=0
      AND attempt.recovery_of_request_id IS NULL AND attempt.process_identity_json IS NULL AND s.state='waiting' AND s.invocation=1
      AND path.state='active' AND path.parent_path_id IS NULL AND path.fork_invocation_id IS NULL
      AND path.node_id=s.step_id AND path.input_text=s.input_text
      AND (path.last_result_id IS NULL OR (prev.state='completed' AND terminal.state='completed'
        AND result.state='completed' AND terminal.result_json=sealed.result_json AND prev.result_json=sealed.result_json))
      AND NOT EXISTS(SELECT 1 FROM branch_attempts other WHERE other.step_execution_id=s.id AND other.id<>attempt.id)
      AND NOT EXISTS(SELECT 1 FROM branch_step_executions other JOIN branch_attempts pending ON pending.step_execution_id=other.id
        JOIN coordination_requests dependency ON dependency.id=pending.request_id
        WHERE other.execution_id=e.id AND other.id<>s.id AND dependency.state='outcome_unknown')
      AND NOT EXISTS(SELECT 1 FROM activation_sources extra WHERE extra.activation_id=a.id
        AND (extra.source_kind NOT IN ('request','settings_transition_reservation_wait','settings_transition_release',
          'settings_transition_retry_pending','workflow_context_refresh','independent_workflow_refresh')
          OR extra.source_kind='request' AND extra.source_id<>r.id))
      AND ((? IS NULL AND a.state='pending') OR (? IS NOT NULL AND a.state='attached'
        AND EXISTS(SELECT 1 FROM scheduler_run_activations current JOIN scheduler_runs lease ON lease.id=current.run_id
          WHERE current.activation_id=a.id AND current.run_id=? AND current.consumed_at IS NULL
            AND lease.status IN ('leased','running') AND lease.prompt_injection_state='not_injected'
            AND lease.agent_id=a.agent_id AND lease.project_id=a.project_id AND lease.scope_key=a.scope_key)))
      AND NOT EXISTS(SELECT 1 FROM scheduler_run_activations h WHERE h.activation_id=a.id AND h.run_id IS NOT ?)
      AND (SELECT complete FROM prompt_injection_backfill WHERE singleton=1)=1
      AND NOT EXISTS(SELECT 1 FROM prompt_injection_members member JOIN scheduler_prompt_injections injection ON injection.id=member.injection_id
        WHERE member.activation_id=a.id AND (injection.run_id IS NOT ? OR injection.state<>'pending'
          OR injection.submitted_at IS NOT NULL OR injection.acknowledged_at IS NOT NULL OR injection.provider_turn_id IS NOT NULL))
  `).get(activationId,sessionId,runId??null,runId??null,runId??null,runId??null,runId??null) as
    Record<'agentId'|'projectId'|'scopeKey'|'activation'|'requestId'|'chatId'|'payload'|'attemptId'|'executionId'|
      'executionInput'|'input'|'inputHash'|'stepId'|'definition'|'bindings',string> &
    {revision:number;stepExecutionId:string;previousStep:string|null;sealId:string|null;sealHash:string|null;sealedResult:string|null} | undefined;
  if (!owner || sha256(owner.input)!==owner.inputHash || coordination.activeContextRollover(owner.agentId) ||
      coordination.contextRecovery.active(owner.agentId) || store.stoppedProviderSessionBoundary(owner.agentId) ||
      store.uncertainProviderContextRecoveryBoundary(owner.agentId)) return;
  const historicalSources = coordination.interruptedProviderSwitchSourceIds(owner.agentId,owner.projectId,owner.scopeKey);
  const earlier = db.prepare(`
    SELECT old.id,old.fencing_token fence FROM scheduler_runs old
    WHERE old.agent_id=? AND old.provider_session_id=? AND old.status='outcome_unknown'
      AND old.prompt_injection_state<>'not_injected'
    ORDER BY old.fencing_token
  `).all(owner.agentId,sessionId) as Array<{id:string;fence:number}>;
  if (!earlier.length || earlier.some(({id})=>!historicalSources.includes(id)) ||
      coordination.wakesInterruptedProviderWork(activationId,new Set(historicalSources))) return;
  const unsafe = db.prepare(`
    SELECT 1 FROM scheduler_runs old WHERE old.id IN (SELECT value FROM json_each(?))
      AND (old.project_id<>? OR old.scope_key<>? OR old.terminal_at IS NULL OR old.prompt_injection_state<>'injected'
        OR NOT EXISTS(SELECT 1 FROM scheduler_prompt_injections turn WHERE turn.run_id=old.id AND turn.kind='turn'
          AND turn.state='acknowledged' AND turn.acknowledged_at IS NOT NULL)
        OR ${runExitUnprovenSql('old.id','old.prompt_injection_state')}
        OR EXISTS(SELECT 1 FROM provider_operation_outbox op WHERE op.run_id=old.id AND op.state<>'completed')
        OR (SELECT count(*) FROM scheduler_run_activations attached WHERE attached.run_id=old.id)<>1
        OR NOT EXISTS(
          SELECT 1 FROM activation_sources link JOIN scheduler_run_activations reuse ON reuse.activation_id=link.activation_id
          JOIN scheduler_runs successor ON successor.id=reuse.run_id
          WHERE link.source_kind='interrupted_provider_switch' AND link.source_id=old.id AND reuse.consumed_at IS NOT NULL
            AND successor.agent_id=old.agent_id AND successor.project_id=old.project_id AND successor.scope_key=old.scope_key
            AND successor.provider_session_id=old.provider_session_id AND successor.fencing_token>old.fencing_token
            AND successor.status='completed' AND successor.prompt_injection_state='injected')
        OR NOT EXISTS(
          SELECT 1 FROM scheduler_run_activations attached
          JOIN agent_activations prior ON prior.id=attached.activation_id
          JOIN activation_sources source ON source.activation_id=prior.id AND source.source_kind='request'
          JOIN coordination_requests request ON request.id=source.source_id
          JOIN branch_attempts attempt ON attempt.request_id=request.id
          JOIN branch_step_executions step ON step.id=attempt.step_execution_id
          JOIN branch_executions oldExecution ON oldExecution.id=step.execution_id
          WHERE attached.run_id=old.id AND attached.consumed_at IS NULL AND prior.state='outcome_unknown'
            AND request.state='outcome_unknown' AND request.recipient_agent_id=old.agent_id AND request.project_id=old.project_id
            AND request.conversation_id=? AND oldExecution.id<>? AND oldExecution.state='canceled'
            AND NOT EXISTS(SELECT 1 FROM branch_executions child WHERE child.parent_execution_id=oldExecution.id)
            AND NOT EXISTS(SELECT 1 FROM branch_resources resource WHERE resource.execution_id=oldExecution.id)
            AND NOT EXISTS(
              SELECT 1 FROM branch_step_executions priorStep JOIN branch_attempts priorAttempt ON priorAttempt.step_execution_id=priorStep.id
              WHERE priorStep.execution_id=oldExecution.id AND ((priorAttempt.process_identity_json IS NOT NULL AND NOT EXISTS(
                  SELECT 1 FROM branch_checkpoints exitProof WHERE exitProof.execution_id=oldExecution.id
                    AND exitProof.kind='script_process_exit'
                    AND exitProof.transition_key='process-exit:'||priorAttempt.id||':'||priorAttempt.fence))
                OR priorAttempt.state NOT IN ('completed','failed','canceled','outcome_unknown','skipped')
                OR EXISTS(SELECT 1 FROM activation_sources branchSource
                  JOIN scheduler_run_activations branchAttachment ON branchAttachment.activation_id=branchSource.activation_id
                  JOIN scheduler_runs branchRun ON branchRun.id=branchAttachment.run_id
                  WHERE branchSource.source_kind='request' AND branchSource.source_id=priorAttempt.request_id
                    AND (branchRun.status IN ('leased','running') OR EXISTS(
                      SELECT 1 FROM provider_process_authority process WHERE process.run_id=branchRun.id)))))))
    UNION ALL SELECT 1 FROM provider_process_authority WHERE agent_id=? AND run_id IS NOT ?
    UNION ALL SELECT 1 FROM scheduler_runs WHERE agent_id=? AND id IS NOT ? AND status IN ('leased','running')
    UNION ALL SELECT 1 FROM agent_run_pauses WHERE agent_id=? AND state IN ('paused','resume_requested')
    LIMIT 1
  `).get(JSON.stringify(earlier.map(row=>row.id)),owner.projectId,owner.scopeKey,owner.chatId,owner.executionId,
    owner.agentId,runId??null,owner.agentId,runId??null,owner.agentId);
  if (unsafe) return;
  try {
    const definition = JSON.parse(owner.definition);
    const step = definition.steps.find((node: {id:string})=>node.id===owner.stepId);
    const request = JSON.parse(owner.payload);
    const activation = JSON.parse(owner.activation);
    if (definition.state || definition.controls.length || step?.kind!=='agent' || !['persistent_agent','persistent_organization'].includes(step.target?.kind) ||
        JSON.parse(owner.bindings).agents?.[step.target.ref]!==owner.agentId ||
        Object.keys(request).sort().join(',')!=='input,safety,text' || typeof request.text!=='string' ||
        typeof request.safety!=='string' || request.input!==owner.input) return;
    if (owner.sealedResult) {
      const result = JSON.parse(owner.sealedResult);
      if (sha256(owner.sealedResult)!==owner.sealHash || result.failed!==false || result.output!==owner.input ||
          definition.edges.filter((edge: {from:string;to:string;on:string})=>
            edge.from===owner.previousStep && edge.to===owner.stepId && edge.on==='success').length!==1) return;
    } else if (owner.sealId || owner.stepId!==definition.entry || owner.input!==owner.executionInput) return;
    const workflowQueue = step.jobHandling==='queue';
    if (stableJson(activation)!==stableJson({requestId:owner.requestId,requesterAgentId:null,request,
      ...(workflowQueue?{dispatch:{activeRunDelivery:'queue'}}:{})})) return;
    const receipt = coordination.replayCoordinate({
      projectId:owner.projectId,conversationId:owner.chatId,actorScope:`branch:${owner.executionId}`,idempotencyKey:owner.attemptId,
      requests:[{requestId:owner.requestId,recipientAgentId:owner.agentId,lifetime:{kind:'indefinite'},payload:request,
        ...(workflowQueue?{workflowQueue:true}:{})}],
    });
    if (receipt?.requestIds.length!==1 || receipt.requestIds[0]!==owner.requestId) return;
    return sha256(stableJson({owner,earlier,sessionId}));
  } catch { return undefined; }
}
