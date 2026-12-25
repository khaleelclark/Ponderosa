import { CapabilityPolicyStore, type AgentStore, type CoordinationV3Store, type WorkspaceStore } from "@ponderosa/agents";
import { CAPABILITY_IDS, isCommunicationEvent, type CommunicationEvent } from "@ponderosa/core";
import { activeChatResourceOwner } from "./branch-resource-owner.js";

interface Followup {
  id: string;
  project_id: string;
  conversation_id: string;
  assignment_id: string;
  moderator_id: string;
  respondent_id: string;
  challenges_json: string;
  state: "watching" | "reminded" | "report_due" | "reported" | "stopped" | "resolved";
  reminder_activation_id: string | null;
}

const ref = "[a-z0-9_:-]{1,200}";
const enable = new RegExp(`^Follow up once on challenges? (${ref}(?:, ${ref}){0,7}) with (${ref}) for assignment (${ref})\\.$`, "iu");
const stop = new RegExp(`^(?:Stop follow-up|Pause follow-up|Close the round) for assignment (${ref})\\.$`, "iu");
const close = new RegExp(`^Close follow-up (${ref}) for assignment (${ref})\\.$`, "iu");
const resolve = new RegExp(`^Resolve follow-up (${ref}) for assignment (${ref}) with response (${ref})\\.$`, "iu");

export class ModeratorFollowups {
  constructor(private readonly store: AgentStore, private readonly coordination: CoordinationV3Store) {}

  private get db() { return this.store.sqlite; }

  private member(projectId: string, chatId: string, agentId: string): boolean {
    const owner = activeChatResourceOwner(this.store, "agent", agentId);
    return owner?.projectId === projectId && this.store.getAgent(agentId)?.conversationId === chatId && !owner.executionId;
  }

  private allowed(plan: Followup): boolean {
    const policies = new CapabilityPolicyStore(this.db);
    return [plan.moderator_id,plan.respondent_id].every(agent =>
      this.member(plan.project_id,plan.conversation_id,agent) &&
      !policies.resolveForAgent(agent).restrictedCapabilityIds.some(id =>
        id === CAPABILITY_IDS.workspaceRead || id === CAPABILITY_IDS.workspaceStartWork));
  }

  private event(id: string, plan: Followup, agent = plan.moderator_id): CommunicationEvent | undefined {
    const runtime = this.coordination.runtimeCommunicationForEvent(id,agent);
    const payload = runtime?.payload as {communication?:unknown} | undefined;
    const event = payload?.communication ?? this.store.getCommunicationEvent(plan.project_id,id);
    if (isCommunicationEvent(event) && event.projectId === plan.project_id && event.conversationId === plan.conversation_id) {
      return event;
    }
  }

  private current(assignment: string, project: string, chat: string, moderator: string): Followup | undefined {
    return this.db.prepare(`SELECT * FROM moderator_followups
      WHERE assignment_id=? AND project_id=? AND conversation_id=? AND moderator_id=?
        AND state IN ('watching','reminded','report_due','reported')`).get(assignment,project,chat,moderator) as Followup | undefined;
  }

  private updateState(row: Followup, state: Followup["state"], evidence?: string): void {
    this.db.prepare("UPDATE moderator_followups SET state=?,evidence_id=? WHERE state=? AND conversation_id=? AND id=?")
      .run(state,evidence ?? null,row.state,row.conversation_id,row.id);
  }

  private retire(row: Followup, authority: string, evidence?: string): void {
    this.updateState(row,evidence ? "resolved" : "stopped",evidence);
    if (row.reminder_activation_id) this.coordination.cancelPendingActivation({
      activationId:row.reminder_activation_id,projectId:row.project_id,idempotencyKey:`moderator-stop:${authority}:${row.id}`,
    });
  }

  recordOperatorInstruction<T>(event: CommunicationEvent, save: () => T, broadcastRecipient?: string): T {
    const handle = broadcastRecipient && event.identity?.recipientHandles?.[broadcastRecipient];
    const [tag] = event.text.split(/\s/u,1);
    const instruction = handle && tag?.toLocaleLowerCase() === `#${handle.toLocaleLowerCase()}`
      ? event.text.slice(tag.length).trimStart() : event.text;
    if (!enable.test(instruction) && !stop.test(instruction)) return save();
    return this.db.transaction(()=>{
      const result = save();
      this.operatorInstruction(event,instruction,broadcastRecipient);
      return result;
    }).immediate();
  }

