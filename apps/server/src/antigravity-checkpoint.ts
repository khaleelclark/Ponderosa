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
type Receipt = AntigravitySeal & { run: Run; process: RuntimeProcessIdentity };

const kind = "antigravity-drained-checkpoint.v1";
const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const hold = () => new Error("Antigravity checkpoint is unverified. The prior context remains held.");

export function createAntigravityCheckpointStore(store: AgentStore) {
  const { sqlite } = store;
  const runById = (id: string) => sqlite.prepare("SELECT * FROM scheduler_runs WHERE id=?").get(id) as RunRow | undefined;
  const receiptById = (id: string) => sqlite.prepare(
    "SELECT input_json, receipt_json, receipt_sha256 FROM host_lifecycle_commits WHERE kind=? AND identity=?",
  ).get(kind, id) as { input_json: string; receipt_json: string; receipt_sha256: string } | undefined;
  const matchingScope = (run: RunRow, owner: Pick<AntigravitySeal, "agentId" | "chatId">) => {
    const agent = store.getAgent(owner.agentId);
    return agent && agent.id === run.agent_id && agent.conversationId === owner.chatId && agent.projectId === run.project_id;
  };

  return {
    assertSubmission(run: Run, owner: Pick<AntigravitySeal, "agentId" | "chatId" | "workspace">,
      inputMessageId: string, content: string) {
      const refuse = () => new Error("Antigravity requires one current human input and its persisted default reply obligation.");
      const current = runById(run.runId);
      if (!current || current.fencing_token !== run.fence || current.status !== "running" ||
          current.prompt_injection_state !== "injecting" || !matchingScope(current, owner)) throw refuse();
      const sources = sqlite.prepare(`
        SELECT i.id, i.kind, i.prompt_class, i.state, i.payload_json, i.agent_id, i.project_id, i.scope_key,
          o.state AS reply_state, o.reply_authority_json
        FROM scheduler_run_activations a
        JOIN agent_activations i ON i.id=a.activation_id
        LEFT JOIN required_reply_obligations o ON o.run_id=a.run_id AND o.source_activation_id=i.id
          AND o.project_id=i.project_id AND o.agent_id=i.agent_id AND o.scope_key=i.scope_key
        WHERE a.run_id=? LIMIT 2
      `).all(run.runId) as { id: string; kind: string; prompt_class: string; state: string;
        payload_json: string; agent_id: string; project_id: string; scope_key: string; reply_state: string | null; reply_authority_json: string | null }[];
      const source = sources[0];
      const packet = store.getProviderInput(run.runId, true);
      const manifest = packet?.sourceManifest;
      const injection = sqlite.prepare(`
        SELECT kind, state, activation_ids_json, exact_prompt, prompt_hash
        FROM scheduler_prompt_injections WHERE run_id=? LIMIT 2
      `).all(run.runId) as { kind: string; state: string; activation_ids_json: string;
        exact_prompt: string; prompt_hash: string }[];
      if (sources.length !== 1 || !source || source.prompt_class !== "human" || source.state !== "attached" ||
          source.agent_id !== owner.agentId || source.project_id !== current.project_id || source.scope_key !== current.scope_key ||
          source.reply_state !== "pending" || injection.length !== 1 || injection[0]?.kind !== "turn" ||
          injection[0].state !== "submitted" || injection[0].activation_ids_json !== JSON.stringify([source.id]) ||
          typeof injection[0].exact_prompt !== "string" || hash(injection[0].exact_prompt) !== injection[0].prompt_hash ||
          packet?.schedulerRunId !== run.runId || packet.exactPrompt !== content || packet.promptHash !== hash(content) ||
          manifest?.schemaVersion !== 3 || manifest.conversationId !== owner.chatId ||
          manifest.schedulerPromptHash !== injection[0].prompt_hash ||
          manifest.normalRuntimeContract?.cwd !== owner.workspace || manifest.activationIds.length !== 1 ||
          manifest.activationIds[0] !== source.id || !manifest.communicationEventIds.includes(inputMessageId)) throw refuse();

      const input = store.getCommunicationEvent(current.project_id, inputMessageId);
      const payload = JSON.parse(source.payload_json);
      const origin = sqlite.prepare("SELECT source_kind, source_id FROM activation_sources WHERE activation_id=? LIMIT 2")
        .all(source.id) as { source_kind: string; source_id: string }[];
      if (input?.sender.kind !== "user" || input.conversationId !== owner.chatId || payload.dispatch?.voiceReply ||
          origin.length !== 1 || origin[0]?.source_kind !== "communication" || origin[0].source_id !== inputMessageId ||
          payload.communication?.eventId !== inputMessageId || payload.communication.text !== input.text ||
          payload.communication.intent !== input.intent || stableJson(payload.communication.sender) !== stableJson(input.sender) ||
          stableJson(payload.communication.audience) !== stableJson(input.audience)) throw refuse();
      const broadcast = input.intent === "broadcast" && input.audience.kind === "organization" &&
        (source.kind === "human_message" || (source.kind === "managed_agent_opening" && inputMessageId === `agent-opening:${owner.agentId}`));
      const addressed = source.kind === "human_message" && input.intent === "user_dm" &&
        ((input.audience.kind === "user_agent" && input.audience.agentId === owner.agentId) ||
          (input.audience.kind === "user_agents" && input.audience.agentIds.includes(owner.agentId)));
      if ((!broadcast && !addressed) || source.reply_authority_json !== stableJson({
        intent: broadcast ? "broadcast" : "direct_to_user",
      })) throw refuse();
    },

    // Only the staged transport's verified clean process drain calls this.
    // Scheduler completion and canonical ownership are checked on read.
    recordDrain(run: Run, seal: AntigravitySeal, process: RuntimeProcessIdentity | undefined) {
      if (!process?.birthMarker || !/^[a-f0-9]{64}$/.test(seal.nativeBacking)) throw hold();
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
        const prior = receiptById(run.runId);
        if (prior) {
          if (prior.input_json !== bytes || prior.receipt_json !== bytes || prior.receipt_sha256 !== hash(bytes)) throw hold();
        } else {
          sqlite.prepare("INSERT INTO host_lifecycle_commits(kind,identity,input_json,receipt_json,receipt_sha256) VALUES(?,?,?,?,?)")
            .run(kind, run.runId, bytes, bytes, hash(bytes));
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
            seal.checkpoint.sessionId !== resumeId || !/^[a-f0-9]{64}$/.test(seal.nativeBacking)) throw hold();

        const packet = store.getProviderInput(prior.id);
        const source = sqlite.prepare(`
          SELECT 1 FROM scheduler_run_activations a JOIN agent_activations i ON i.id=a.activation_id
          WHERE a.run_id=? AND i.agent_id=? AND i.project_id=? AND i.scope_key=?
            AND i.state='consumed' AND json_extract(i.payload_json,'$.communication.eventId')=? LIMIT 1
        `).get(prior.id, owner.agentId, prior.project_id, prior.scope_key, seal.checkpoint.inputMessageId);
        const input = store.getCommunicationEvent(prior.project_id, seal.checkpoint.inputMessageId);
        const reply = store.getCommunicationEvent(prior.project_id, seal.replyId);
        const obligation = sqlite.prepare(`
          SELECT 1 FROM required_reply_obligations WHERE run_id=? AND agent_id=? AND scope_key=?
            AND state='satisfied' AND satisfied_communication_id=? LIMIT 1
        `).get(prior.id, owner.agentId, prior.scope_key, seal.replyId);
        const injection = sqlite.prepare("SELECT kind,state FROM scheduler_prompt_injections WHERE run_id=? LIMIT 2")
          .all(prior.id) as { kind: string; state: string }[];
        if (!packet || packet.schedulerRunId !== prior.id || !source ||
            packet.sourceManifest.schemaVersion !== 3 || packet.sourceManifest.normalRuntimeContract?.cwd !== owner.workspace ||
            !packet.sourceManifest.communicationEventIds.includes(seal.checkpoint.inputMessageId) ||
            input?.sender.kind !== "user" || input.conversationId !== owner.chatId ||
            reply?.sender.kind !== "agent" || reply.sender.agentId !== owner.agentId ||
            reply.sender.executionId !== prior.id || reply.conversationId !== owner.chatId ||
            !obligation || injection.length !== 1 || injection[0]?.kind !== "turn" || injection[0]?.state !== "acknowledged") throw hold();
        return seal;
      })();
    },
  };
}
