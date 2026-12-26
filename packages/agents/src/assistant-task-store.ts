import { assistantWorkerAvailable } from "./assistant-worker-availability.js";
import type { CommunicationEvent } from "@ponderosa/core";
import { createHash, randomUUID } from "node:crypto";
import {
  BRANCH_FINISHED_STATES, TERMINAL_REQUEST_STATES,
  type AssistantCorrectionReceipt, type AssistantTaskAssignment, type AssistantTask, type AssistantTaskLink, type AssistantTaskCreate, type AssistantTaskOwner, type AssistantTaskPatch,
  type AssistantTaskState, type AssistantTaskWatch, type AssistantTaskWatchEvidence,
  type AssistantTaskWatchInput, type AssistantTaskWatchTarget, type CoordinationRequestState,
} from "@ponderosa/core";
import { REQUEST_SOURCE_LINEAGE_CTE } from "./coordination-v3-request-lineage.js";
import type { RunAuthorizationV3 } from "./coordination-v3-types.js";
import { stableJson } from "./coordination-v3-canonical-json.js";
import { activeAgentOwnerSql, activeChatProductSql } from "./product-scope-sql.js";
import type { AgentStore } from "./store.js";
import type { WorkspaceStore } from "./workspace-store.js";
import type { CoordinationV3Store } from "./coordination-v3-store.js";

type TaskRow = AssistantTaskOwner & {
  id: string; communicationEventId: string; revision: number; state: AssistantTaskState;
  authored: string; details: string; activationId: string | null; sequence: number;
  createdAt: string; updatedAt: string;
};
type Correction = Omit<AssistantCorrectionReceipt, "status" | "resultVersion" | "reviewState">;
type Details = Omit<AssistantTaskCreate, "communicationEventId"> & Pick<AssistantTask, "progress" | "waitingOn" | "result" | "resultRevision" | "resultEvidence" | "resultVerification" | "assignments" | "instructionRevision" | "reviewConfirmation" | "feedbackEventIds" | "links"> & {
  corrections?: Correction[];
  legacyResultReceipt?: {revision: number; lineage: string};
};
type WatchRow = { id: string; taskId: string; input: string; nextCheckAt: string | null; createdAt: string; cursor: string | null; lastCheckedAt: string | null };
type Observation = { key: string; state: string; referenceId: string; legacyRecordedSince?: string };
type NativeTarget = Exclude<AssistantTaskWatchTarget, { kind: "external" | "gmail_arrival" }>;
type WakeOwner = (owner: AssistantTaskOwner) => boolean;
type GmailTarget = Extract<AssistantTaskWatchTarget, {kind:"gmail_arrival"}>;
/** Trusted connector boundary. An id denotes one subscription grant generation.
 * Transport fetches asynchronously and exposes only fully reconciled history pages.
 * Matching arrivals must respect the watch creation time, even after cursor expiry. */
export interface AssistantGmailArrivalSource {
  subscription(owner: AssistantTaskOwner, id: string): {mailboxId: string; startCursor: string; expiresAt: string} | undefined;
  history(owner: AssistantTaskOwner, target: GmailTarget, after: string, watchStartedAt: string): {
    from: string; through: string; coverage: "incremental" | "from_start";
    matchingInboxMessageIds: readonly string[];
  } | undefined;
}
type Access = {
  isAssistant: WakeOwner;
  gmailArrival?: AssistantGmailArrivalSource;
  canFollowTask?: WakeOwner;
  canReadBranch?(owner: AssistantTaskOwner, branchId: string): boolean;
  canReadExecution?(owner: AssistantTaskOwner, target: Extract<NativeTarget, {kind:"execution"}>): boolean;
  canManageDelegation?(owner: AssistantTaskOwner, target: AssistantTaskOwner): boolean;
  canReadDelegation?(owner: AssistantTaskOwner, target: { projectId: string; conversationId: string; agentId: string }): boolean;
  nextExternalCron?(recurrence: {expression:string;timezone:string}, after: string): string | undefined;
  canCheckExternal?(owner: AssistantTaskOwner, target: Extract<AssistantTaskWatchTarget, {kind:"external"}>): boolean;
};
const taskColumns = `id,project_id projectId,conversation_id conversationId,agent_id agentId,
  communication_id communicationEventId,state,revision,authored_json authored,details_json details,
  wake_activation_id activationId,wake_sequence sequence,created_at createdAt,updated_at updatedAt`;
const watchColumns = "id,task_id taskId,input_json input,next_check_at nextCheckAt,created_at createdAt,source_cursor cursor,last_checked_at lastCheckedAt";
const maxWakeEvidence = 100;
// Only the host can promote an interpreted activation to a worker assignment.
const committedComposerAssignment = (source: string) => `(
  COALESCE(json_extract(${source}.payload_json,'$.assistantInterpretation'),0)=0 OR EXISTS(
    SELECT 1 FROM runtime_communication_activation_intake i
    JOIN agent_activations a ON a.id=i.activation_id
    WHERE i.communication_id=${source}.id AND json_extract(a.payload_json,'$.assistantDisposition')='assignment'
      AND (a.state='consumed' OR EXISTS(
        SELECT 1 FROM assistant_tasks acknowledgement
        WHERE acknowledgement.id=json_extract(a.payload_json,'$.assistantAcknowledgementTaskId')
          AND acknowledgement.agent_id=a.agent_id AND acknowledgement.project_id=a.project_id
          AND a.scope_key='conversation:'||acknowledgement.conversation_id
          AND acknowledgement.communication_id=json_extract(${source}.payload_json,'$.communication.eventId')
      ))
  )
)`;
const active = (status: AssistantTaskState) => status === "open" || status === "waiting";
const missingGmailSource = "On-arrival Gmail watches require an authorized Gmail push subscription and mailbox history source. Ask the operator before choosing a scheduled watch.";
const historyId = (value: string): boolean => /^[0-9]{1,40}$/.test(value);
const executionTerminal = new Set<string>(BRANCH_FINISHED_STATES);
const allowedStates = new Set(["open", "waiting", "paused", "cancelled", "completed"]);
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,255}$/.test(value);
function note(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 4096) throw Error(`Invalid Assistant task ${label}`);
  return value.trim();
}
function notes(value: unknown, label: string, required = false): string[] {
  if (!Array.isArray(value) || value.length > 16 || (required && !value.length)) throw Error(`Invalid Assistant task ${label}`);
  return value.map(item => note(item, label));
}
function watchInput(input: AssistantTaskWatchInput): AssistantTaskWatchInput {
  const target = input?.target;
  if (!target || !id(target.id) || !["notify", "follow_through", "needs_user"].includes(input.commitment)) {
    throw Error("Invalid Assistant watch");
  }
  const { kind } = target;
  if (kind === "gmail_arrival") {
    if (input.event !== "arrival" || !id(target.mailboxId)) throw Error("Invalid Gmail arrival watch");
    return {target:{kind,id:target.id,mailboxId:target.mailboxId,query:note(target.query,"Gmail query")},
      event:input.event,commitment:input.commitment};
  }
  if (kind === "external") {
    if (input.event !== "poll" || !Number.isFinite(Date.parse(target.nextCheckAt))) throw Error("Invalid external watch schedule");
    const nextCheckAt = new Date(target.nextCheckAt).toISOString();
    if (target.recurrence) {
      const {expression,timezone} = target.recurrence;
      if (target.cadenceMs !== undefined || typeof expression !== "string" || expression.length > 120 ||
          typeof timezone !== "string" || timezone.length > 100) throw Error("Invalid external recurrence");
      return {target:{kind,id:target.id,nextCheckAt,recurrence:{expression,timezone}},event:input.event,commitment:input.commitment};
    }
    if (!Number.isSafeInteger(target.cadenceMs) || target.cadenceMs < 60_000 ||
        target.cadenceMs > 30 * 86_400_000) throw Error("Invalid external watch cadence");
    return {target:{kind,id:target.id,cadenceMs:target.cadenceMs,nextCheckAt},event:input.event,commitment:input.commitment};
  }
  if (!["terminal", "attention"].includes(input.event)) throw Error("Invalid native watch event");
  if (kind === "execution") {
    if (!id(target.versionId) || !id(target.branchId)) throw Error("Exact Branch and execution version required");
    return { target: { kind, id: target.id, branchId: target.branchId, versionId: target.versionId }, event: input.event, commitment: input.commitment };
  }
  if (kind === "request" && target.checkpoint !== undefined) {
    const {dueAt, policy} = target.checkpoint ?? {};
    if (input.event !== "terminal" || typeof dueAt !== "string" || !Number.isFinite(Date.parse(dueAt)) ||
        (policy !== "observe" && (policy !== "retry_unstarted" || input.commitment !== "follow_through"))) {
      throw Error("A Request checkpoint requires a due time and an accepted terminal watch policy");
    }
    return {target:{kind,id:target.id,checkpoint:{dueAt:new Date(dueAt).toISOString(),policy}},
      event:input.event,commitment:input.commitment};
  }
  if (kind !== "request" && kind !== "decision") throw Error("Unknown Assistant watch target");
  return { target: { kind, id: target.id }, event: input.event, commitment: input.commitment };
}

export class AssistantTaskStore {
  constructor(
    private readonly store: AgentStore, private readonly coordination: CoordinationV3Store,
    private readonly workspace: Pick<WorkspaceStore, "getDecision"> & Partial<Pick<WorkspaceStore, "listDecisions">>, private readonly access: Access,
  ) {}

  private get db() { return this.store.sqlite; }

  private checkpointScope(task: TaskRow): string {
    const {outcome,acceptanceCriteria,constraints,feedbackEventIds} = JSON.parse(task.details) as Details;
    return createHash("sha256").update(stableJson({outcome,acceptanceCriteria,constraints,feedbackEventIds})).digest("hex");
  }