  recordModeratorPublication<T>(event: CommunicationEvent, save: () => T): T {
    if (!resolve.test(event.text) && !close.test(event.text)) return save();
    return this.db.transaction(()=>{
      const result = save();
      this.moderatorResolution(event);
      return result;
    }).immediate();
  }

  /** Only the normal authenticated operator Send path calls this, in its intake transaction. */
  private operatorInstruction(event: CommunicationEvent, instruction: string, broadcastRecipient?: string): void {
    const moderator = event.intent === "user_dm" && event.audience.kind === "user_agent"
      ? event.audience.agentId : event.intent === "broadcast" ? broadcastRecipient : undefined;
    if (!moderator || event.sender.kind !== "user" || event.sender.userId !== "local-operator" ||
        !event.conversationId || event.attachments?.length || event.document) return;
    const {eventId:id,projectId,conversationId} = event;
    const off = stop.exec(instruction);
    if (off) {
      const previous = this.current(off[1]!,projectId,conversationId,moderator);
      if (previous) this.retire(previous,id);
      return;
    }
    const selected = enable.exec(instruction);
    if (!selected) return;
    const challengeList = selected[1]!, respondent = selected[2]!, assignment = selected[3]!;
    if (respondent === moderator || id === assignment) throw new Error("Select a separate respondent and the original assignment.");
    const challenges = [...new Set(challengeList.split(", "))];
    const plan: Followup = {id,project_id:projectId,conversation_id:conversationId,moderator_id:moderator,
      respondent_id:respondent,assignment_id:assignment,challenges_json:JSON.stringify(challenges),
      state:"watching",reminder_activation_id:null};
    const source = this.event(assignment,plan);
    if (!source || source.sender.kind !== "user" || source.sender.userId !== event.sender.userId ||
        (source.intent !== "broadcast" && (source.intent !== "user_dm" || source.audience.kind !== "user_agent" ||
          source.audience.agentId !== moderator)) ||
        !this.coordination.runtimeCommunicationForEvent(assignment,moderator)?.activations?.some(a=>a.agentId===moderator) ||
        this.coordination.communicationRecipientAgentIds(projectId,assignment).some(a=>a!==moderator) ||
        !this.allowed(plan)) throw new Error("The exact moderator and assignment scope are unavailable.");
    for (const challenge of challenges) {
      const message = this.event(challenge,plan,respondent);
      if (!message || message.sender.kind !== "agent" || message.intent !== "collaboration" ||
          !message.audience.agentIds.includes(respondent) || message.createdAt < source.createdAt ||
          !this.coordination.runtimeCommunicationForEvent(challenge,respondent)?.activations?.some(a=>a.agentId===respondent))
        throw new Error("The exact challenge delivery is unavailable in this assignment Chat.");
    }
    if (this.db.prepare(`SELECT 1 FROM moderator_followups
      WHERE state IN ('watching','reminded','report_due','reported','stopped','resolved') AND conversation_id=? AND id=?`)
      .get(conversationId,id)) return;
    const previous = this.current(assignment,projectId,conversationId,moderator);
    if (previous) this.retire(previous,id);
    this.db.prepare(`INSERT INTO moderator_followups
      (id,project_id,conversation_id,assignment_id,moderator_id,respondent_id,challenges_json,state)
      VALUES (?,?,?,?,?,?,?,'watching')`).run(id,projectId,conversationId,assignment,moderator,respondent,plan.challenges_json);
  }

  /** Called only with an authorized, canonical moderator publication. */
  private moderatorResolution(event: CommunicationEvent): void {
    if (event.sender.kind !== "agent" || !event.conversationId || event.intent !== "user_dm") return;
    const selected = resolve.exec(event.text) ?? close.exec(event.text);
    if (!selected) return;
    const plan = this.current(selected[2]!,event.projectId,event.conversationId,event.sender.agentId);
    if (!plan || !this.allowed(plan)) return;
    if (plan.id !== selected[1]) throw new Error("The follow-up instruction changed. Use the current operator instruction.");
    if (!selected[3]) {
      this.retire(plan,event.eventId);
      return;
    }
    const evidence = this.event(selected[3],plan,plan.respondent_id);
    if (!evidence || evidence.sender.kind !== "agent" || evidence.sender.agentId !== plan.respondent_id ||
        evidence.intent !== "collaboration" || !evidence.audience.agentIds.includes(plan.moderator_id) ||
        !(JSON.parse(plan.challenges_json) as string[]).every(challenge =>
          challenge !== evidence.eventId && (this.event(challenge,plan,plan.respondent_id)?.createdAt ?? event.createdAt) < evidence.createdAt)) {
      throw new Error("The moderator must link a later authored response addressed to them.");
    }
    this.retire(plan,event.eventId,evidence.eventId);
  }

