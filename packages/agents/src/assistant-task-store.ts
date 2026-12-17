import type { CommunicationEvent } from "@ponderosa/core";
import { createHash, randomUUID } from "node:crypto";
import {
  BRANCH_FINISHED_STATES, TERMINAL_REQUEST_STATES,
  type AssistantTask, type AssistantTaskLink, type AssistantTaskCreate, type AssistantTaskOwner, type AssistantTaskPatch,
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
type Details = Omit<AssistantTaskCreate, "communicationEventId"> & Pick<AssistantTask, "progress" | "waitingOn" | "result" | "feedbackEventIds" | "links">;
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
    WHERE i.communication_id=${source}.id AND a.state='consumed'
      AND json_extract(a.payload_json,'$.assistantDisposition')='assignment'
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
    private readonly workspace: Pick<WorkspaceStore, "getDecision">, private readonly access: Access,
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
    return { ...task, ...saved, links:saved.links.filter(link=>this.linkReadable(row,link)), watches:watches.flatMap(watch=>{
      const projected = this.projectWatch(watch);
      const readable = visible.includes(watch);
      if (readable) return [projected];
      return projected.target.kind === "gmail_arrival" ? [{...projected,needsConnection:true}] : [];
    }), evidence };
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
    const row = this.db.prepare(`SELECT json_extract(c.payload_json,'$.dispatch') dispatch
      FROM runtime_communications c WHERE c.id=? AND c.project_id=?
      AND json_extract(c.payload_json,'$.assistantAssignment')=? AND ${committedComposerAssignment("c")}`)
      .get(`dispatch:${task.communicationEventId}:${task.agentId}`,task.projectId,task.agentId) as
      {dispatch: string | null} | undefined;
    return row?.dispatch ? JSON.parse(row.dispatch) : undefined;
  }

  nextParallelAssignment(owner: AssistantTaskOwner, defaultEngine: string, readyEngines: readonly string[]): AssistantTask | undefined {
    this.requireOwner(owner);
    const row = this.db.prepare(`SELECT ${taskColumns} FROM assistant_tasks
      WHERE agent_id=? AND conversation_id=? AND project_id=? AND state IN ('open','waiting')
      AND (CASE WHEN communication_id LIKE 'assistant-assignment:%' THEN ? ELSE (
        SELECT json_extract(c.payload_json,'$.dispatch.engine') FROM runtime_communications c
        WHERE c.id='dispatch:'||assistant_tasks.communication_id||':'||assistant_tasks.agent_id
        AND c.project_id=assistant_tasks.project_id AND json_extract(c.payload_json,'$.assistantAssignment')=assistant_tasks.agent_id
        AND ${committedComposerAssignment("c")}
      ) END) IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM coordination_requests WHERE id='assistant-assignment:' || assistant_tasks.id)
      ORDER BY created_at,id LIMIT 1`).get(owner.agentId, owner.conversationId, owner.projectId, defaultEngine,
        JSON.stringify(readyEngines)) as TaskRow | undefined;
    return row && this.project(row);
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
      for (const key of ["outcome", "nextAction", "progress", "waitingOn", "result"] as const) {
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
      if (state === "completed" && !details.result) throw Error("Assistant task completion requires a result");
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
      const observation = this.observe(owner,input);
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
          this.observe(owner,input) === undefined) throw Error("Exact active Run checkpoint evidence is required");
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
      if (input.target.kind === "external" && includeDue && watch.nextCheckAt && watch.nextCheckAt <= now) {
        this.record(watch,[{key:watch.nextCheckAt,state:"check_due",referenceId:input.target.id}],now);
        const next = input.target.recurrence
          ? this.access.nextExternalCron?.(input.target.recurrence,now) ?? null
          : new Date(Date.parse(now)+input.target.cadenceMs).toISOString();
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

  private observe(owner: AssistantTaskOwner, input: AssistantTaskWatchInput): Observation[] | undefined {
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
        const action = this.db.prepare(`SELECT 1 FROM workspace_agent_actions WHERE id=? AND source_agent_id=? AND operation='start_work'
          AND json_extract(result_json,'$.requestId')=? AND json_extract(result_json,'$.chatId')=?
          AND json_extract(result_json,'$.projectId')=? AND json_extract(result_json,'$.agentId')=?`)
          .get(target.id,owner.agentId,target.id,row.conversationId,row.projectId,row.agentId);
        if (!action || !this.access.canReadDelegation?.(owner,row)) return;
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