  private ownerIsCurrent(owner: AssistantTaskOwner): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM agents a JOIN conversations c ON c.id=a.conversation_id
      WHERE a.id=? AND c.id=? AND c.project_id=? AND a.project_id=c.project_id
      AND c.branch_execution_id IS NULL AND ${activeAgentOwnerSql("a")} AND ${activeChatProductSql("c", "branches")}`)
      .get(owner.agentId, owner.conversationId, owner.projectId)) && this.access.isAssistant(owner);
  }
  private requireOwner(owner: AssistantTaskOwner): void {
    if (!this.ownerIsCurrent(owner)) throw Error("Assistant task owner unavailable");
  }
  private requireHumanSource(owner: AssistantTaskOwner, eventId: string): void {
    if (!id(eventId)) throw Error("Exact original human communication required");
    const queued = this.coordination.runtimeCommunication(eventId.startsWith("assistant-assignment:") ? eventId : `dispatch:${eventId}:${owner.agentId}`);
    const assignment = queued?.projectId === owner.projectId
      ? queued.payload as { assistantAssignment?: string; communication?: CommunicationEvent } | undefined : undefined;
    const source = assignment?.assistantAssignment === owner.agentId
      ? assignment.communication : this.store.getCommunicationEvent(owner.projectId, eventId);
    if (!source || source.sender.kind !== "user" || source.conversationId !== owner.conversationId ||
        (assignment?.assistantAssignment !== owner.agentId &&
         !this.coordination.communicationRecipientAgentIds(owner.projectId, eventId).includes(owner.agentId))) {
      throw Error("Exact Assistant human communication unavailable");
    }
  }
  private row(owner: AssistantTaskOwner, taskId: string): TaskRow | undefined {
    return this.db.prepare(`SELECT ${taskColumns} FROM assistant_tasks WHERE id=? AND agent_id=? AND conversation_id=? AND project_id=?`)
      .get(taskId, owner.agentId, owner.conversationId, owner.projectId) as TaskRow | undefined;
  }
  private project(row: TaskRow): AssistantTask {
    const { authored:_authored, details, activationId:_activation, sequence:_sequence, ...task } = row;
    const watches = this.db.prepare(`SELECT ${watchColumns} FROM assistant_task_watches WHERE task_id=? ORDER BY created_at,id`).all(row.id) as WatchRow[];
    const visible = watches.filter(watch => this.observe(row, JSON.parse(watch.input) as AssistantTaskWatchInput) !== undefined);
    const evidence = this.db.prepare(`SELECT e.id,watch_id watchId,e.state,reference_id referenceId,recorded_at recordedAt
      FROM assistant_task_watch_evidence e JOIN assistant_task_watches w ON w.id=e.watch_id
      WHERE w.task_id=? AND w.id IN (SELECT value FROM json_each(?)) AND e.state<>'check_succeeded'
      ORDER BY COALESCE(e.activation_id=?,0) DESC,e.recorded_at DESC,e.rowid DESC LIMIT ?`)
      .all(row.id, JSON.stringify(visible.map(watch => watch.id)),row.activationId,maxWakeEvidence) as AssistantTaskWatchEvidence[];
    const saved: Details = JSON.parse(details);
    const { corrections, legacyResultReceipt: _legacyResultReceipt, ...detailsView } = saved;
    return { ...task, ...detailsView, ...(corrections ? {
      corrections: corrections.map(correction => this.correctionReceipt(row.id, correction)),
    } : {}), links:saved.links.filter(link=>this.linkReadable(row,link)), watches:watches.flatMap(watch=>{
      const projected = this.projectWatch(watch);
      const readable = visible.includes(watch);
      if (readable) return [projected];
      return projected.target.kind === "gmail_arrival" ? [{...projected,needsConnection:true}] : [];
    }), evidence };
  }
  currentNativeEvidence(task: AssistantTask, evidence: AssistantTaskWatchEvidence): string | undefined {
    const watch = task.watches.find(watch => watch.id === evidence.watchId);
    if (!watch || watch.target.kind === "external" || watch.target.kind === "gmail_arrival") return;
    const row = this.db.prepare(`SELECT e.transition_key key FROM assistant_task_watch_evidence e
      JOIN assistant_task_watches w ON w.id=e.watch_id WHERE e.id=? AND w.id=? AND w.task_id=?`)
      .get(evidence.id, watch.id, task.id) as {key:string}|undefined;
    const key = row?.key.replace(/:delivery-recovery$/u, "");
    return key && this.observe(task,watch)?.some(item => item.key === key && item.state === evidence.state &&
      item.referenceId === evidence.referenceId) ? key : undefined;
  }

  private workspaceOrigin(owner: AssistantTaskOwner, requestId: string, target: AssistantTaskOwner): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM workspace_agent_actions a
      JOIN coordination_requests r ON r.id=a.id AND r.requester_agent_id IS NULL
        AND r.communication_event_id=a.id
      WHERE a.id=? AND a.source_agent_id=? AND a.operation='start_work'
        AND json_extract(a.result_json,'$.actionId')=a.id
        AND json_extract(a.result_json,'$.sourceAgentId')=a.source_agent_id
        AND json_extract(a.result_json,'$.sourceRunId')=a.source_run_id
        AND json_extract(a.result_json,'$.requestId')=r.id
        AND json_extract(a.result_json,'$.chatId')=r.conversation_id AND r.conversation_id=?
        AND json_extract(a.result_json,'$.projectId')=r.project_id AND r.project_id=?
        AND json_extract(a.result_json,'$.agentId')=r.recipient_agent_id AND r.recipient_agent_id=?
        AND json_extract(r.payload_json,'$.workspaceOrigin.actionId')=a.id
        AND json_extract(r.payload_json,'$.workspaceOrigin.agentId')=a.source_agent_id
        AND json_extract(r.payload_json,'$.workspaceOrigin.runId')=a.source_run_id`)
      .get(requestId,owner.agentId,target.conversationId,target.projectId,target.agentId));
  }

  private assignmentIsCurrent(owner: AssistantTaskOwner, binding: AssistantTaskAssignment, write = false): boolean {
    const request = this.coordination.getRequest(binding.requestId);
    const target = {projectId:binding.destinationProjectId,conversationId:binding.destinationChatId,agentId:binding.workerAgentId};
    return Boolean(this.access.canFollowTask?.(owner) !== false && request && !request.requesterAgentId && request.recipientAgentId === binding.workerAgentId &&
      request.projectId === binding.destinationProjectId && request.conversationId === binding.destinationChatId &&
      this.workspaceOrigin(owner,binding.workspaceActionId,target) &&
      this.access.canReadDelegation?.(owner,target) &&
      (!write || this.access.canManageDelegation?.(owner,target)));
  }

  /** Called at native provider admission and again at the submission fence. */
  workspaceFollowupRunCurrent(agentId: string, runId: string): boolean {
    const sources = this.db.prepare(`SELECT r.id, t.id taskId,
      t.project_id projectId,t.conversation_id conversationId,t.agent_id agentId,
      json_extract(r.payload_json,'$.assistantWorkspacePredecessor') predecessor,
      json_type(a.result_json,'$.taskAssignment') actionAssignmentType,
      json_extract(a.result_json,'$.taskAssignment.role') actionRole,
      json_extract(a.result_json,'$.taskAssignment.instructionRevision') actionRevision
      FROM scheduler_run_activations attached
      JOIN activation_sources source ON source.activation_id=attached.activation_id AND source.source_kind='request'
      JOIN coordination_requests r ON r.id=source.source_id AND r.recipient_agent_id=?
      LEFT JOIN workspace_agent_actions a ON a.id=r.id AND a.operation='start_work'
      LEFT JOIN assistant_tasks t ON t.id=CASE
        WHEN json_type(r.payload_json,'$.assistantWorkspacePredecessor')='text'
          THEN json_extract(r.payload_json,'$.assistantTaskId')
        WHEN a.id IS NOT NULL THEN COALESCE(json_extract(a.result_json,'$.taskAssignment.taskId'),
          (SELECT legacy.id FROM assistant_tasks legacy,json_each(legacy.details_json,'$.assignments') binding
            WHERE legacy.agent_id=a.source_agent_id AND json_extract(binding.value,'$.requestId')=r.id
              AND json_extract(binding.value,'$.workspaceActionId')=a.id LIMIT 1))
        END
      WHERE attached.run_id=? AND r.requester_agent_id IS NULL
        AND (json_type(r.payload_json,'$.assistantWorkspacePredecessor')='text'
          OR json_type(a.result_json,'$.taskAssignment') IS NOT NULL OR t.id IS NOT NULL)`)
      .all(agentId,runId) as Array<AssistantTaskOwner & {id:string;taskId:string|null;predecessor:string|null;
        actionAssignmentType:string|null;actionRole:AssistantTaskAssignment["role"]|null;actionRevision:number|null}>;
    return sources.every(({id,taskId,predecessor,actionAssignmentType,actionRole,actionRevision,...owner}) => {
      if (!taskId || !this.ownerIsCurrent(owner)) return false;
      const task = this.get(owner,taskId);
      const binding = task?.assignments?.find(item=>item.requestId === id);
      const correction = task?.corrections?.at(-1);
      if (!task || !active(task.state) || !binding ||
          binding.instructionRevision !== this.workspaceInstructionRevision(task) ||
          !this.assignmentIsCurrent(owner,binding,true)) return false;
      if (predecessor ? binding.supersedesRequestId !== predecessor :
          binding.workspaceActionId !== id || (actionAssignmentType !== null &&
            (actionAssignmentType !== "object" || binding.role !== actionRole || binding.instructionRevision !== actionRevision))) return false;
      this.requireHumanSource(owner,task.communicationEventId);
      if (binding.role === "builder") return this.latestBuilder(task)?.requestId === id;
      if (binding.role === "support") return !predecessor;
      return binding.role === "reviewer" && (predecessor && correction
        ? correction.reviewRequestId === id
        : !task.assignments?.some(item=>item.supersedesRequestId === id));
    });
  }

  private latestBuilder(task: AssistantTask): AssistantTaskAssignment | undefined {
    return task.assignments?.filter(item => item.role === "builder").at(-1);
  }

  private workspaceInstructionRevision(task: AssistantTask): number {
    // A correction can precede a primary binding, even on records with an older stored revision.
    return task.corrections?.at(-1)?.revision ?? task.instructionRevision ?? 1;
  }

  private workspaceInstructionIdentity(task: AssistantTask): string {
    return createHash("sha256").update(stableJson([
      task.communicationEventId,task.outcome,task.acceptanceCriteria,task.constraints,
      this.workspaceInstructionRevision(task),task.corrections?.at(-1)?.sourceId ?? null,
    ])).digest("hex");
  }

  hasPendingWorkspaceBuilder(owner: AssistantTaskOwner, taskId: string, exceptActionId?: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM workspace_agent_actions
      WHERE source_agent_id=? AND operation='start_work' AND id IS NOT ?
        AND json_extract(result_json,'$.pending')=1 AND json_extract(result_json,'$.taskAssignment.taskId')=?
        AND json_extract(result_json,'$.taskAssignment.role')='builder' LIMIT 1`).get(owner.agentId,exceptActionId ?? null,taskId));
  }

  private requireWorkspaceAssignmentSlot(task: AssistantTask, role: AssistantTaskAssignment["role"], workerAgentId?: string): void {
    const builder = this.latestBuilder(task);
    if ((role === "builder" && (builder || this.coordination.getRequest("assistant-assignment:"+task.id))) ||
        (workerAgentId && role === "reviewer" && builder?.workerAgentId === workerAgentId) ||
        (workerAgentId && role === "builder" && task.assignments?.some(item=>item.role === "reviewer" && item.workerAgentId === workerAgentId))) {
      throw Error("Choose one exact primary builder and an independent reviewer. Load the Task to reuse its existing assignment.");
    }
  }

  prepareWorkspaceAssignment(owner: AssistantTaskOwner, taskId: string, revision: number, role: AssistantTaskAssignment["role"],
    target?: AssistantTaskOwner, reservedInstruction?: string) {
    const task = this.get(owner,taskId);
    if (!task || !active(task.state) || this.access.canFollowTask?.(owner) === false) throw Error("Assistant task unavailable");
    const instructionRevision = this.workspaceInstructionRevision(task);
    const instructionIdentity = this.workspaceInstructionIdentity(task);
    if (reservedInstruction !== undefined) {
      if (reservedInstruction !== instructionIdentity) throw Error("The reserved Task instructions changed. Inspect the original workspace receipt.");
    } else if (task.revision !== revision) throw Error("The task changed. Load the current revision.");
    this.requireHumanSource(owner,task.communicationEventId);
    if (target && (target.agentId === owner.agentId || !this.access.canReadDelegation?.(owner,target) ||
        !this.access.canManageDelegation?.(owner,target))) throw Error("Destination assignment is unavailable or restricted");
    this.requireWorkspaceAssignmentSlot(task,role,target?.agentId);
    if (role === "builder" && task.corrections?.length && !task.corrections.at(-1)?.requestId)
      throw Error("The Task has an unapplied correction. Reconcile its exact assignment before starting new work.");
    return {revision:task.revision,instructionRevision,instructionIdentity};
  }

  requireWorkspaceAssignmentReplay(owner: AssistantTaskOwner, taskId: string, actionId: string,
    role: AssistantTaskAssignment["role"], instructionRevision: number|undefined): void {
    const task = this.get(owner,taskId);
    const assignment = task?.assignments?.find(item=>item.requestId === actionId && item.workspaceActionId === actionId);
    if (!assignment || assignment.role !== role || assignment.instructionRevision !== instructionRevision ||
        !this.assignmentIsCurrent(owner,assignment,true)) {
      throw Error("The exact Task assignment receipt is unavailable or restricted");
    }
  }

  bindAssignment(owner: AssistantTaskOwner, taskId: string, revision: number, workspaceActionId: string,
    role: AssistantTaskAssignment["role"], temporary = false, now = new Date().toISOString()): AssistantTask {
    return this.db.transaction(() => {
      const task = this.get(owner,taskId);
      const request = this.coordination.getRequest(workspaceActionId);
      if (!task || !active(task.state) || !request?.conversationId || request.recipientAgentId === owner.agentId ||
          !["builder","reviewer","support"].includes(role)) throw Error("An exact workspace work receipt is required");
      const current = task.assignments?.find(item=>item.requestId === request.id);
      const binding: AssistantTaskAssignment = {requestId:request.id,workspaceActionId,role,
        destinationProjectId:request.projectId,destinationChatId:request.conversationId,workerAgentId:request.recipientAgentId,
        instructionRevision:this.workspaceInstructionRevision(task),
        ...(temporary ? {temporary:true} : {})};
      if (!this.assignmentIsCurrent(owner,binding,true) || (temporary && !this.createdForWorkspaceAction(owner,binding))) {
        throw Error("An authorized exact workspace work receipt is required");
      }
      if (current) {
        if (current.role !== role || Boolean(current.temporary) !== temporary) throw Error("Assignment binding conflicts");
        return task;
      }
      if (task.revision !== revision) throw Error("The task changed. Load the current revision.");
      this.requireWorkspaceAssignmentSlot(task,role,binding.workerAgentId);
      if (this.db.prepare(`SELECT 1 FROM assistant_tasks t,json_each(t.details_json,'$.assignments') a
        WHERE t.id<>? AND json_extract(a.value,'$.workspaceActionId')=? LIMIT 1`).get(taskId,workspaceActionId)) {
        throw Error("Workspace work receipt already belongs to another task");
      }
      const details: Details = JSON.parse(this.row(owner,taskId)!.details);
      details.assignments = [...(details.assignments ?? []),binding];
      if (role === "builder" || details.instructionRevision !== undefined) details.instructionRevision = binding.instructionRevision;
      if (role !== "support") delete details.resultVerification;
      this.db.prepare("UPDATE assistant_tasks SET details_json=?,revision=revision+1,updated_at=? WHERE id=?")
        .run(stableJson(details),now,taskId);
      this.watch(owner,taskId,{target:{kind:"request",id:request.id},event:"terminal",commitment:"follow_through"},now);
      const unapplied = details.corrections?.at(-1);
      if (role === "builder" && unapplied && !unapplied.requestId) {
        const source = this.correctionSource(owner,unapplied.sourceId);
        if (!source || source.sender.kind !== "user" || !source.text) throw Error("The saved operator correction is unavailable");
        this.bindWorkspaceCorrection(this.row(owner,taskId)!,details,binding,unapplied,source,now);
      }
      return this.get(owner,taskId)!;
    }).immediate();
  }

  private createdForWorkspaceAction(owner: AssistantTaskOwner, binding: AssistantTaskAssignment): boolean {
    const agent = this.store.getAgent(binding.workerAgentId);
    return Boolean(agent?.spawnedByAgentId === owner.agentId && this.db.prepare(`SELECT 1 FROM workspace_agent_actions a
      JOIN agent_creation_operations c ON c.idempotency_key=a.id AND c.actor_scope='agent:' || a.source_agent_id || ':workspace'
        AND c.kind='managed' AND c.status='completed' AND c.project_id=? AND c.payload_hash=a.payload_hash
      JOIN agent_creation_operation_members member ON member.operation_id=c.id AND member.agent_id=?
      WHERE a.id=? AND a.source_agent_id=? AND a.source_run_id=?`)
      .get(binding.destinationProjectId,binding.workerAgentId,binding.workspaceActionId,owner.agentId,agent.spawnedByExecutionId));
  }

  private workspaceReviewRequired(task: AssistantTask): boolean {
    return (task.reviewConfirmation !== undefined &&
      task.reviewConfirmation.instructionRevision === task.instructionRevision) ||
      task.corrections?.at(-1)?.reviewRequired === true ||
      task.assignments?.some(item=>item.role === "reviewer") === true;
  }

  private completedResultSources(task: AssistantTask): string[] {
    const correction = task.corrections?.at(-1);
    const builder = this.latestBuilder(task);
    if (builder && (!this.assignmentIsCurrent(task,builder) ||
        (correction && correction.requestId !== builder.requestId))) return [];
    const keys = task.watches.flatMap(watch => {
      if (watch.event !== "terminal") return [];
      const {target} = watch;
      if (target.kind !== "request" && target.kind !== "execution") return [];
      if (builder && (target.kind !== "request" || target.id !== builder.requestId)) return [];
      if (target.kind === "request" && ((correction && correction.requestId !== target.id) ||
          this.coordination.getRequest(target.id)?.recoverySuccessorRequestId)) return [];
      const result = this.observe(task, watch)?.find(item => item.state === "completed");
      if (!result) return [];
      return [target.kind === "request" ? result.key : `execution:${target.id}:${target.versionId}:completed`];
    });
    if (builder && this.workspaceReviewRequired(task)) {
      const review = task.assignments?.filter(item=>item.role === "reviewer" &&
        (correction ? item.requestId === correction.reviewRequestId :
          item.supersedesRequestId && item.instructionRevision === builder.instructionRevision)).at(-1);
      const version = review && this.exactWorkspaceReview(task,builder,review);
      if (!review || version === undefined) return [];
      keys.push(`request:${review.requestId}:${version}`);
    }
    return [...new Set(keys)].sort();
  }

  private exactWorkspaceReview(task: AssistantTask, builder: AssistantTaskAssignment, review: AssistantTaskAssignment): number | undefined {
    const request = this.coordination.getRequest(review.requestId);
    const worker = this.coordination.getRequest(builder.requestId);
    const evidence = request?.payload as {assistantTaskId?:string; reviewedRequestId?:string; reviewedRequestVersion?:number} | undefined;
    if (request?.state === "completed" && worker?.state === "completed" && this.assignmentIsCurrent(task,review) &&
        review.role === "reviewer" && review.workerAgentId !== builder.workerAgentId &&
        review.instructionRevision === builder.instructionRevision && evidence?.assistantTaskId === task.id &&
        evidence.reviewedRequestId === worker.id && evidence.reviewedRequestVersion === worker.version &&
        this.reviewState(review.requestId) === "accepted") return request.version;
  }

  private resultLineage(details: Details, sources: string[]): string {
    return createHash("sha256").update(stableJson([details.corrections?.at(-1)?.sourceId ?? null,sources])).digest("hex");
  }

  private rememberLegacyResultReceipt(details: Details): void {
    const saved = details.resultVerification;
    if (saved && !saved.receiptId && !details.legacyResultReceipt) {
      details.legacyResultReceipt = {revision:saved.revision,lineage:this.resultLineage(details,saved.sources)};
    }
  }

  verifiedResultKey(task: AssistantTask, source?: string): string | undefined {
    const saved = task.resultVerification;
    const correction = task.corrections?.at(-1);
    const builder = this.latestBuilder(task);
    if ((builder && (!task.resultEvidence || task.resultEvidence.requestId !== builder.requestId ||
          !saved?.sources.includes(`request:${builder.requestId}:${task.resultEvidence.version}`))) ||
        task.instructionRevision !== saved?.instructionRevision ||
        !task.result || !saved?.sources.length || task.state === "paused" || task.state === "cancelled" ||
        (correction && (task.resultRevision !== correction.revision || task.resultEvidence?.requestId !== correction.requestId ||
          task.resultEvidence?.version !== correction.resultVersion ||
          (correction.reviewRequired && correction.reviewState !== "accepted"))) ||
        (source && !saved.sources.includes(source))) return;
    if (stableJson(this.completedResultSources(task)) === stableJson(saved.sources)) {
      return `task-result:${task.id}:${saved.receiptId ?? saved.revision}`;
    }
  }

  private projectWatch(row: WatchRow): AssistantTaskWatch {
    const input: AssistantTaskWatchInput = JSON.parse(row.input);
    if (input.target.kind === "external" && row.nextCheckAt) input.target.nextCheckAt = row.nextCheckAt;
    return { ...input, id:row.id, createdAt:row.createdAt,
      ...(input.target.kind === "request" && row.nextCheckAt ? {nextCheckAt:row.nextCheckAt} : {}),
      ...(row.lastCheckedAt ? {lastCheckedAt:row.lastCheckedAt} : {}) };
  }
  get(owner: AssistantTaskOwner, taskId: string): AssistantTask | undefined {
    this.requireOwner(owner);
    const row=this.row(owner, taskId);
    return row ? this.project(row) : undefined;
  }
  list(owner: AssistantTaskOwner): AssistantTask[] {
    this.requireOwner(owner);
    return (this.db.prepare(`SELECT ${taskColumns} FROM assistant_tasks WHERE agent_id=? AND conversation_id=? AND project_id=?
      ORDER BY updated_at DESC,id LIMIT 100`).all(owner.agentId, owner.conversationId, owner.projectId) as TaskRow[]).map(row=>this.project(row));
  }
  taskForSource(owner: AssistantTaskOwner, eventId: string): string | undefined {
    return (this.db.prepare('SELECT id FROM assistant_tasks WHERE project_id=? AND conversation_id=? AND agent_id=? AND communication_id=?')
      .get(owner.projectId, owner.conversationId, owner.agentId, eventId) as {id:string} | undefined)?.id;
  }

  intakeCandidates(owner: AssistantTaskOwner): Array<Pick<AssistantTask, "id" | "revision" | "communicationEventId" | "outcome">> {
    this.requireOwner(owner);
    return this.db.prepare(`SELECT id,revision,communication_id communicationEventId,
      substr(json_extract(details_json,'$.outcome'),1,513) outcome
      FROM assistant_tasks WHERE agent_id=? AND conversation_id=? AND project_id=? AND state IN ('open','waiting')
      ORDER BY id LIMIT 13`).all(owner.agentId,owner.conversationId,owner.projectId) as
      Array<Pick<AssistantTask, "id" | "revision" | "communicationEventId" | "outcome">>;
  }

  composerAssignment(task: Pick<AssistantTask, "communicationEventId" | "agentId" | "projectId">):
    {engine: string; model?: string; effort?: string; speed?: string} | undefined {
    const row = this.db.prepare(`SELECT COALESCE(json_extract(c.payload_json,'$.assistantIdleSelection'),
        json_extract(c.payload_json,'$.assistantForegroundSelection'),json_extract(c.payload_json,'$.dispatch')) dispatch
      FROM runtime_communications c WHERE c.id=? AND c.project_id=?
      AND json_extract(c.payload_json,'$.assistantAssignment')=? AND ${committedComposerAssignment("c")}`)
      .get(`dispatch:${task.communicationEventId}:${task.agentId}`,task.projectId,task.agentId) as
      {dispatch: string | null} | undefined;
    return row?.dispatch ? JSON.parse(row.dispatch) : undefined;
  }

  nativeAssignmentInstructionIdentity(task: AssistantTask): string {
    return createHash("sha256").update(stableJson([this.workspaceInstructionIdentity(task),task.feedbackEventIds])).digest("hex");
  }

  nativeAssignmentHandoff(owner: AssistantTaskOwner, task: AssistantTask) {
    const requestId = "assistant-assignment:" + task.id;
    if (task.agentId !== owner.agentId || task.projectId !== owner.projectId ||
        task.conversationId !== owner.conversationId || !this.ownerIsCurrent(owner) ||
        this.access.canFollowTask?.(owner) === false || !task.watches.some(watch =>
          watch.target.kind === "request" && watch.target.id === requestId &&
          watch.event === "terminal" && watch.commitment === "follow_through")) return;
    const request = this.coordination.getRequest(requestId);
    const payload = request?.payload as {assistantTaskId?: string; assistantTaskSource?: string; assistantTaskInstruction?: string} | undefined;
    if (!request || request.requesterAgentId !== owner.agentId || request.projectId !== owner.projectId ||
        request.conversationId !== owner.conversationId || payload?.assistantTaskId !== task.id ||
        payload.assistantTaskSource !== task.communicationEventId || !this.db.prepare(`
          SELECT 1 FROM coordination_requests request JOIN coordination_idempotency receipt ON receipt.project_id=request.project_id
            AND receipt.actor_scope='user:local-operator' AND receipt.operation='coordinate'
            AND receipt.idempotency_key=request.id AND json_extract(receipt.result_json,'$.requestIds[0]')=request.id
          WHERE request.id=? AND request.communication_event_id=?`).get(request.id,task.communicationEventId)) return;
    const worker = this.store.getAgent(request.recipientAgentId);
    const destination = {...owner,agentId:request.recipientAgentId};
    if (worker?.managerAgentId !== owner.agentId || !this.access.canReadDelegation?.(owner,destination) ||
        !this.access.canManageDelegation?.(owner,destination) || !this.composerAssignment(task)) return;
    const delivery = this.coordination.requestDelivery(request.id);
    if (!delivery) return;
    const start = this.db.prepare(`
      SELECT min(injection.acknowledged_at) startedAt,
        max(run.status IN ('leased','running')) activeWorkerStarted FROM activation_sources source
      JOIN agent_activations activation ON activation.id=source.activation_id
      JOIN scheduler_run_activations attached ON attached.activation_id=activation.id
      JOIN scheduler_runs run ON run.id=attached.run_id AND run.agent_id=activation.agent_id
        AND run.project_id=activation.project_id AND run.scope_key=activation.scope_key
      JOIN scheduler_prompt_injections injection ON injection.run_id=run.id AND injection.state='acknowledged'
      JOIN json_each(injection.activation_ids_json) member ON member.value=activation.id
      WHERE source.source_kind='request' AND source.source_id=? AND activation.kind='coordination_request'
        AND activation.agent_id=? AND activation.project_id=? AND activation.scope_key=?
    `).get(request.id,worker.id,owner.projectId,"conversation:"+owner.conversationId) as {startedAt:string|null;activeWorkerStarted:number|null};
    return {requestId,workerAgentId:worker.id,deliveryState:delivery.deliveryState,requestState:request.state,
      activeWorkerStarted:start.activeWorkerStarted === 1,
      currentInstruction:payload.assistantTaskInstruction === this.nativeAssignmentInstructionIdentity(task) &&
        !this.store.getLatestCommunicationRevision(owner.projectId,task.communicationEventId),
      recoveryRequired:Boolean(request.recoverySuccessorRequestId),
      ...(start.startedAt ? {workerStartedAt:start.startedAt} : {})};
  }

  /** Exact ordinary-Send handoffs share the workspace admission and submission fences. */
  nativeAssignmentRunCurrent(agentId: string, runId: string): boolean {
    const sources = this.db.prepare(`
      SELECT request.id, request.requester_agent_id agentId, request.project_id projectId,
        request.conversation_id conversationId, json_extract(request.payload_json,'$.assistantTaskId') taskId
      FROM scheduler_run_activations attached
      JOIN activation_sources source ON source.activation_id=attached.activation_id AND source.source_kind='request'
      JOIN coordination_requests request ON request.id=source.source_id AND request.recipient_agent_id=?
      WHERE attached.run_id=? AND request.id='assistant-assignment:'||json_extract(request.payload_json,'$.assistantTaskId')
        AND json_type(request.payload_json,'$.assistantTaskInstruction')='text'`)
      .all(agentId,runId) as Array<AssistantTaskOwner & {id:string;taskId:string}>;
    return sources.every(({id,taskId,...owner})=>{
      const task = this.get(owner,taskId);
      const handoff = task && active(task.state) && this.nativeAssignmentHandoff(owner,task);
      return Boolean(handoff && handoff.requestId === id && handoff.workerAgentId === agentId &&
        handoff.currentInstruction && !handoff.recoveryRequired && ['open','in_progress'].includes(handoff.requestState) &&
        !['delivery_uncertain','delivery_failed','delivery_cancelled'].includes(handoff.deliveryState));
    });
  }

  *parallelAssignments(owner: AssistantTaskOwner, defaultEngine: string, readyEngines: readonly string[]): Iterable<AssistantTask> {
    this.requireOwner(owner);
    const rows = this.db.prepare(`SELECT ${taskColumns} FROM assistant_tasks
      WHERE agent_id=? AND conversation_id=? AND project_id=? AND state IN ('open','waiting')
      AND (CASE WHEN communication_id LIKE 'assistant-assignment:%' THEN ? ELSE (
        SELECT COALESCE(json_extract(c.payload_json,'$.assistantIdleSelection.engine'),
          json_extract(c.payload_json,'$.assistantForegroundSelection.engine'),json_extract(c.payload_json,'$.dispatch.engine')) FROM runtime_communications c
        WHERE c.id='dispatch:'||assistant_tasks.communication_id||':'||assistant_tasks.agent_id
        AND c.project_id=assistant_tasks.project_id AND json_extract(c.payload_json,'$.assistantAssignment')=assistant_tasks.agent_id
        AND ${committedComposerAssignment("c")}
      ) END) IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM coordination_requests WHERE id='assistant-assignment:' || assistant_tasks.id)
      ORDER BY created_at,id`).iterate(owner.agentId, owner.conversationId, owner.projectId, defaultEngine,
        JSON.stringify(readyEngines)) as Iterable<TaskRow>;
    for (const row of rows) yield this.project(row);
  }

  create(owner: AssistantTaskOwner, input: AssistantTaskCreate, now = new Date().toISOString()): AssistantTask {
    return this.db.transaction(() => {
      this.requireOwner(owner);
      this.requireHumanSource(owner, input.communicationEventId);
      const details: Details = { outcome:note(input.outcome,"outcome"), acceptanceCriteria:notes(input.acceptanceCriteria,"criteria",true),
        constraints:notes(input.constraints ?? [],"constraints"), feedbackEventIds:[], links:[],
        ...(input.nextAction !== undefined ? {nextAction:note(input.nextAction,"next action")} : {}) };
      const authored = stableJson(details);
      const old = this.db.prepare(`SELECT ${taskColumns} FROM assistant_tasks WHERE agent_id=? AND conversation_id=? AND communication_id=?`)
        .get(owner.agentId, owner.conversationId, input.communicationEventId) as TaskRow | undefined;
      if (old) {
        if (old.projectId !== owner.projectId || old.authored !== authored) throw Error("Assistant task source already has a different assignment");
        return this.project(old);
      }
      const taskId = randomUUID();
      this.db.prepare(`INSERT INTO assistant_tasks (id,project_id,conversation_id,agent_id,communication_id,authored_json,details_json,state,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'open',?,?)`).run(taskId,owner.projectId,owner.conversationId,owner.agentId,input.communicationEventId,authored,authored,now,now);
      return this.project(this.row(owner,taskId)!);
    }).immediate();
  }

  private linkReadable(owner: AssistantTaskOwner, link: AssistantTaskLink): boolean {
    if (link.kind === "branch_version") {
      return Boolean(this.access.canReadBranch?.(owner,link.branchId) && this.db.prepare(`SELECT 1 FROM branch_versions v
        JOIN branches b ON b.id=v.branch_id AND b.deleting=0 WHERE v.id=? AND v.branch_id=?`).get(link.versionId,link.branchId));
    }
    return link.kind === "artifact" && link.projectId === owner.projectId &&
      this.store.agentCanReadProjectArtifact(link.projectId,link.id,owner.agentId);
  }

  update(owner: AssistantTaskOwner, taskId: string, expectedRevision: number, patch: AssistantTaskPatch, now = new Date().toISOString()): AssistantTask {
    return this.db.transaction(() => {
      this.requireOwner(owner);
      const row = this.row(owner, taskId);
      if (!row || row.revision !== expectedRevision || ["cancelled", "completed"].includes(row.state)) throw Error("Assistant task changed or unavailable");
      const state = patch.state ?? row.state;
      if (!allowedStates.has(state)) throw Error("Invalid Assistant task state");
      const details: Details = JSON.parse(row.details);
      if (details.corrections?.length && (patch.outcome !== undefined || patch.constraints !== undefined ||
          patch.acceptanceCriteria !== undefined)) {
        throw Error("Changes to corrected acceptance require a new exact operator correction");
      }
      const latestCorrection = details.corrections?.at(-1);
      const previousResult = details.result;
      const previousEvidence = details.resultEvidence;
      const suppliedEvidence = patch.resultEvidence;
      if (suppliedEvidence !== undefined && (!suppliedEvidence || !id(suppliedEvidence.requestId) ||
          !Number.isSafeInteger(suppliedEvidence.version) || suppliedEvidence.version < 1 ||
          Object.keys(suppliedEvidence).length !== 2)) throw Error("Exact task result evidence is required");
      for (const key of ["outcome", "nextAction", "progress", "waitingOn", "result"] as const) {
        if (key === "result" && latestCorrection) continue;
        if ((key === "waitingOn" || key === "nextAction") && patch[key] === null) delete details[key];
        else if (patch[key] !== undefined) details[key] = note(patch[key], key);
      }
      if (patch.constraints !== undefined) details.constraints = notes(patch.constraints,"constraints");
      if (patch.acceptanceCriteria !== undefined) details.acceptanceCriteria = notes(patch.acceptanceCriteria,"criteria",true);
      if (patch.feedbackEventId !== undefined && !details.feedbackEventIds.includes(patch.feedbackEventId)) {
        this.requireHumanSource(owner, patch.feedbackEventId);
        if (details.feedbackEventIds.length >= 100) throw Error("Assistant task feedback limit reached");
        details.feedbackEventIds.push(patch.feedbackEventId);
      }
      if (patch.links !== undefined) {
        if (!Array.isArray(patch.links) || patch.links.length > 30) throw Error("Invalid Assistant task links");
        const links = new Map(details.links.map(link=>[stableJson(link),link]));
        for (const input of patch.links) {
          const link: AssistantTaskLink | undefined = input?.kind === "branch_version" && id(input.branchId) && id(input.versionId)
            ? {kind:"branch_version",branchId:input.branchId,versionId:input.versionId}
            : input?.kind === "artifact" && id(input.id) && id(input.projectId)
              ? {kind:"artifact",id:input.id,projectId:input.projectId} : undefined;
          if (!link || !this.linkReadable(owner,link)) throw Error("Exact Assistant task link unavailable");
          links.set(stableJson(link),link);
        }
        if (links.size > 100) throw Error("Assistant task link limit reached");
        details.links = [...links.values()];
      }
      if (latestCorrection && (state === "completed" || patch.result !== undefined || suppliedEvidence !== undefined)) {
        const receipt = this.correctionReceipt(row.id, latestCorrection);
        const version = receipt.resultVersion;
        const workerResult = version && receipt.requestId && this.workerResult(receipt.requestId,version);
        const reviewedText = workerResult && workerResult.text.trim();
        const suppliedText = typeof patch.result === "string" ? patch.result.trim() : undefined;
        if (!reviewedText || !receipt.requestId || !version ||
            (patch.resultEvidence
              ? patch.resultEvidence.requestId !== receipt.requestId || patch.resultEvidence.version !== version
              : (patch.result === undefined ? details.result : suppliedText) !== reviewedText) ||
            (receipt.reviewRequired && receipt.reviewState !== "accepted")) {
          throw Error("Completion needs worker and outstanding review evidence for the exact correction revision");
        }
        if (patch.result !== undefined && suppliedText !== reviewedText) {
          throw Error("Assistant task result must match the exact worker evidence");
        }
        const task = this.project(row);
        if (this.latestBuilder(task) && !this.completedResultSources(task).includes(`request:${receipt.requestId}:${version}`)) {
          throw Error("Completion needs worker and outstanding review evidence for the exact correction revision");
        }
        details.result = reviewedText;
        details.resultRevision = latestCorrection.revision;
        details.resultEvidence = {requestId:receipt.requestId,version};
      } else if (suppliedEvidence) {
        const task = this.project(row);
        const key = `request:${suppliedEvidence.requestId}:${suppliedEvidence.version}`;
        const worker = (!this.latestBuilder(task) || this.latestBuilder(task)?.requestId === suppliedEvidence.requestId) &&
          this.completedResultSources(task).includes(key) &&
          this.workerResult(suppliedEvidence.requestId, suppliedEvidence.version);
        if (!worker || (patch.result !== undefined && details.result !== worker.text.trim())) {
          throw Error("Assistant task result must match the exact current watched worker evidence");
        }
        details.result = note(worker.text, "result");
        details.resultEvidence = {requestId:suppliedEvidence.requestId,version:suppliedEvidence.version};
        if (details.result !== previousResult || stableJson(details.resultEvidence) !== stableJson(previousEvidence ?? null)) {
          details.resultRevision = row.revision;
        }
      } else if (patch.result !== undefined && details.result !== previousResult) {
        details.resultRevision = row.revision;
        delete details.resultEvidence;
      }
      this.rememberLegacyResultReceipt(details);
      const criteriaChanged = patch.outcome !== undefined || patch.acceptanceCriteria !== undefined || patch.constraints !== undefined;
      if (criteriaChanged) {
        if (details.assignments?.some(item=>item.role === "builder")) {
          throw Error("Use the exact operator correction to change workspace task instructions");
        }
        const previous = JSON.parse(row.details) as Details;
        if (details.assignments?.length && stableJson([details.outcome,details.acceptanceCriteria,details.constraints]) !==
            stableJson([previous.outcome,previous.acceptanceCriteria,previous.constraints])) {
          details.instructionRevision = row.revision + 1;
        }
        delete details.resultVerification;
      }
      if (state === "completed" && details.assignments?.some(item=>item.role === "builder") && !this.verifiedResultKey(this.project(row))) {
        throw Error("Completion requires the current verified workspace assignment");
      }
      if (patch.result !== undefined || suppliedEvidence !== undefined) {
        const sources = this.completedResultSources(this.project(row));
        if (!sources.length) delete details.resultVerification;
        else if (!details.resultVerification || details.result !== previousResult ||
            stableJson(details.resultEvidence ?? null) !== stableJson(previousEvidence ?? null) ||
            stableJson(sources) !== stableJson(details.resultVerification.sources)) {
          // Delivery identity follows native evidence and the operator correction across wording edits.
          const lineage = this.resultLineage(details,sources);
          const receiptId = details.legacyResultReceipt?.lineage === lineage
            ? String(details.legacyResultReceipt.revision) : lineage;
          details.resultVerification = {revision:row.revision,sources,receiptId,
            ...(details.instructionRevision === undefined ? {} : {instructionRevision:details.instructionRevision})};
        }
      }
      if (state === "completed" && !details.result) throw Error("Assistant task completion requires a result");
      if (state === "completed" && details.assignments?.some(item=>item.role === "builder")) {
        delete details.nextAction;
        delete details.waitingOn;
      }
      this.db.prepare("UPDATE assistant_tasks SET state=?,details_json=?,revision=revision+1,updated_at=? WHERE id=?")
        .run(state,stableJson(details),now,row.id);
      if (!active(state) && row.activationId) {
        const pending = this.db.prepare("SELECT state FROM agent_activations WHERE id=?").get(row.activationId) as {state:string}|undefined;
        if (pending && ["pending","retry_pending"].includes(pending.state)) {
          const cancelled = this.coordination.cancelPendingActivation({activationId:row.activationId,projectId:row.projectId,idempotencyKey:`assistant-task-pause:${row.id}:${row.sequence}`,now});
          if (cancelled.cancelled) {
            this.db.prepare("UPDATE assistant_task_watch_evidence SET activation_id=NULL WHERE activation_id=?").run(row.activationId);
            this.db.prepare("UPDATE assistant_tasks SET wake_activation_id=NULL WHERE id=?").run(row.id);
          }
        }
      }
      if (!active(row.state) && active(state)) this.reconcileTask(this.row(owner,taskId)!, now, true);
      return this.project(this.row(owner,taskId)!);
    }).immediate();
  }


  private queueWorkspaceFollowup(owner: AssistantTaskOwner, taskId: string, original: AssistantTaskAssignment,
    requestId: string, instructionRevision: number, payload: Record<string, unknown>, now: string): AssistantTaskAssignment {
    if (!this.assignmentIsCurrent(owner,original,true)) {
      throw Object.assign(Error("The exact workspace assignment is unavailable or restricted"),{statusCode:403});
    }
    this.coordination.coordinate({projectId:original.destinationProjectId,conversationId:original.destinationChatId,
      actorScope:`assistant-workspace-task:${owner.agentId}`,idempotencyKey:requestId,
      requests:[{requestId,recipientAgentId:original.workerAgentId,lifetime:{kind:"indefinite"},assistantTaskQueue:true,
        payload:{...payload,assistantTaskId:taskId,assistantTaskRevision:instructionRevision,
          assistantWorkspacePredecessor:original.requestId}}],
    },now);
    return {...original,requestId,instructionRevision,supersedesRequestId:original.requestId};
  }

  private workerResult(requestId: string, version: number): {text:string} | undefined {
    return this.db.prepare(`SELECT json_extract(u.payload_json,'$.text') text FROM coordination_request_updates u
      JOIN coordination_requests r ON r.id=u.request_id AND r.version = u.resulting_version AND r.state='completed'
      WHERE u.request_id=? AND u.resulting_version=? AND u.actor_kind='agent' AND u.actor_id=r.recipient_agent_id
        AND u.kind='completed' AND json_type(u.payload_json,'$.text')='text'`).get(requestId,version) as {text:string} | undefined;
  }

  private reviewState(requestId: string): AssistantCorrectionReceipt["reviewState"] {
    const review = this.coordination.getRequest(requestId);
    if (!review || !TERMINAL_REQUEST_STATES.has(review.state)) return "pending";
    const result = this.workerResult(requestId,review.version);
    try {
      if (result && JSON.parse(result.text)?.accepted === true) return "accepted";
    } catch { /* An unstructured review cannot approve the artifact. */ }
    return "changes_required";
  }

  reviewCorrection(owner: AssistantTaskOwner, taskId: string, expectedRevision: number, reviewerAgentId: string,
    authorization: RunAuthorizationV3, now = new Date().toISOString(), injectionId: string | null = null): AssistantCorrectionReceipt {
    return this.db.transaction(() => {
      const task = this.get(owner,taskId);
      const correction = task?.corrections?.at(-1);
      if (!task || !active(task.state) || task.revision !== expectedRevision || !correction?.requestId || !correction.resultVersion) {
        throw Error("An exact completed worker result and current task revision are required");
      }
      const result = this.workerResult(correction.requestId,correction.resultVersion);
      const worker = this.coordination.getRequest(correction.requestId);
      const reviewer = this.store.getAgent(reviewerAgentId);
      const taskReviewer = task.assignments?.filter(binding=>binding.role === "reviewer" && binding.workerAgentId === reviewerAgentId).at(-1);
      if (!result || !worker || !reviewer || reviewer.id === worker.recipientAgentId ||
          (this.latestBuilder(task) ? !taskReviewer || !this.assignmentIsCurrent(owner,taskReviewer,true)
            : reviewer.projectId !== owner.projectId || reviewer.conversationId !== owner.conversationId ||
              reviewer.managerAgentId !== owner.agentId)) throw Error("An exact independent reviewer is required");
      if (correction.reviewRequestId) {
        if (this.coordination.getRequest(correction.reviewRequestId)?.recipientAgentId !== reviewerAgentId) {
          throw Error("This revision already has an exact reviewer");
        }
        return correction;
      }
      if (!assistantWorkerAvailable(this.db,reviewer) ||
          this.workspace.listDecisions?.({agentId:reviewer.id,status:"pending"}).length) {
        throw Error("The independent reviewer has outstanding work");
      }
      const requestId = "assistant-correction-review:" + createHash("sha256").update(worker.id).digest("hex");
      const source = this.correctionSource(owner,correction.sourceId);
      if (!source) throw Error("Exact operator correction is unavailable");
      const payload = {
          assistantTaskId:taskId,assistantTaskRevision:correction.revision,
          reviewedRequestId:worker.id,reviewedRequestVersion:worker.version,
          text:`Review the exact result for task ${taskId}, revision ${correction.revision}. Verify the operator correction, applicable original criteria and evidence independently. Return JSON with accepted true only for a verified result. Otherwise return accepted false and the correction needed.\n\nCriteria: ${JSON.stringify(task.acceptanceCriteria)}\nExact operator correction: ${source.text}\nWorker result: ${result.text}`,
      };
      let reviewBinding: AssistantTaskAssignment | undefined;
      if (taskReviewer) {
        this.coordination.requireCurrentPromptInjection(authorization,injectionId);
        reviewBinding = this.queueWorkspaceFollowup(owner,taskId,taskReviewer,requestId,correction.revision,payload,now);
      } else {
        this.coordination.coordinate({projectId:owner.projectId,conversationId:owner.conversationId,
          requesterAgentId:owner.agentId,actorScope:"agent:" + owner.agentId,runAuthorization:authorization,idempotencyKey:requestId,
          requests:[{requestId,recipientAgentId:reviewerAgentId,assistantTaskQueue:true,lifetime:{kind:"indefinite"},payload}],
        },now);
      }
      const row = this.row(owner,taskId)!;
      const details: Details = JSON.parse(row.details);
      this.rememberLegacyResultReceipt(details);
      if (reviewBinding) details.assignments!.push(reviewBinding);
      details.corrections!.at(-1)!.reviewRequestId = requestId;
      details.corrections!.at(-1)!.reviewRequired = true;
      delete details.resultEvidence;
      delete details.resultVerification;
      this.db.prepare("UPDATE assistant_tasks SET details_json=? WHERE id=?").run(stableJson(details),taskId);
      this.watch(owner,taskId,{target:{kind:"request",id:requestId},event:"terminal",commitment:"follow_through"},now);
      return this.get(owner,taskId)!.corrections!.at(-1)!;
    }).immediate();
  }

  private workspaceCorrection(task: AssistantTask, builder: AssistantTaskAssignment, correction: Correction,
    source: CommunicationEvent, now: string): AssistantTaskAssignment {
    const requestId = "assistant-correction:" + source.eventId;
    const binding = this.queueWorkspaceFollowup(task,task.id,builder,requestId,correction.revision,{
      assistantCorrectionSource:source.eventId,
      text:`Apply this exact operator correction to task ${task.id}, revision ${correction.revision}. Retain earlier work as evidence.