  private delivered(plan: Followup, id: string, target?: string): boolean {
    const receipts = this.coordination.deliveryReceiptsForCommunication(plan.project_id,id)
      .filter(receipt=>!target || receipt.targetAgentId===target);
    return receipts.length > 0 && receipts.every(receipt => receipt.state === "processed" && receipt.providerAcknowledged &&
      !receipt.settingsTransitionHold && !receipt.contextRecoveryRequired && !receipt.contextRolloverHold &&
      !receipt.taskDecisionRepairHold);
  }

  private pendingModeratorReview(plan: Followup): boolean {
    const challenges = (JSON.parse(plan.challenges_json) as string[]).concat(`moderator-followup:${plan.id}`);
    return Boolean(this.db.prepare(`
      SELECT 1 FROM runtime_communication_activation_intake source
      JOIN scheduler_run_activations attached ON attached.activation_id=source.activation_id
      JOIN scheduler_runs run ON run.id=attached.run_id AND run.agent_id=?
      JOIN runtime_communications reply ON reply.project_id=run.project_id AND reply.created_at>=run.created_at
        AND reply.intent='collaboration' AND json_extract(reply.sender_json,'$.executionId')=run.id
      JOIN runtime_communication_activation_intake target ON target.communication_id=reply.id AND target.agent_id=?
      JOIN agent_activations a ON a.id=target.activation_id AND a.scope_key=run.scope_key
      WHERE source.communication_id IN (SELECT value FROM json_each(?)) AND run.scope_key=?
        AND a.state NOT IN ('consumed','cancelled') LIMIT 1`)
      .get(plan.respondent_id,plan.moderator_id,JSON.stringify(challenges),`conversation:${plan.conversation_id}`));
  }

  private uncertainPredecessor(plan: Followup): boolean {
    const previous = this.db.prepare(`SELECT old.*,a.state activationState
      FROM moderator_followups old JOIN agent_activations a ON a.id=old.reminder_activation_id
      WHERE old.state IN ('stopped','resolved') AND old.conversation_id=? AND old.assignment_id=?
        AND old.moderator_id=? AND old.respondent_id=? AND old.id<>?
        AND a.state IN ('attached','outcome_unknown','failed','retry_pending','cancelled')`)
      .all(plan.conversation_id,plan.assignment_id,plan.moderator_id,plan.respondent_id,plan.id) as Array<Followup & {activationState:string}>;
    const challenges = new Set(JSON.parse(plan.challenges_json) as string[]);
    return previous.some(old => (JSON.parse(old.challenges_json) as string[]).some(challenge=>challenges.has(challenge)) &&
      (old.activationState !== "cancelled" || this.coordination.deliveryReceiptsForCommunication(old.project_id,`moderator-followup:${old.id}`)
        .some(receipt=>receipt.providerAcknowledged || receipt.retryMayDuplicate)));
  }

  private scopeRevised(plan: Followup): boolean {
    const eventIds = [plan.id,plan.assignment_id,...JSON.parse(plan.challenges_json) as string[]];
    return eventIds.some(id=>this.coordination.deliveryReceiptsForCommunication(plan.project_id,id).some(receipt=>
      this.db.prepare(`SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='queued_message_revision'`)
        .get(receipt.activationId)));
  }

  private settled(plan: Followup, runId?: string): boolean {
    const scope = `conversation:${plan.conversation_id}`;
    if (this.db.prepare(`SELECT 1 FROM scheduler_runs WHERE scope_key=? AND agent_id IN (?,?)
        AND status IN ('leased','running') AND id<>? LIMIT 1`)
        .get(scope,plan.moderator_id,plan.respondent_id,runId ?? "") ||
        this.db.prepare(`SELECT 1 FROM agent_run_pauses WHERE agent_id IN (?,?)
          AND state IN ('paused','resume_requested') LIMIT 1`).get(plan.moderator_id,plan.respondent_id)) return false;
    return !this.uncertainPredecessor(plan) && !this.pendingModeratorReview(plan) && this.delivered(plan,plan.assignment_id,plan.moderator_id) && this.delivered(plan,plan.id,plan.moderator_id) &&
      (JSON.parse(plan.challenges_json) as string[]).every(challenge=>this.delivered(plan,challenge));
  }

  decisionPending(plan: Followup, workspace: Pick<WorkspaceStore,"listDecisions">): boolean {
    return workspace.listDecisions({projectId:plan.project_id,conversationId:plan.conversation_id,status:"pending"})
      .some(decision=>decision.agentId===plan.moderator_id || decision.agentId===plan.respondent_id);
  }

