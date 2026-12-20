import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { stableJson, type AgentStore } from "@ponderosa/agents";
import type { RuntimeProcessIdentity } from "@ponderosa/core";
import type { AntigravityHeadlessCheckpoint } from "@ponderosa/engines";

export interface AntigravitySeal {
  agentId: string;
  workspace: string;
  workspaceIdentity: string;
  chatId: string;
  profileId: string;
  replyId: string;
  checkpoint: AntigravityHeadlessCheckpoint;
  nativeBacking: string;
}

type Run = { runId: string; fence: number };
type RunRow = { id: string; fencing_token: number; agent_id: string; project_id: string; scope_key: string;
  status: string; prompt_injection_state: string; provider_session_id: string | null };
type Scope = Pick<AntigravitySeal, "agentId" | "chatId" | "workspace" | "profileId">;
type Drain = Omit<AntigravitySeal, "nativeBacking">;
type Receipt = Drain & { nativeBacking?: string; run: Run; process: RuntimeProcessIdentity };

const kind = "antigravity-drained-checkpoint.v1";
const freshKind = "antigravity-drained-human-turn.v1";
const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const hold = () => new Error("Antigravity checkpoint is unverified. The prior context remains held.");

export function createAntigravityCheckpointStore(store: AgentStore) {
  const { sqlite } = store;
  const runById = (id: string) => sqlite.prepare("SELECT * FROM scheduler_runs WHERE id=?").get(id) as RunRow | undefined;
  const receiptById = (id: string, receiptKind = kind) => sqlite.prepare(
    "SELECT input_json, receipt_json, receipt_sha256 FROM host_lifecycle_commits WHERE kind=? AND identity=?",
  ).get(receiptKind, id) as { input_json: string; receipt_json: string; receipt_sha256: string } | undefined;
  const matchingScope = (run: RunRow, owner: Pick<AntigravitySeal, "agentId" | "chatId">) => {
    const agent = store.getAgent(owner.agentId);
    return agent && agent.id === run.agent_id && agent.conversationId === owner.chatId && agent.projectId === run.project_id;
  };

  const humanSource = (run: RunRow, owner: Pick<AntigravitySeal, "agentId" | "chatId">,
    inputMessageId: string, state: "attached" | "consumed") => {
    const sources = sqlite.prepare(`
        SELECT i.id, i.kind, i.prompt_class, i.state, i.payload_json, i.agent_id, i.project_id, i.scope_key,
          o.state AS reply_state, o.reply_authority_json, o.satisfied_communication_id
        FROM scheduler_run_activations a
        JOIN agent_activations i ON i.id=a.activation_id
        LEFT JOIN required_reply_obligations o ON o.run_id=a.run_id AND o.source_activation_id=i.id
          AND o.project_id=i.project_id AND o.agent_id=i.agent_id AND o.scope_key=i.scope_key
        WHERE a.run_id=? LIMIT 2
      `).all(run.id) as { id: string; kind: string; prompt_class: string; state: string;
        payload_json: string; agent_id: string; project_id: string; scope_key: string; reply_state: string | null; reply_authority_json: string | null; satisfied_communication_id: string | null }[];
    const source = sources[0];
    if (sources.length !== 1 || !source || source.prompt_class !== "human" || source.state !== state ||
        source.agent_id !== owner.agentId || source.project_id !== run.project_id || source.scope_key !== run.scope_key) return;
    const input = store.getCommunicationEvent(run.project_id, inputMessageId);
    const payload = JSON.parse(source.payload_json);
    const dispatchId = `dispatch:${inputMessageId}:${owner.agentId}`;
    const intake = sqlite.prepare(`
      SELECT intake.communication_id FROM runtime_communication_activation_intake intake
      JOIN activation_sources lineage ON lineage.activation_id=intake.activation_id
        AND lineage.source_kind='communication' AND lineage.source_id=intake.communication_id
      WHERE intake.communication_id IN (?,?) AND intake.agent_id=? AND intake.activation_id=? LIMIT 2
    `).all(inputMessageId, dispatchId, owner.agentId, source.id) as { communication_id: string }[];
    if (intake.length !== 1 || (intake[0]?.communication_id === dispatchId &&
        (source.kind !== "human_message" || payload.dispatch?.communicationEventId !== inputMessageId)) ||
        input?.sender.kind !== "user" || input.sender.userId !== "local-operator" ||
        input.conversationId !== owner.chatId || payload.dispatch?.voiceReply ||
        payload.communication?.eventId !== inputMessageId || payload.communication.text !== input.text ||
        payload.communication.intent !== input.intent || stableJson(payload.communication.sender) !== stableJson(input.sender) ||
        stableJson(payload.communication.audience) !== stableJson(input.audience)) return;
    const opening = source.kind === "managed_agent_opening" && inputMessageId === `agent-opening:${owner.agentId}`;
    if (input.intent === "broadcast" && input.audience.kind === "organization" &&
        input.audience.organizationId === run.project_id && (opening || source.kind === "human_message")) {
      return { source, opening, intent: "broadcast" };
    }
    if (source.kind === "human_message" && input.intent === "user_dm" &&
        ((input.audience.kind === "user_agent" && input.audience.agentId === owner.agentId) ||
          (input.audience.kind === "user_agents" && input.audience.agentIds.includes(owner.agentId)))) {
      return { source, opening: false, intent: "direct_to_user" };
    }
  };

  function completedTurn(prior: RunRow, owner: Scope, seal: Drain) {
    const packet = store.getProviderInput(prior.id);
    const resolved = humanSource(prior, owner, seal.checkpoint.inputMessageId, "consumed");
    const reply = store.getCommunicationEvent(prior.project_id, seal.replyId);
    const injection = sqlite.prepare("SELECT kind,state,activation_ids_json FROM scheduler_prompt_injections WHERE run_id=? LIMIT 2")
      .all(prior.id) as { kind: string; state: string; activation_ids_json: string }[];
    const manifest = packet?.sourceManifest;
    if (!resolved || packet?.schedulerRunId !== prior.id || manifest?.schemaVersion !== 3 ||
        manifest.normalRuntimeContract?.cwd !== owner.workspace || manifest.activationIds.length !== 1 ||
        manifest.activationIds[0] !== resolved.source.id || !manifest.communicationEventIds.includes(seal.checkpoint.inputMessageId) ||
        reply?.sender.kind !== "agent" || reply.sender.agentId !== owner.agentId ||
        reply.sender.executionId !== prior.id || reply.conversationId !== owner.chatId ||
        injection.length !== 1 || injection[0]?.kind !== "turn" || injection[0].state !== "acknowledged" ||
        injection[0].activation_ids_json !== JSON.stringify([resolved.source.id])) throw hold();
    const { source } = resolved;
    const defaultReply = resolved.intent === "broadcast"
      ? reply.intent === "broadcast" && reply.audience.kind === "organization" &&
        reply.audience.organizationId === prior.project_id
      : reply.intent === "user_dm" && reply.audience.kind === "user_agent" &&
        reply.audience.agentId === owner.agentId && reply.audience.userId === "local-operator";
    if (!defaultReply) throw hold();
    if ((!resolved.opening || source.reply_state !== null) &&
        (source.reply_state !== "satisfied" || source.satisfied_communication_id !== seal.replyId ||
         source.reply_authority_json !== stableJson({ intent: resolved.intent }))) throw hold();
    const input = store.getCommunicationEvent(prior.project_id, seal.checkpoint.inputMessageId)!;
    return [input, reply] as const;
  }

  function currentRun(run: Run, owner: Scope) {
    const current = runById(run.runId);
    if (!current || current.fencing_token !== run.fence || !matchingScope(current, owner) ||
        !["leased", "running"].includes(current.status)) throw hold();
    return current;
  }

  function plainText(event: ReturnType<AgentStore["getCommunicationEvent"]>) {
    return Boolean(event?.text.trim() && !event.attachments?.length && !event.artifactIds?.length &&
      !event.document && !store.getLatestCommunicationRevision(event.projectId, event.eventId));
  }

  return {
    assertSubmission(run: Run, owner: Pick<AntigravitySeal, "agentId" | "chatId" | "workspace">,
      inputMessageId: string, content: string, beforeJournal = false) {
      const refuse = () => new Error("Antigravity requires one current human input and its persisted default reply obligation.");
      const current = runById(run.runId);
      if (!current || current.fencing_token !== run.fence || current.status !== "running" ||
          current.prompt_injection_state !== (beforeJournal ? "not_injected" : "injecting") || !matchingScope(current, owner)) throw refuse();
      const resolved = humanSource(current, owner, inputMessageId, "attached");
      if (!resolved) throw refuse();
      const { source } = resolved;
      const packet = store.getProviderInput(run.runId, true);
      const manifest = packet?.sourceManifest;
      const injection = sqlite.prepare(`
        SELECT kind, state, activation_ids_json, exact_prompt, prompt_hash, submitted_at
        FROM scheduler_prompt_injections WHERE run_id=? LIMIT 2
      `).all(run.runId) as { kind: string; state: string; activation_ids_json: string;
        exact_prompt: string; prompt_hash: string; submitted_at: string | null }[];
      if (injection.length !== 1 || injection[0]?.kind !== "turn" ||
          injection[0].state !== (beforeJournal ? "pending" : "submitted") ||
          (beforeJournal && injection[0].submitted_at !== null) || injection[0].activation_ids_json !== JSON.stringify([source.id]) ||
          typeof injection[0].exact_prompt !== "string" || hash(injection[0].exact_prompt) !== injection[0].prompt_hash ||
          packet?.schedulerRunId !== run.runId || packet.exactPrompt !== content || packet.promptHash !== hash(content) ||
          manifest?.schemaVersion !== 3 || manifest.conversationId !== owner.chatId ||
          manifest.schedulerPromptHash !== injection[0].prompt_hash ||
          manifest.normalRuntimeContract?.cwd !== owner.workspace || manifest.activationIds.length !== 1 ||
          manifest.activationIds[0] !== source.id || !manifest.communicationEventIds.includes(inputMessageId)) throw refuse();

      if ((!resolved.opening || source.reply_state !== null) &&
          (source.reply_state !== "pending" || source.reply_authority_json !== stableJson({ intent: resolved.intent }))) throw refuse();
    },

    canonicalHistory(run: Run, owner: Scope, inputId: string) {
      return sqlite.transaction(() => {
        const current = currentRun(run, owner);
        const source = humanSource(current, owner, inputId, "attached");
        if (!source || (!source.opening && source.intent !== "direct_to_user") ||
            !plainText(store.getCommunicationEvent(current.project_id, inputId))) throw hold();
        if (sqlite.prepare(`SELECT 1 FROM scheduler_runs WHERE agent_id=? AND id<>?
          AND (fencing_token>=? OR status<>'completed' OR prompt_injection_state<>'injected') LIMIT 1`)
          .get(owner.agentId, run.runId, run.fence)) throw hold();
        if (sqlite.prepare(`SELECT 1 FROM agent_activations WHERE agent_id=?
          AND state='outcome_unknown' LIMIT 1`).get(owner.agentId)) throw hold();
        if (sqlite.prepare(`SELECT 1 FROM provider_operation_outbox operation
          JOIN scheduler_runs original ON original.id=operation.run_id
          WHERE original.agent_id=? AND original.id<>? AND operation.state<>'completed' LIMIT 1`)
          .get(owner.agentId, run.runId)) throw hold();
        if (sqlite.prepare(`SELECT 1 FROM provider_process_authority WHERE agent_id=?
          AND run_id IS NOT ? LIMIT 1`).get(owner.agentId, run.runId)) throw hold();
        const workspace = lstatSync(owner.workspace);
        if (!workspace.isDirectory() || workspace.uid !== process.getuid?.() || (workspace.mode & 0o022) !== 0) throw hold();
        const identity = `${workspace.dev}:${workspace.ino}`;
        const prior = sqlite.prepare(`SELECT * FROM scheduler_runs WHERE agent_id=? AND id<>?
          ORDER BY fencing_token DESC LIMIT 32`).all(owner.agentId, run.runId) as RunRow[];
        if (store.resumeSessionId(owner.agentId) !== (prior[0]?.provider_session_id ?? undefined)) throw hold();
        return prior.reverse().flatMap(row => {
          const receipt = receiptById(row.id, freshKind);
          if (!receipt || receipt.input_json !== receipt.receipt_json ||
              receipt.receipt_sha256 !== hash(receipt.receipt_json)) throw hold();
          const seal = JSON.parse(receipt.receipt_json) as Receipt;
          if (seal.run.runId !== row.id || seal.run.fence !== row.fencing_token ||
              seal.agentId !== owner.agentId || seal.chatId !== owner.chatId || seal.profileId !== owner.profileId ||
              seal.workspace !== owner.workspace || seal.workspaceIdentity !== identity || row.project_id !== current.project_id || row.scope_key !== current.scope_key ||
              seal.checkpoint.sessionId !== row.provider_session_id || seal.checkpoint.completedTurns !== 1 ||
              seal.checkpoint.inputStep !== 0) throw hold();
          const events = completedTurn(row, owner, seal);
          if (!events.every(plainText)) throw hold();
          return events;
        });
      })();
    },

    assertFreshConversation(run: Run, sessionId: string) {
      if (sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id<>? AND provider_session_id=? LIMIT 1")
        .get(run.runId, sessionId)) throw hold();
    },

    // Only the staged transport's verified clean process drain calls this.
    // Scheduler completion and canonical ownership are checked on read.
    recordDrain(run: Run, seal: Drain & { nativeBacking?: string }, process: RuntimeProcessIdentity | undefined) {
      if (!process?.birthMarker || (seal.nativeBacking !== undefined && !/^[a-f0-9]{64}$/.test(seal.nativeBacking))) throw hold();
      const receiptKind = seal.nativeBacking === undefined ? freshKind : kind;
      sqlite.transaction(() => {
        const row = runById(run.runId);
        if (!row || row.fencing_token !== run.fence || !matchingScope(row, seal)) throw hold();
        const registration = sqlite.prepare(`
          SELECT 1 FROM host_lifecycle_commits
          WHERE kind='provider-process-registration'
            AND json_extract(receipt_json,'$.runId')=? AND json_extract(receipt_json,'$.runFence')=?
            AND json_extract(receipt_json,'$.agentId')=? AND json_extract(receipt_json,'$.projectId')=?
            AND json_extract(receipt_json,'$.conversationId')=?
            AND json_extract(receipt_json,'$.process.identity.pid')=?
            AND json_extract(receipt_json,'$.process.identity.pgid')=?
            AND json_extract(receipt_json,'$.process.identity.birthMarker')=? LIMIT 1
        `).get(row.id, run.fence, row.agent_id, row.project_id, seal.chatId, process.pid, process.pgid, process.birthMarker);
        if (!registration) throw hold();
        const bytes = stableJson({ ...seal, run, process } satisfies Receipt);
        const prior = receiptById(run.runId, receiptKind);
        if (prior) {
          if (prior.input_json !== bytes || prior.receipt_json !== bytes || prior.receipt_sha256 !== hash(bytes)) throw hold();
        } else {
          sqlite.prepare("INSERT INTO host_lifecycle_commits(kind,identity,input_json,receipt_json,receipt_sha256) VALUES(?,?,?,?,?)")
            .run(receiptKind, run.runId, bytes, bytes, hash(bytes));
        }
      }).immediate();
    },

    restore(run: Run, owner: Pick<AntigravitySeal, "agentId" | "chatId" | "workspace" | "profileId">, resumeId?: string) {
      return sqlite.transaction((): AntigravitySeal | undefined => {
        const current = runById(run.runId);
        if (!current || current.fencing_token !== run.fence || !matchingScope(current, owner) ||
            !["leased", "running"].includes(current.status)) throw hold();
        // A newer Run may have advanced the native transcript without a seal.
        const prior = sqlite.prepare(`
          SELECT * FROM scheduler_runs WHERE agent_id=? AND id<>? ORDER BY fencing_token DESC LIMIT 1
        `).get(owner.agentId, run.runId) as RunRow | undefined;
        if (!prior && resumeId === undefined) return undefined;
        if (!prior || !resumeId || prior.fencing_token >= run.fence || prior.status !== "completed" ||
            prior.prompt_injection_state !== "injected" || prior.provider_session_id !== resumeId ||
            prior.project_id !== current.project_id || prior.scope_key !== current.scope_key ||
            store.resumeSessionId(owner.agentId) !== resumeId) throw hold();
        const row = receiptById(prior.id);
        if (!row || row.input_json !== row.receipt_json || row.receipt_sha256 !== hash(row.receipt_json)) throw hold();
        const seal = JSON.parse(row.receipt_json) as Receipt;
        if (seal.run.runId !== prior.id || seal.run.fence !== prior.fencing_token || seal.agentId !== owner.agentId ||
            seal.chatId !== owner.chatId || seal.workspace !== owner.workspace || seal.profileId !== owner.profileId ||
            seal.checkpoint.sessionId !== resumeId || !seal.nativeBacking || !/^[a-f0-9]{64}$/.test(seal.nativeBacking)) throw hold();

        completedTurn(prior, owner, seal);
        return { ...seal, nativeBacking: seal.nativeBacking };
      })();
    },
  };
}