Objective: ${task.outcome}
Criteria: ${JSON.stringify(task.acceptanceCriteria)}
Correction: ${source.text}`,
    },now);
    correction.requestId = requestId;
    delete correction.reason;
    return binding;
  }

  private bindWorkspaceCorrection(row: TaskRow, details: Details, builder: AssistantTaskAssignment,
    correction: Correction, source: CommunicationEvent, now: string): void {
    const binding = this.workspaceCorrection(this.project(row),builder,correction,source,now);
    details.assignments!.push(binding);
    details.instructionRevision = correction.revision;
    if (details.assignments!.some(item=>item.role === "reviewer")) correction.reviewRequired = true;
    delete details.resultEvidence;
    this.db.prepare("UPDATE assistant_tasks SET details_json=? WHERE id=?").run(stableJson(details),row.id);
    this.watch(row,row.id,{target:{kind:"request",id:binding.requestId},event:"terminal",commitment:"follow_through"},now);
  }

  reviewAssignment(owner: AssistantTaskOwner, taskId: string, revision: number, reviewerAgentId: string,
    authorization: RunAuthorizationV3, injectionId: string | null, now = new Date().toISOString()): AssistantTask {
    return this.db.transaction(() => {
      this.coordination.requireCurrentPromptInjection(authorization,injectionId);
      const task = this.get(owner,taskId);
      const builder = task && this.latestBuilder(task);
      const review = task?.assignments?.filter(item=>item.role === "reviewer" && item.workerAgentId === reviewerAgentId).at(-1);
      const worker = builder && this.coordination.getRequest(builder.requestId);
      const reviewer = this.store.getAgent(reviewerAgentId);
      const result = worker && this.workerResult(worker.id,worker.version);
      if (!task || !active(task.state) || task.revision !== revision || task.corrections?.length ||
          !builder || !this.assignmentIsCurrent(owner,builder) || !review || !reviewer ||
          !worker || !result || reviewerAgentId === builder.workerAgentId) {
        throw Error("An exact uncorrected worker result and independent bound reviewer are required");
      }
      const requestId = "assistant-assignment-review:" + createHash("sha256").update(stableJson([worker.id,worker.version])).digest("hex");
      if (review.requestId === requestId && this.assignmentIsCurrent(owner,review,true)) return task;
      if (task.assignments!.some(item=>item.requestId === requestId) || !assistantWorkerAvailable(this.db,reviewer) ||
          this.workspace.listDecisions?.({agentId:reviewer.id,status:"pending"}).length) {
        throw Error("The exact independent reviewer is already assigned or has outstanding work");
      }
      const binding = this.queueWorkspaceFollowup(owner,taskId,review,requestId,builder.instructionRevision,{
        reviewedRequestId:worker.id,reviewedRequestVersion:worker.version,
        text:`Independently review task ${taskId}, instruction revision ${builder.instructionRevision}. Return JSON with accepted true only for a verified result. Otherwise return accepted false and the correction needed.