  requireCurrentRun(runId: string, workspace: Pick<WorkspaceStore,"listDecisions">): void {
    const rows = this.db.prepare(`SELECT followup.* FROM scheduler_run_activations attached
      JOIN agent_activations a ON a.id=attached.activation_id
      LEFT JOIN moderator_followups followup ON followup.state='reminded'
        AND followup.conversation_id=substr(a.scope_key,14)
        AND followup.id=json_extract(a.payload_json,'$.moderatorFollowupId')
        AND followup.reminder_activation_id=a.id
      WHERE attached.run_id=? AND json_type(a.payload_json,'$.moderatorFollowupId')='text'`).all(runId) as Followup[];
    if (!rows.length || rows.some(row=>!row.id || !this.allowed(row) || this.scopeRevised(row) || this.decisionPending(row,workspace) || !this.settled(row,runId))) {
      throw new Error("This moderator follow-up no longer has current assignment authority.");
    }
  }

  /** Called on committed Run settlement and startup, never from a timer. */
  reconcile(agentId: string | undefined, blocked: (plan: Followup) => boolean,
    report: (plan: Followup) => void): Array<{projectId:string;communicationEventId:string}> {
    const chat = agentId && (this.db.prepare("SELECT conversation_id FROM agents WHERE id=?").get(agentId) as
      {conversation_id?:string}|undefined)?.conversation_id;
    if (agentId && !chat) return [];
    const rows = (chat ? this.db.prepare(`SELECT * FROM moderator_followups WHERE
      state IN ('watching','reminded','report_due') AND conversation_id=? ORDER BY id`).all(chat) :
      this.db.prepare(`SELECT * FROM moderator_followups WHERE state IN ('watching','reminded','report_due') ORDER BY id`).all()) as Followup[];
    const committed: Array<{projectId:string;communicationEventId:string}> = [];
    for (const seed of rows) this.db.transaction(()=>{
      const plan = this.db.prepare("SELECT * FROM moderator_followups WHERE state=? AND conversation_id=? AND id=?")
        .get(seed.state,seed.conversation_id,seed.id) as Followup|undefined;
      if (!plan) return;
      if (!this.allowed(plan) || this.scopeRevised(plan)) {
        this.retire(plan,plan.id);
        return;
      }
      if (blocked(plan) || !this.settled(plan)) return;
      const id = `moderator-followup:${plan.id}`;
      if (plan.state === "watching") {
        const challenges = (JSON.parse(plan.challenges_json) as string[]).join(", ");
        const communication: CommunicationEvent = {
          eventId:id,schemaVersion:2,projectId:plan.project_id,conversationId:plan.conversation_id,
          sender:{kind:"system",component:"collaboration-supervision"},intent:"collaboration",
          audience:{kind:"agents",agentIds:[plan.respondent_id]},causationId:plan.id,correlationId:plan.assignment_id,
          text:`The operator asked the moderator to follow up once on ${challenges}. If you have a substantive answer or concession, send it to the moderator (${plan.moderator_id}) and cite the challenge. Do not start another round.`,
          createdAt:new Date().toISOString(),
        };
        const result = this.coordination.recordRuntimeCommunication({id,projectId:plan.project_id,
          sender:communication.sender,intent:communication.intent,audience:communication.audience,
          scopeKey:`conversation:${plan.conversation_id}`,payload:{communication,moderatorFollowupId:plan.id,dispatch:{text:communication.text,activeRunDelivery:"queue"}},
          activation:{agentId:plan.respondent_id,kind:"ordinary_message",priority:50,dispatchPolicy:"next_run",promptClass:"ordinary"},
          now:communication.createdAt});
        if (!result.activationId) throw new Error("The moderator follow-up did not get an activation.");
        this.db.prepare(`UPDATE moderator_followups SET state='reminded',reminder_activation_id=?
          WHERE state='watching' AND conversation_id=? AND id=?`).run(result.activationId,plan.conversation_id,plan.id);
        committed.push({projectId:plan.project_id,communicationEventId:id});
      } else if (plan.state === "reminded" && this.delivered(plan,id,plan.respondent_id)) {
        this.updateState(plan,"report_due");
      }
    }).immediate();
    for (const row of rows) {
      const due=this.db.prepare("SELECT * FROM moderator_followups WHERE state='report_due' AND conversation_id=? AND id=?")
        .get(row.conversation_id,row.id) as Followup|undefined;
      if (!due || !this.allowed(due) || blocked(due) || !this.settled(due)) continue;
      report(due);
      this.updateState(due,"reported");
    }
    return committed;
  }
}