Criteria: ${JSON.stringify(task.acceptanceCriteria)}
Exact worker result: ${result.text}`,
      },now);
      const details: Details = JSON.parse(this.row(owner,taskId)!.details);
      details.assignments!.push(binding);
      delete details.resultVerification;
      this.db.prepare("UPDATE assistant_tasks SET details_json=?,revision=revision+1,updated_at=? WHERE id=?")
        .run(stableJson(details),now,taskId);
      this.watch(owner,taskId,{target:{kind:"request",id:requestId},event:"terminal",commitment:"follow_through"},now);
      return this.get(owner,taskId)!;
    }).immediate();
  }

  confirmReview(owner: AssistantTaskOwner, taskId: string, revision: number, sourceEventId: string,
    now = new Date().toISOString()): AssistantTask {
    return this.db.transaction(() => {
      this.requireHumanSource(owner,sourceEventId);
      const task = this.get(owner,taskId);
      const builder = task && this.latestBuilder(task);
      if (!task || !active(task.state) || !builder || !this.assignmentIsCurrent(owner,builder,true)) {
        throw Error("An active bound workspace task is required");
      }
      const instructionRevision = builder.instructionRevision;
      if (task.reviewConfirmation?.sourceEventId === sourceEventId && task.reviewConfirmation.instructionRevision === instructionRevision) return task;
      if (task.revision !== revision) throw Error("The task changed. Load the current revision.");
      const details: Details = JSON.parse(this.row(owner,taskId)!.details);
      details.reviewConfirmation = {sourceEventId,instructionRevision};
      const correction = details.corrections?.at(-1);
      if (correction?.revision === instructionRevision) correction.reviewRequired = true;
      if (details.resultVerification && !this.verifiedResultKey({...task,reviewConfirmation:details.reviewConfirmation})) {
        delete details.resultVerification;
      }
      this.db.prepare("UPDATE assistant_tasks SET details_json=?,revision=revision+1,updated_at=? WHERE id=?")
        .run(stableJson(details),now,taskId);
      return this.get(owner,taskId)!;
    }).immediate();
  }

  workspaceWorkerRetirement(owner: AssistantTaskOwner, taskId: string, workerAgentId: string): boolean {
    const task = this.get(owner,taskId);
    const bindings = task?.assignments?.filter(item=>item.workerAgentId === workerAgentId);
    if (!task || task.state !== "completed" || !this.verifiedResultKey(task) || !bindings?.length ||
        !bindings.every(item=>item.temporary && !this.store.getConversation(item.destinationChatId)?.branchId && this.assignmentIsCurrent(owner,item,true) && this.createdForWorkspaceAction(owner,item))) return false;
    const ids = JSON.stringify(bindings.map(item=>item.requestId));
    // A temporary Agent which later took any unrelated Request is shared.
    return !this.db.prepare(`SELECT 1 FROM coordination_requests
      WHERE (recipient_agent_id=? OR requester_agent_id=?) AND id NOT IN (SELECT value FROM json_each(?))
      UNION ALL SELECT 1 FROM assistant_tasks t,json_each(t.details_json,'$.assignments') a
      WHERE t.id<>? AND json_extract(a.value,'$.workerAgentId')=?
      UNION ALL SELECT 1 FROM agent_activations a
      WHERE a.agent_id=? AND NOT EXISTS (
        SELECT 1 FROM activation_sources s WHERE s.activation_id=a.id AND s.source_kind='request'
          AND s.source_id IN (SELECT value FROM json_each(?)))
      LIMIT 1`).get(workerAgentId,workerAgentId,ids,taskId,workerAgentId,workerAgentId,ids);
  }

  private hasOtherWorkerTask(agentId: string, taskId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM coordination_requests request
      WHERE request.recipient_agent_id=@agent
        AND json_extract(request.payload_json,'$.assistantTaskId') IS NOT @task
        AND (request.state IN ('open','in_progress','waiting_dependency','awaiting_answer') OR request.rowid=(
          SELECT MAX(recent.rowid) FROM coordination_requests recent WHERE recent.recipient_agent_id=@agent
        ))
      UNION ALL SELECT 1 FROM scheduler_runs run
      WHERE run.agent_id=@agent AND run.status IN ('leased','running') AND NOT EXISTS (
        SELECT 1 FROM scheduler_run_activations attached
        JOIN activation_sources source ON source.activation_id=attached.activation_id AND source.source_kind='request'
        JOIN coordination_requests request ON request.id=source.source_id AND request.recipient_agent_id=@agent
        WHERE attached.run_id=run.id AND json_extract(request.payload_json,'$.assistantTaskId')=@task
      )
      LIMIT 1`).get({agent:agentId,task:taskId}));
  }

  private correctionSource(owner: AssistantTaskOwner, sourceId: string): CommunicationEvent | undefined {
    return this.store.getCommunicationEvent(owner.projectId,sourceId) ??
      ((this.coordination.runtimeCommunicationForEvent(sourceId,owner.agentId) ??
        this.coordination.runtimeCommunication(sourceId))?.payload as {communication?:CommunicationEvent} | undefined)?.communication;
  }

  reworkCorrection(owner: AssistantTaskOwner, taskId: string, revision: number, reviewRequestId: string,
    authorization: RunAuthorizationV3, now = new Date().toISOString(), injectionId: string | null = null): AssistantCorrectionReceipt {
    return this.db.transaction(() => {
      const task = this.get(owner,taskId);
      const correction = task?.corrections?.at(-1);
      const review = this.coordination.getRequest(reviewRequestId);
      const requestId = "assistant-correction-rework:" + createHash("sha256").update(reviewRequestId).digest("hex");
      if (task && correction?.requestId === requestId && task.revision === revision) return correction;
      const worker = correction?.requestId && this.coordination.getRequest(correction.requestId);
      const source = correction && this.correctionSource(owner,correction.sourceId);
      const result = review && this.workerResult(review.id,review.version);
      if (!task || !active(task.state) || task.revision !== revision || !correction ||
          correction.reviewRequestId !== reviewRequestId || correction.reviewState !== "changes_required" ||
          !worker || !result || !source) throw Error("An exact reviewer result requiring changes is needed");
      const payload = {
          assistantTaskId:taskId,assistantTaskRevision:correction.revision,
          assistantCorrectionSource:source.eventId,reviewRequestId,reviewVersion:review!.version,
          text:`Address the independent review of task ${taskId}, revision ${correction.revision}. Return the changed result and fresh verification on this Request.\n\nOperator correction: ${source.text}\nReviewer result: ${result.text}`,
      };
      const builder = this.latestBuilder(task);
      let workBinding: AssistantTaskAssignment | undefined;
      if (builder) {
        const originalReview = task.assignments?.find(item=>item.requestId === reviewRequestId && item.role === "reviewer");
        if (!originalReview || !this.assignmentIsCurrent(owner,originalReview)) {
          throw Error("The exact independent review is unavailable or restricted");
        }
        this.coordination.requireCurrentPromptInjection(authorization,injectionId);
        workBinding = this.queueWorkspaceFollowup(owner,taskId,builder,requestId,correction.revision,payload,now);
      } else {
        this.coordination.coordinate({projectId:owner.projectId,conversationId:owner.conversationId,
          requesterAgentId:owner.agentId,actorScope:"agent:" + owner.agentId,runAuthorization:authorization,idempotencyKey:requestId,
          requests:[{requestId,recipientAgentId:worker.recipientAgentId,lifetime:{kind:"indefinite"},
            ...(this.hasOtherWorkerTask(worker.recipientAgentId,taskId) ? {assistantTaskQueue:true as const} : {}),payload}],
        },now);
      }
      const details: Details = JSON.parse(this.row(owner,taskId)!.details);
      if (workBinding) details.assignments!.push(workBinding);
      const saved = details.corrections!.at(-1)!;
      saved.requestId = requestId;
      delete saved.reviewRequestId;
      delete details.resultEvidence;
      delete details.resultVerification;
      this.db.prepare("UPDATE assistant_tasks SET details_json=? WHERE id=?").run(stableJson(details),taskId);
      this.watch(owner,taskId,{target:{kind:"request",id:requestId},event:"terminal",commitment:"follow_through"},now);
      return this.get(owner,taskId)!.corrections!.at(-1)!;
    }).immediate();
  }

  private correctionReceipt(taskId: string, correction: Correction): AssistantCorrectionReceipt {
    if (!correction.requestId) return {...correction, status:"not_applied"};
    const request = this.coordination.getRequest(correction.requestId);
    if (!request) return {...correction, status:"queued_for_handoff"};
    const binding = request.payload as {assistantTaskId?: string; assistantTaskRevision?: number} | null;
    if (binding?.assistantTaskId !== taskId || (binding.assistantTaskRevision ?? -1) < correction.revision) {
      return {...correction, status:"not_applied", reason:"The worker Request does not include this correction."};
    }
    const delivery = this.coordination.requestDelivery(request.id);
    const acknowledgement = this.db.prepare(`SELECT resulting_version version, kind FROM coordination_request_updates
      WHERE request_id=? AND actor_kind='agent' AND actor_id=?
        AND kind IN ('progress','completed') ORDER BY resulting_version DESC LIMIT 1`)
      .get(request.id, request.recipientAgentId) as {version:number;kind:string} | undefined;
    if (["failed","blocked","cancelled","superseded","expired","recipient_unavailable","outcome_unknown"].includes(request.state) ||
        delivery?.deliveryState === "delivery_failed" || delivery?.deliveryState === "delivery_uncertain" ||
        delivery?.deliveryState === "delivery_cancelled") {
      return {...correction, status:"not_applied", reason:delivery?.deliveryState === "delivery_uncertain"
        ? "Delivery is uncertain. Reconcile it before sending another correction."
        : "The exact worker Request could not complete this correction."};
    }
    if (acknowledgement) return {...correction, status:"worker_acknowledged",
      ...(correction.reviewRequestId ? {reviewState:this.reviewState(correction.reviewRequestId)} : {}),
      ...(request.state === "completed" && acknowledgement.kind === "completed" && acknowledgement.version === request.version
        ? {resultVersion: request.version} : {})};
    const delivered = this.db.prepare(`SELECT 1 FROM activation_sources s
      JOIN prompt_injection_members member ON member.activation_id=s.activation_id
      JOIN scheduler_prompt_injections injection ON injection.id=member.injection_id
      WHERE s.source_kind='request' AND s.source_id=? AND injection.state='acknowledged' LIMIT 1`).get(request.id);
    if (delivered || delivery?.deliveryState === "delivered_to_run") return {...correction, status:"delivered_to_worker"};
    return {...correction, status:"queued_for_handoff",
      ...(delivery?.steeringWaitReason === "provider_unsupported" ? {reason:"The active worker could not accept steering."} : {})};
  }

  /** Records a single original operator instruction and admits its exact worker handoff atomically. */
  correct(owner: AssistantTaskOwner, taskId: string, expectedRevision: number, source: CommunicationEvent,
    now = new Date().toISOString(), resolution?: AssistantCorrectionReceipt["resolution"]): AssistantTask {
    return this.db.transaction(() => {
      this.requireHumanSource(owner, source.eventId);
      const previous = this.get(owner, taskId);
      if (!previous) throw Error("Assistant task unavailable");
      const prior = previous.corrections?.find(item => item.sourceId === source.eventId);
      if (prior) {
        if (prior.resolution?.questionId !== resolution?.questionId || prior.resolution?.answerId !== resolution?.answerId) {
          throw Error("This operator correction already has a different clarification receipt");
        }
        return previous;
      }
      if (this.db.prepare(`SELECT 1 FROM assistant_tasks task, json_each(task.details_json,'$.corrections') receipt
        WHERE task.project_id=? AND task.conversation_id=? AND task.agent_id=?
          AND json_extract(receipt.value,'$.sourceId')=? LIMIT 1`)
        .get(owner.projectId,owner.conversationId,owner.agentId,source.eventId)) {
        throw Error("This operator correction already belongs to another Assistant task");
      }
      if (previous.revision !== expectedRevision || (previous.state === "cancelled" || previous.state === "paused")) throw Error("Assistant task changed or unavailable");
      const storedSource = this.correctionSource(owner,source.eventId);
      if (storedSource?.text !== source.text || storedSource.sender.kind !== "user" ||
          storedSource.intent !== "user_dm" || storedSource.audience.kind !== "user_agent" ||
          storedSource.audience.agentId !== owner.agentId || storedSource.projectId !== owner.projectId ||
          storedSource.conversationId !== owner.conversationId || storedSource.document || storedSource.attachments?.length) {
        throw Error("An exact saved text correction is required");
      }
      const baseId = "assistant-assignment:" + taskId;
      const original = this.coordination.getRequest(baseId);
      const parallel = previous.communicationEventId.startsWith("assistant-assignment:") || this.composerAssignment(previous);
      const watched = previous.watches.flatMap(({target}) => {
        const request = target.kind === "request" && this.coordination.getRequest(target.id);
        const binding = request ? request.payload as {assistantTaskId?:string} | undefined : undefined;
        return request && binding?.assistantTaskId === taskId && request.requesterAgentId === owner.agentId &&
          request.projectId === owner.projectId && request.conversationId === owner.conversationId &&
          request.recipientAgentId !== owner.agentId ? [request] : [];
      });
      const candidate = original ?? (watched.length === 1 ? watched[0] : undefined);
      const worker = candidate?.requesterAgentId === owner.agentId && candidate.projectId === owner.projectId &&
        candidate.conversationId === owner.conversationId ? candidate : undefined;
      const revision = previous.revision + 1;
      const correction: Correction = {sourceId:source.eventId, previousRevision:expectedRevision, revision,
        ...(resolution ? {resolution} : {}),
        ...(this.workspaceReviewRequired(previous) ? {reviewRequired:true} : {})};
      const bound = this.latestBuilder(previous);
      let workBinding: AssistantTaskAssignment | undefined;
      if (bound) {
        workBinding = this.workspaceCorrection(previous,bound,correction,source,now);
      } else if (worker) {
        const requestId = "assistant-correction:" + source.eventId;
        this.coordination.coordinate({projectId:owner.projectId,conversationId:owner.conversationId,
          requesterAgentId:owner.agentId,actorScope:"user:local-operator",idempotencyKey:requestId,
          requests:[{requestId,recipientAgentId:worker.recipientAgentId,lifetime:{kind:"indefinite"},
            ...(this.hasOtherWorkerTask(worker.recipientAgentId,taskId) ? {assistantTaskQueue:true as const} : {}),
            payload:{assistantTaskId:taskId,assistantTaskRevision:revision,assistantCorrectionSource:source.eventId,
              text:`Apply this exact operator correction to Assistant task ${taskId}, revision ${revision}. Retain its result and verification on this Request. Earlier work remains available as earlier evidence.\n\nObjective: ${previous.outcome}\nCriteria: ${JSON.stringify(previous.acceptanceCriteria)}\nCorrection: ${source.text}`}}],
        }, now);
        correction.requestId = requestId;
      } else if (parallel) {
        correction.requestId = baseId;
      } else {
        correction.reason = watched.length > 1 ? "Several worker Requests match. Resolve the exact handoff." : "No worker Request was established.";
      }
      const row = this.row(owner, taskId)!;
      const details: Details = JSON.parse(row.details);
      if (details.feedbackEventIds.length >= 100) throw Error("Assistant task feedback limit reached");
      if (!details.feedbackEventIds.includes(source.eventId)) details.feedbackEventIds.push(source.eventId);
      details.corrections = [...(details.corrections ?? []), correction];
      if (details.assignments?.length) details.instructionRevision = revision;
      if (workBinding) {
        details.assignments!.push(workBinding);
        delete details.reviewConfirmation;
        delete details.resultEvidence;
      }
      delete details.resultVerification;
      details.nextAction = "Review the operator feedback for this task.";
      if (details.result && details.resultRevision === undefined) details.resultRevision = previous.revision;
      this.db.prepare(`UPDATE assistant_tasks SET state='open',details_json=?,revision=?,updated_at=? WHERE id=?`)
        .run(stableJson(details),revision,now,taskId);
      if (worker || workBinding) this.watch(owner,taskId,{target:{kind:"request",id:correction.requestId!},event:"terminal",commitment:"follow_through"},now);
      if (!worker && !workBinding && !parallel) this.wakeForFeedback(owner,taskId,now);
      return this.get(owner,taskId)!;
    }).immediate();
  }

  wakeForFeedback(owner: AssistantTaskOwner, taskId: string, now = new Date().toISOString()): void {
    this.requireOwner(owner);
    const task = this.row(owner, taskId);
    if (!task || !active(task.state)) throw Error("Assistant task is not actionable");
    const prior = task.activationId && this.db.prepare("SELECT state FROM agent_activations WHERE id=?")
      .get(task.activationId) as { state: string } | undefined;
    if (prior && ["pending","retry_pending"].includes(prior.state)) return;
    const wake = this.coordination.enqueueAssistantTaskWake({
      ...task, taskId, taskRevision:task.revision, sequence:task.sequence+1, now,
    });
    this.db.prepare("UPDATE assistant_tasks SET wake_activation_id=?,wake_sequence=wake_sequence+1 WHERE id=?")
      .run(wake, taskId);
  }

  watch(owner: AssistantTaskOwner, taskId: string, requested: AssistantTaskWatchInput, now = new Date().toISOString()): AssistantTaskWatch {
    return this.db.transaction(() => {
      this.requireOwner(owner);
      const task = this.row(owner,taskId);
      if (!task || !active(task.state) || this.access.canFollowTask?.(task) === false) throw Error("Assistant task is not actionable");
      if (requested.target?.kind === "gmail_arrival" && !this.access.gmailArrival) throw Error(missingGmailSource);
      const input = watchInput(requested);
      const observation = this.observe(task,input);
      if (input.target.kind === "external" && input.target.recurrence) {
        const next = this.access.nextExternalCron?.(input.target.recurrence, now);
        if (!next) throw Error("External recurrence has no future occurrence");
        input.target.nextCheckAt = next;
      }
      const subscription = input.target.kind === "gmail_arrival" ? this.gmailSubscription(owner,input.target,now) : undefined;
      if (observation === undefined) {
        if (input.target.kind === "gmail_arrival") throw Error(missingGmailSource);
        throw Error("Exact Assistant watch target unavailable");
      }
      const key = stableJson(input);
      const existingSchedule = input.target.kind === "external" && input.target.recurrence ? this.db.prepare(
        `SELECT ${watchColumns} FROM assistant_task_watches WHERE task_id=? AND target_kind='external' AND target_id=?
          AND json_extract(input_json,'$.target.recurrence') IS NOT NULL`,
      ).get(taskId,input.target.id) as WatchRow|undefined : undefined;
      if (existingSchedule && input.target.kind === "external") {
        const previous = JSON.parse(existingSchedule.input) as AssistantTaskWatchInput;
        if (previous.target.kind === "external" && stableJson(previous.target.recurrence) === stableJson(input.target.recurrence)
            && previous.commitment === input.commitment) return this.projectWatch(existingSchedule);
        this.db.prepare("UPDATE assistant_task_watches SET input_json=?,next_check_at=? WHERE id=?")
          .run(key,input.target.nextCheckAt,existingSchedule.id);
        return this.projectWatch({...existingSchedule,input:key,nextCheckAt:input.target.nextCheckAt});
      }
      if (input.target.kind === "gmail_arrival" && this.db.prepare(`SELECT 1 FROM assistant_task_watches
        WHERE task_id=? AND target_id=? AND json_extract(input_json,'$.target.kind')='gmail_arrival' AND input_json<>?`)
        .get(taskId,input.target.id,key)) throw Error("Changing Gmail arrival criteria requires a new subscription grant");
      const old = this.db.prepare(`SELECT ${watchColumns} FROM assistant_task_watches WHERE task_id=? AND input_json=?`).get(taskId,key) as WatchRow|undefined;
      let row = old;
      if (!row) {
        const checkpoint = input.target.kind === "request" ? input.target.checkpoint : undefined;
        if (checkpoint && this.db.prepare(`SELECT 1 FROM assistant_task_watches
          WHERE target_kind='request' AND target_id=? AND json_type(input_json,'$.target.checkpoint')='object'
          AND (task_id=? OR json_extract(input_json,'$.target.checkpoint.policy')='retry_unstarted')`)
          .get(input.target.id,taskId)) throw Error("An exact Request checkpoint has already been accepted");
        if (checkpoint?.policy === "retry_unstarted") {
          const request = this.coordination.getRequest(input.target.id);
          const worker = request && this.store.getAgent(request.recipientAgentId);
          const deadline = this.db.prepare("SELECT deadline_at deadline FROM coordination_requests WHERE id=?")
            .get(input.target.id) as {deadline:string|null}|undefined;
          if (!deadline?.deadline || deadline.deadline > checkpoint.dueAt || !request || request.requesterAgentId !== owner.agentId || request.projectId !== owner.projectId ||
              request.conversationId !== owner.conversationId || worker?.managerAgentId !== owner.agentId ||
              (request.payload as {completionMode?:string} | null)?.completionMode !== "record" ||
              (request.state !== "open" && request.state !== "in_progress")) {
            throw Error("Replacement policy requires this Assistant's exact managed Request with a native deadline by the checkpoint");
          }
        }
        const count = this.db.prepare("SELECT COUNT(*) count FROM assistant_task_watches WHERE task_id=?").get(taskId) as {count:number};
        if (count.count >= 100) throw Error("Assistant task watch limit reached");
        // A native checkpoint uses the cursor to bind its accepted task scope across restart.
        row = {id:randomUUID(),taskId,input:key,createdAt:now,nextCheckAt:input.target.kind==="external"?input.target.nextCheckAt:checkpoint?.dueAt ?? null,
          cursor:subscription?.startCursor ?? (checkpoint ? this.checkpointScope(task) : null),lastCheckedAt:null};
        // The indexed external family includes scheduled and arrival sources.
        this.db.prepare(`INSERT INTO assistant_task_watches
          (id,task_id,target_kind,target_id,input_json,next_check_at,created_at,source_cursor) VALUES (?,?,?,?,?,?,?,?)`)
          .run(row.id,taskId,input.target.kind==="gmail_arrival"?"external":input.target.kind,input.target.id,key,row.nextCheckAt,now,row.cursor);
      }
      this.record(row,observation,now);
      this.queue(task, now);
      return this.projectWatch(row);
    }).immediate();
  }

  /** Existing scheduler polling finds elapsed one-shot deadlines independently of the carrier. */
  reconcileNativeCheckpoints(now = new Date().toISOString()): number {
    const due = this.db.prepare(`SELECT ${watchColumns} FROM assistant_task_watches
      WHERE target_kind='request' AND next_check_at<=?
        AND task_id IN (SELECT id FROM assistant_tasks WHERE state IN ('open','waiting'))
      ORDER BY next_check_at,id`).all(now) as WatchRow[];
    let queued = 0;
    for (const watch of due) {
      queued += this.db.transaction(() => {
        const task = this.db.prepare(`SELECT ${taskColumns} FROM assistant_tasks WHERE id=?`).get(watch.taskId) as TaskRow | undefined;
        if (!task || !active(task.state) || !this.ownerIsCurrent(task) || this.access.canFollowTask?.(task) === false) return 0;
        const input = JSON.parse(watch.input) as AssistantTaskWatchInput;
        const target = input.target;
        if (target.kind !== "request" || !target.checkpoint || this.observe(task,input) === undefined) return 0;
        const request = this.coordination.getRequest(target.id);
        if (!request) return 0;
        // A canonical terminal result uses its event watch. Expiry and uncertain effects still need inspection.
        if (!TERMINAL_REQUEST_STATES.has(request.state) || request.state === "expired" || request.state === "outcome_unknown") {
          this.record(watch,[{key:`checkpoint:${target.checkpoint.dueAt}`,state:"native_check_due",referenceId:target.id}],now);
        }
        this.db.prepare("UPDATE assistant_task_watches SET next_check_at=NULL WHERE id=?").run(watch.id);
        return this.queue(task,now) ? 1 : 0;
      }).immediate();
    }
    return queued;
  }

  inspectNativeCheckpoint(owner: AssistantTaskOwner, taskId: string, evidenceId: string, authorization: RunAuthorizationV3,
    steeringInjectionId: string | null, canReplace: boolean, now = new Date().toISOString()) {
    return this.db.transaction(() => {
      this.requireOwner(owner);
      this.coordination.requireCurrentPromptInjection(authorization,steeringInjectionId);
      const task = this.row(owner,taskId);
      const watch = this.db.prepare(`SELECT w.id,w.input_json input,w.source_cursor cursor FROM assistant_task_watch_evidence e
        JOIN assistant_task_watches w ON w.id=e.watch_id
        JOIN scheduler_run_activations a ON a.activation_id=e.activation_id
        WHERE e.id=? AND w.task_id=? AND e.state='native_check_due' AND a.run_id=?`)
        .get(evidenceId,taskId,authorization.runId) as {id:string;input:string;cursor:string|null}|undefined;
      const input = watch && JSON.parse(watch.input) as AssistantTaskWatchInput | undefined;
      const target = input?.target;
      if (!task || !watch || !active(task.state) || authorization.agentId !== owner.agentId || this.access.canFollowTask?.(owner) === false ||
          !input || target?.kind !== "request" || !target.checkpoint || target.checkpoint.dueAt > now ||
          this.observe(task,input) === undefined) throw Error("Exact active Run checkpoint evidence is required");
      this.db.prepare("UPDATE assistant_task_watches SET last_checked_at=COALESCE(last_checked_at,?) WHERE id=?").run(now,watch.id);
      const request = this.coordination.getRequest(target.id)!;
      const delivery = this.coordination.requestDelivery(request.id)!;
      const run = this.db.prepare(`${REQUEST_SOURCE_LINEAGE_CTE}
        SELECT r.id,r.status FROM request_source_lineage l JOIN scheduler_run_activations a ON a.activation_id=l.activation_id
        JOIN scheduler_runs r ON r.id=a.run_id WHERE l.request_id=? AND r.agent_id=?
        ORDER BY CASE WHEN r.status IN ('leased','running') THEN 0 ELSE 1 END,r.created_at DESC,r.id DESC LIMIT 1`)
        .get(request.id,request.recipientAgentId) as {id:string;status:string}|undefined;
      const dependencies = Boolean(this.db.prepare(`SELECT 1 FROM coordination_joins WHERE state='open'
        AND project_id=? AND owner_agent_id=?
        AND EXISTS(SELECT 1 FROM json_each(continuation_request_ids_json) WHERE value=?)`)
        .get(request.projectId,request.recipientAgentId,request.id));
      const snapshot = {requestId:request.id,version:request.version,state:request.state,deliveryState:delivery.deliveryState,
        ...(run ? {run} : {}),dependencies,dueAt:target.checkpoint.dueAt};
      if (request.recoverySuccessorRequestId) return {...snapshot,disposition:"replacement_exists",winnerRequestId:request.recoverySuccessorRequestId};
      if (request.state === "completed") return {...snapshot,disposition:"completed",winnerRequestId:request.id};
      if (!canReplace || target.checkpoint.policy !== "retry_unstarted" || watch.cursor !== this.checkpointScope(task) ||
          request.state !== "expired" || request.version !== 1 || run || dependencies ||
          this.coordination.settingsTransitionRequestHold({projectId:request.projectId,requestId:request.id})) {
        return {...snapshot,disposition:"reconcile"};
      }
      const worker = this.store.getAgent(request.recipientAgentId);
      const original = this.db.prepare(`SELECT deadline_at deadline,reply_authority_json replyAuthority,communication_event_id source
        FROM coordination_requests WHERE id=? AND NOT EXISTS (SELECT 1 FROM coordination_join_members WHERE request_id=?)`)
        .get(request.id,request.id) as {deadline:string|null;replyAuthority:string|null;source:string|null}|undefined;
      const held = this.db.prepare(`SELECT 1 FROM agent_run_pauses WHERE agent_id=? AND state IN ('paused','resume_requested')
        UNION ALL SELECT 1 FROM assistant_worker_retirements WHERE agent_id=?
        UNION ALL SELECT 1 FROM scheduler_runs WHERE agent_id=? AND status IN ('leased','running') LIMIT 1`)
        .get(request.recipientAgentId,request.recipientAgentId,request.recipientAgentId);
      const pristine = this.db.prepare(`${REQUEST_SOURCE_LINEAGE_CTE}
        SELECT COUNT(*) total, SUM(CASE WHEN a.kind='coordination_request' AND a.state='cancelled'
          AND a.last_delivery_error='request expired before delivery' AND a.delivery_failures=0 AND a.consumed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections injection, json_each(injection.activation_ids_json) member
            WHERE member.value=a.id)
          THEN 1 ELSE 0 END) untouched FROM request_source_lineage l JOIN agent_activations a ON a.id=l.activation_id
        WHERE l.request_id=? AND a.agent_id=?`).get(request.id,request.recipientAgentId) as {total:number;untouched:number};
      if (request.requesterAgentId !== owner.agentId || request.projectId !== owner.projectId ||
          request.conversationId !== owner.conversationId || worker?.managerAgentId !== owner.agentId ||
          worker.conversationId !== owner.conversationId || !original?.deadline || original.deadline > target.checkpoint.dueAt ||
          held || pristine.total !== 1 || pristine.untouched !== 1 || !this.access.canReadDelegation?.(owner,{...owner,agentId:worker.id})) {
        return {...snapshot,disposition:"reconcile"};
      }
      const winnerRequestId = `assistant-checkpoint:${evidenceId}`;
      this.coordination.coordinate({
        projectId:owner.projectId,conversationId:owner.conversationId,requesterAgentId:owner.agentId,
        actorScope:`agent:${owner.agentId}`,idempotencyKey:winnerRequestId,runAuthorization:authorization,
        requests:[{requestId:winnerRequestId,recoveryOfRequestId:request.id,recipientAgentId:worker.id,
          lifetime:{kind:"indefinite"},payload:request.payload,
          ...(original.source ? {communicationEventId:original.source} : {}),
          ...(original.replyAuthority ? {replyAuthority:JSON.parse(original.replyAuthority)} : {})}],
      },now);
      this.watch(owner,taskId,{target:{kind:"request",id:winnerRequestId},event:"terminal",commitment:"follow_through"},now);
      return {...snapshot,disposition:"replacement_queued",winnerRequestId};
    }).immediate();
  }

  recordSuccessfulCheck(owner: AssistantTaskOwner, taskId: string, evidenceId: string, runId: string, now = new Date().toISOString()) {
    return this.db.transaction(() => {
      const task = this.get(owner,taskId);
      const evidence = this.db.prepare(`SELECT evidence.watch_id watchId FROM assistant_task_watch_evidence evidence
        JOIN assistant_task_watches watch ON watch.id=evidence.watch_id
        JOIN scheduler_run_activations attached ON attached.activation_id=evidence.activation_id
        WHERE evidence.id=? AND watch.task_id=? AND evidence.state='check_due' AND attached.run_id=?`)
        .get(evidenceId,taskId,runId) as {watchId:string}|undefined;
      const watch = task?.watches.find(item=>item.id===evidence?.watchId);
      if (!task || !active(task.state) || watch?.target.kind!=="external" || this.access.canFollowTask?.(owner) === false) {
        throw Error("An active scheduled check with exact Run evidence is required");
      }
      const key = "successful-check:"+evidenceId;
      const prior = this.db.prepare(`SELECT recorded_at checkedAt FROM assistant_task_watch_evidence
        WHERE watch_id=? AND transition_key=?`).get(watch.id,key) as {checkedAt:string}|undefined;
      if (prior) return {...prior,replayed:true};
      this.db.prepare(`INSERT INTO assistant_task_watch_evidence
        (id,watch_id,transition_key,state,reference_id,activation_id,recorded_at)
        SELECT ?,watch_id,?,'check_succeeded',reference_id,activation_id,?
        FROM assistant_task_watch_evidence WHERE id=?`).run(randomUUID(),key,now,evidenceId);
      this.db.prepare(`UPDATE assistant_task_watches SET last_checked_at=?
        WHERE id=? AND (last_checked_at IS NULL OR last_checked_at<?)`).run(now,watch.id,now);
      return {checkedAt:now,replayed:false};
    }).immediate();
  }

  /** Native changes supply a locator. Every observation is read from its current canonical owner. */
  reconcile(input: { target?: Pick<NativeTarget,"kind"|"id">; owner?: AssistantTaskOwner; includeDue?: boolean; includeArrivals?: boolean; now?: string } = {}): number {
    const now = input.now ?? new Date().toISOString();
    const rows = this.db.prepare(`SELECT ${taskColumns} FROM assistant_tasks WHERE state IN ('open','waiting')
      AND (? IS NULL OR agent_id=? AND conversation_id=? AND project_id=?)
      AND (id IN (SELECT task_id FROM assistant_task_watches WHERE ? IS NULL OR (target_kind=? AND target_id=?))
        OR (?=1 AND state='open' AND json_extract(details_json,'$.nextAction') IS NOT NULL))`)
      .all(input.owner?.agentId ?? null,input.owner?.agentId ?? null,input.owner?.conversationId ?? null,input.owner?.projectId ?? null,
        input.target?.id ?? null,input.target?.kind ?? null,input.target?.id ?? null, input.includeDue && !input.target ? 1 : 0) as TaskRow[];
    let queued = 0;
    for (const row of rows) {
      if (!this.ownerIsCurrent(row)) continue;
      queued += this.db.transaction(() => this.reconcileTask(row,now,Boolean(input.includeDue),Boolean(input.includeArrivals))).immediate() ? 1 : 0;
    }
    return queued;
  }

  private reconcileTask(task: TaskRow, now: string, includeDue: boolean, includeArrivals = includeDue): boolean {
    this.holdRevokedArrivals(task, now);
    if (this.access.canFollowTask?.(task) === false) return false;
    const watches = this.db.prepare(`SELECT ${watchColumns} FROM assistant_task_watches WHERE task_id=?`).all(task.id) as WatchRow[];
    for (const watch of watches) {
      const input = JSON.parse(watch.input) as AssistantTaskWatchInput;
      const observation = this.observe(task,input);
      if (observation === undefined) continue;
      if (input.target.kind === "gmail_arrival") {
        if (includeArrivals) this.reconcileGmail(task,watch,input.target,now);
        continue;
      }
      this.record(watch,observation,now);
      if (input.event === "terminal" && input.commitment === "follow_through" &&
          (input.target.kind === "execution" || input.target.kind === "request")) {
        for (const item of observation.filter(item => item.state === "completed")) {
          this.db.prepare(`INSERT OR IGNORE INTO assistant_task_watch_evidence
            (id,watch_id,transition_key,state,reference_id,recorded_at)
            SELECT ?,e.watch_id,e.transition_key||':delivery-recovery',e.state,e.reference_id,?
            FROM assistant_task_watch_evidence e JOIN agent_activations a ON a.id=e.activation_id
            WHERE e.watch_id=? AND e.transition_key=? AND a.state='outcome_unknown'`)
            .run(randomUUID(),now,watch.id,item.key);
        }
      }
      if (input.target.kind === "external" && includeDue && watch.nextCheckAt && watch.nextCheckAt <= now) {
        // A queued read checks current state. Missed occurrences do not need their own Runs.
        const pending = this.db.prepare(`SELECT 1 FROM assistant_task_watch_evidence e
          LEFT JOIN agent_activations a ON a.id=e.activation_id
          WHERE e.watch_id=? AND e.state='check_due'
            AND (e.activation_id IS NULL OR a.state IN ('pending','retry_pending')) LIMIT 1`).get(watch.id);
        if (!pending) this.record(watch,[{key:watch.nextCheckAt,state:"check_due",referenceId:input.target.id}],now);
        const dueAt = Date.parse(watch.nextCheckAt);
        const next = input.target.recurrence
          ? this.access.nextExternalCron?.(input.target.recurrence,now) ?? null
          : new Date(dueAt + (Math.floor((Date.parse(now)-dueAt)/input.target.cadenceMs)+1)*input.target.cadenceMs).toISOString();
        this.db.prepare("UPDATE assistant_task_watches SET next_check_at=? WHERE id=?").run(next,watch.id);
      }
    }
    return this.queue(this.row(task,task.id)!, now, includeDue);
  }

  dispatchPendingEvidence(owner: AssistantTaskOwner, now = new Date().toISOString()): number {
    if (!this.ownerIsCurrent(owner) || this.access.canFollowTask?.(owner) === false) return 0;
    const tasks = this.db.prepare(`SELECT ${taskColumns} FROM assistant_tasks
      WHERE agent_id=? AND project_id=? AND conversation_id=? AND state IN ('open','waiting')
        AND EXISTS (SELECT 1 FROM assistant_task_watches w JOIN assistant_task_watch_evidence e ON e.watch_id=w.id
          WHERE w.task_id=assistant_tasks.id AND e.activation_id IS NULL)
      ORDER BY updated_at,id`).all(owner.agentId,owner.projectId,owner.conversationId) as TaskRow[];
    let queued = 0;
    for (const task of tasks) {
      if (this.db.transaction(() => {
        this.holdRevokedArrivals(task, now);
        return this.queue(this.row(owner, task.id)!, now);
      }).immediate()) queued++;
    }
    return queued;
  }
  private holdRevokedArrivals(task: TaskRow, now: string): void {
    if (!task.activationId) return;
    const attached = this.db.prepare(`SELECT w.input_json input FROM assistant_task_watch_evidence e
      JOIN assistant_task_watches w ON w.id=e.watch_id WHERE e.activation_id=? AND w.task_id=?`)
      .all(task.activationId,task.id) as Array<{input:string}>;
    if (!attached.length || attached.some(row=>{
      const {target} = JSON.parse(row.input) as AssistantTaskWatchInput;
      return target.kind !== "gmail_arrival" || this.gmailSubscription(task,target,now);
    })) return;
    const receipt = this.coordination.cancelPendingActivation({activationId:task.activationId,projectId:task.projectId,
      idempotencyKey:`assistant-arrival-held:${task.id}:${task.sequence}`,now});
    if (receipt.cancelled) {
      this.db.prepare("UPDATE assistant_task_watch_evidence SET activation_id=NULL WHERE activation_id=?").run(task.activationId);
      this.db.prepare("UPDATE assistant_tasks SET wake_activation_id=NULL WHERE id=?").run(task.id);
    }
  }

  private gmailSubscription(owner: AssistantTaskOwner, target: GmailTarget, now: string) {
    if (this.access.canFollowTask?.(owner) === false) return;
    const subscription = this.access.gmailArrival?.subscription(owner,target.id);
    if (subscription?.mailboxId === target.mailboxId && historyId(subscription.startCursor) &&
      Date.parse(subscription.expiresAt) > Date.parse(now)) return subscription;
  }

  private reconcileGmail(owner: AssistantTaskOwner, watch: WatchRow, target: GmailTarget, now: string): void {
    const subscription = this.gmailSubscription(owner,target,now);
    if (!subscription || !watch.cursor) return;
    const page = this.access.gmailArrival?.history(owner,target,watch.cursor,watch.createdAt);
    if (!page || !historyId(page.through) || BigInt(page.through) < BigInt(watch.cursor) ||
      (BigInt(page.through) === BigInt(watch.cursor) && page.matchingInboxMessageIds.length > 0) ||
      (page.coverage === "incremental" ? page.from !== watch.cursor : page.from !== subscription.startCursor) ||
      page.matchingInboxMessageIds.length > 1000 || page.matchingInboxMessageIds.some(messageId => !id(messageId)) ||
      !this.gmailSubscription(owner,target,now)) return;
    this.record(watch,page.matchingInboxMessageIds.map(messageId=>({
      key:messageId,state:"gmail_arrived",referenceId:messageId,
    })),now);
    this.db.prepare("UPDATE assistant_task_watches SET source_cursor=?,last_checked_at=? WHERE id=?")
      .run(page.through,now,watch.id);
  }

  private record(watch: WatchRow, observations: Observation[], now: string): void {
    for (const item of observations) this.db.prepare(`INSERT INTO assistant_task_watch_evidence
      (id,watch_id,transition_key,state,reference_id,recorded_at)
      SELECT ?,?,?,?,?,? WHERE ? IS NULL OR NOT EXISTS (
        SELECT 1 FROM assistant_task_watch_evidence old
        WHERE old.watch_id=? AND old.transition_key=? AND old.recorded_at>=?
      ) ON CONFLICT(watch_id,transition_key) DO NOTHING`)
      .run(randomUUID(),watch.id,item.key,item.state,item.referenceId,now,
        item.legacyRecordedSince??null,watch.id,item.state,item.legacyRecordedSince??null);
  }

  private queue(task: TaskRow, now: string, includeDue = false): boolean {
    if (!active(task.state)) return false;
    const pending = (this.db.prepare(`SELECT e.id,w.input_json input FROM assistant_task_watch_evidence e
      JOIN assistant_task_watches w ON w.id=e.watch_id WHERE w.task_id=? AND e.activation_id IS NULL
      ORDER BY e.recorded_at,e.rowid`)
      .all(task.id) as Array<{id:string;input:string}>).filter(row=>this.observe(task,JSON.parse(row.input)) !== undefined);
    const details: Details = JSON.parse(task.details);
    const scheduled = includeDue && task.state === "open" && Boolean(details.nextAction) && !details.waitingOn;
    if (!pending.length && !scheduled) return false;
    // During a Run, keep new evidence available for a later wake. The current Run may already have read the task.
    const busy = this.db.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND status IN ('leased','running')").get(task.agentId);
    if (busy) return false;
    const prior = task.activationId ? this.db.prepare("SELECT state,json_extract(payload_json,'$.taskRevision') revision FROM agent_activations WHERE id=?")
      .get(task.activationId) as {state:string;revision:number|null}|undefined : undefined;
    if (prior?.state === "attached") return false;
    if (!pending.length && prior?.revision === task.revision) return false;
    const coalesce = prior && ["pending","retry_pending"].includes(prior.state);
    const selected = coalesce ? task.activationId! : this.coordination.enqueueAssistantTaskWake({
      ...task, taskId: task.id, taskRevision: task.revision, sequence: task.sequence+1, now,
    });
    const attached = coalesce ? (this.db.prepare("SELECT COUNT(*) n FROM assistant_task_watch_evidence WHERE activation_id=?")
      .get(selected) as {n:number}).n : 0;
    this.db.prepare("UPDATE assistant_task_watch_evidence SET activation_id=? WHERE id IN (SELECT value FROM json_each(?))")
      .run(selected,JSON.stringify(pending.slice(0,Math.max(0,maxWakeEvidence-attached)).map(row=>row.id)));
    if (!coalesce) this.db.prepare("UPDATE assistant_tasks SET wake_activation_id=?,wake_sequence=wake_sequence+1 WHERE id=?").run(selected,task.id);
    return !coalesce;
  }

  private observe(owner: AssistantTaskOwner & {id:string}, input: AssistantTaskWatchInput): Observation[] | undefined {
    const target = input.target;
    if (target.kind === "gmail_arrival") return this.gmailSubscription(owner,target,new Date().toISOString()) ? [] : undefined;
    if (target.kind === "external") return this.access.canCheckExternal?.(owner,target) ? [] : undefined;
    if (target.kind === "request") {
      const row = this.db.prepare(`SELECT state,version,updated_at updatedAt,open_question_update_id question,requester_agent_id requester,
        recipient_agent_id agentId,conversation_id conversationId,project_id projectId FROM coordination_requests WHERE id=?`)
        .get(target.id) as ({state:CoordinationRequestState;version:number;updatedAt:string;question:string|null;requester:string|null} & AssistantTaskOwner)|undefined;
      if (!row) return;
      const own = row.requester === owner.agentId && row.conversationId === owner.conversationId && row.projectId === owner.projectId;
      if (!own) {
        // Cross-workspace delegation belongs to the Assistant only through its committed host relay receipt.
        const boundOrigin = this.db.prepare(`SELECT a.value binding FROM assistant_tasks t,json_each(t.details_json,'$.assignments') a
          WHERE t.id=? AND json_extract(a.value,'$.requestId')=? LIMIT 1`)
          .get(owner.id,target.id) as {binding:string}|undefined;
        if (boundOrigin ? !this.assignmentIsCurrent(owner,JSON.parse(boundOrigin.binding))
          : !this.workspaceOrigin(owner,target.id,row) || !this.access.canReadDelegation?.(owner,row)) return;
      }
      if (target.checkpoint && this.access.canReadDelegation?.(owner,row) === false) return;
      if (target.checkpoint?.policy === "retry_unstarted" && row.state === "expired") return [];
      const matches = input.event === "terminal" ? TERMINAL_REQUEST_STATES.has(row.state) :
        row.state === "awaiting_answer" || row.state === "blocked" || row.state === "outcome_unknown";
      return matches ? [{
        key: input.event === "terminal" ? `request:${target.id}:${row.version}` : row.question ?? row.state,
        state:row.state,referenceId:row.question ?? target.id,
        ...(input.event === "terminal" ? {legacyRecordedSince: row.updatedAt} : {}),
      }] : [];
    }
    if (target.kind === "decision") {
      const row = this.workspace.getDecision(target.id);
      if (!row || row.agentId !== owner.agentId || row.projectId !== owner.projectId ||
          (row.conversationId && row.conversationId !== owner.conversationId)) return;
      const matches = input.event === "terminal" ? row.status !== "pending" : row.status === "pending";
      return matches ? [{key:row.status,state:row.status,referenceId:target.id}] : [];
    }
    if (!this.access.canReadExecution?.(owner,target)) return;
    const execution = this.db.prepare(`SELECT e.state FROM branch_executions e JOIN branches b ON b.id=e.branch_id AND b.deleting=0
      WHERE e.id=? AND e.branch_id=? AND e.version_id=?`).get(target.id,target.branchId,target.versionId) as {state:string}|undefined;
    if (!execution) return;
    if (input.event === "terminal") return executionTerminal.has(execution.state)
      ? [{key:execution.state,state:execution.state,referenceId:target.id}] : [];
    return (this.db.prepare(`SELECT g.id,g.revision FROM branch_gates g JOIN branch_step_executions s ON s.id=g.step_execution_id
      WHERE s.execution_id=? AND g.state='waiting' ORDER BY g.id`).all(target.id) as Array<{id:string;revision:number}>)
      .map(gate=>({key:`${gate.id}:${gate.revision}`,state:"waiting_for_decision",referenceId:gate.id}));
  }
}
