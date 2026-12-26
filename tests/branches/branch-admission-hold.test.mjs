import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore, BranchStore, configureBranchAdmissionHold, CoordinationV3Store, WorkspaceStore } from "@ponderosa/agents";
import { fixture, fixtureTestOptions, until } from "../shared/fixture.mjs";

const base = "/api/branches/engine";
const variable = "PONDEROSA_BRANCH_ADMISSION_HOLD";

function owner(store, root, branchId, title) {
  const project = store.createProject({ label: title, hostPath: root, defaultEngine: "codex", chatOwned: true, branchId });
  return store.createAgent(project.id, { title, engine: "codex", conversationId: project.lastConversationId });
}

test("configured Branch stays held while global resume leases other Branch work, including after restart", fixtureTestOptions, async t => {
  const root = await mkdtemp(join(tmpdir(), "branch-admission-"));
  const dataDir = join(root, "data");
  let store = new AgentStore(dataDir), app;
  const previous = process.env[variable];
  t.after(async () => {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
    if (app) await app.dispose();
    else await rm(root, { recursive: true, force: true });
  });

  const branches = new BranchStore(store.sqlite, new CoordinationV3Store(store.sqlite));
  const config = { scheduleKind: "interval", everyMs: 60_000, startsAt: new Date().toISOString() };
  const hold = branches.deploy({
    chatId: "", idempotencyKey: "workflow",
    definition: {
      schema: "ponderosa.branch.v1", name: "Held Branch", trigger: { kind: "schedule", configRef: "source" },
      entry: "gate", steps: [{ id: "gate", kind: "human_gate", prompt: "Review the exact proposal", editable: true }],
      edges: [], controls: [], policy: { maxConcurrentExecutions: 3, failure: { action: "stop" } },
    },
    bindings: { agents: {}, directories: {}, triggers: { source: { enabled: true, sourceConfig: config } } },
  }, new Date().toISOString(), { sourceConfig: config, nextFireAt: config.startsAt });
  const parked = branches.accept(hold.id, "parked", "Existing proposal");
  branches.advance();
  const gate = branches.detail(parked.id).gates[0];
  const queued = branches.accept(hold.id, "queued", "Existing queued workflow");
  const other = branches.create("Independent Branch", "other");
  const held = owner(store, root, hold.id, "Held Agent");
  const free = owner(store, root, other.id, "Free Agent");
  const workspace = new WorkspaceStore(dataDir);
  const decision = workspace.createDecision({
    projectId: held.projectId, conversationId: held.conversationId, agentId: held.id, runId: "fixture-run",
    mode: "approval", question: "Retain this Decision", options: [{ id: "ok", label: "Approve" }],
    allowOther: false, blocking: true, idempotencyKey: "held-decision",
  });
  await branches.unitSaver.drain();
  workspace.close();
  store.close();

  process.env[variable] = hold.id;
  app = await fixture({ suppliedRoot: root, startDrained: true,
    storeFactory: path => (store = new AgentStore(path)) });
  const send = (agent, text, opts) => app.api("POST", `${base}/agents/${agent.id}/messages`, {
    text, idempotencyKey: randomUUID(), sourceConversationId: agent.conversationId, ...opts,
  }).then(app.ok);
  const resume = async () => assert.equal(app.ok(await app.api("POST", "/api/deployment/resume")).leasingRuns, true);
  const activationState = id => store.sqlite.prepare("SELECT state FROM agent_activations WHERE id=?").get(id)?.state;
  const activations = id => store.sqlite.prepare("SELECT id,state,payload_json FROM agent_activations WHERE agent_id=? ORDER BY rowid").all(id);
  const heldRunCount = id => store.sqlite.prepare("SELECT count(*) n FROM scheduler_runs WHERE agent_id=?").get(id).n;
  const verifyPreserved = () => {
    const current = new BranchStore(store.sqlite, new CoordinationV3Store(store.sqlite));
    assert.equal(current.execution(queued.id).state, "queued");
    assert.deepEqual(current.detail(parked.id).gates[0], gate);
    assert.equal(current.triggers.getTriggerDefinition(hold.triggerId).nextFireAt, config.startsAt);
    assert.ok(!current.triggers.listDueScheduleTriggers().some(row => row.id === hold.triggerId));
  };

  await send(held, "Retain this exact ordinary input");
  const before = activations(held.id);
  assert.equal(before.length, 1);
  assert.equal(before[0].state, "pending");
  await send(free, "Run the unrelated input");
  await resume();
  await until(() => app.turns.some(turn => turn.agentId === free.id), "unrelated provider turn");
  await app.settled(free.id, [], base);
  assert.deepEqual(activations(held.id), before);
  assert.equal(heldRunCount(held.id), 0);
  const manual = await app.api("POST", `/api/branches/${hold.id}/executions`, {
    occurrenceKey: "new-manual", input: "No new workflow while held",
  });
  assert.equal(manual.status, 400);
  assert.match(manual.body.error, /admission is held/);
  assert.equal((await app.api("POST", `${base}/agents/${held.id}/provider-commands`, { name: "status" })).status, 409);
  const saved = app.ok(await app.api("GET", `${base}/decisions?id=${decision.id}`))[0];
  assert.equal(saved.status, "pending");
  assert.equal(saved.question, decision.question);
  verifyPreserved();

  await app.reopen();
  const newOwner = owner(store, root, hold.id, "Newly owned Chat");
  await send(newOwner, "New Chat remains held");
  const next = activations(newOwner.id)[0];
  assert.equal(next.state, "pending");
  await resume();
  await send(free, "Unrelated input after restart");
  await until(() => app.turns.filter(turn => turn.agentId === free.id).length === 2, "second unrelated provider turn");
  assert.equal(heldRunCount(held.id) + heldRunCount(newOwner.id), 0);
  assert.equal(activationState(next.id), "pending");
  assert.deepEqual(activations(held.id), before);
  verifyPreserved();
  assert.ok(app.turns.every(turn => turn.agentId === free.id));

  await app.settled(free.id, [], base);
  delete process.env[variable];
  await app.reopen();
  await resume();
  await until(() => app.turns.some(turn => turn.agentId === held.id) && app.turns.some(turn => turn.agentId === newOwner.id), "original held inputs after removing the hold");
  assert.equal(app.turns.filter(turn => turn.agentId === held.id).length, 1);
  assert.equal(app.turns.filter(turn => turn.agentId === newOwner.id).length, 1);
  await app.settled(held.id, [], base);
  await app.settled(newOwner.id, [], base);
});

test("shared Run and steering authorities disallow the held owner without changing pending state", async t => {
  const root = await mkdtemp(join(tmpdir(), "branch-admission-lease-"));
  const store = new AgentStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const coordination = new CoordinationV3Store(store.sqlite);
  const branches = new BranchStore(store.sqlite, coordination);
  const branch = branches.create("Exact owner", "owner");
  const held = owner(store, root, branch.id, "Agent");
  const retryOwner = owner(store, root, branch.id, "Retry Agent");
  const retry = coordination.enqueueMessageActivation({
    agentId: retryOwner.id, projectId: retryOwner.projectId, scopeKey: `conversation:${retryOwner.conversationId}`,
    kind: "ordinary", messageId: randomUUID(), promptClass: "human", payload: { text: "Retain this retry" },
  });
  const first = coordination.leaseNextRun({ workerId: "fixture-lease" });
  assert.ok(first);
  assert.equal(coordination.failRun({ ...first, workerId: "fixture-lease", sameRunResumable: false, retryDelayMs: 0 }), "retry");
  const before = coordination.activation(retry, retryOwner.projectId);
  assert.equal(before.state, "retry_pending");
  const queue = (text, opts = {}) => coordination.enqueueMessageActivation({
    agentId: held.id, projectId: held.projectId, scopeKey: `conversation:${held.conversationId}`,
    kind: "ordinary", messageId: randomUUID(), promptClass: "human", payload: { text }, ...opts,
  });

  queue("Preexisting owned Run");
  const running = coordination.leaseNextRun({ workerId: "fixture-lease", excludedAgentIds: [retryOwner.id] });
  assert.ok(running);
  coordination.markRunStarted(running.runId, running.fencingToken);
  coordination.preparePromptInjection({ ...running, prompt: "Preexisting owned Run" });
  coordination.markPromptSubmitted(running);
  coordination.acknowledgePromptInjection(running);
  const steer = queue("Steer only after release", { dispatchPolicy: "steer_or_run" });
  assert.throws(() => configureBranchAdmissionHold(store.sqlite, randomUUID()), /existing Branch ID/);
  configureBranchAdmissionHold(store.sqlite, branch.id);
  const now = store.sqlite.prepare("SELECT available_at FROM agent_activations WHERE id=?").get(retry).available_at;
  assert.equal(coordination.leaseNextRun({ workerId: "fixture-lease", now }), undefined);
  assert.deepEqual(coordination.activation(retry, retryOwner.projectId), before);
  assert.equal(coordination.leaseNextSteering({ workerId: "fixture-lease" }), undefined);
  assert.equal(coordination.activation(steer, held.projectId).state, "pending");
  configureBranchAdmissionHold(store.sqlite, undefined);
  assert.ok(coordination.leaseNextSteering({ workerId: "fixture-lease" }), "steering can lease after hold removal");
  assert.equal(coordination.leaseNextRun({ workerId: "fixture-lease", now })?.agentId, retryOwner.id);
});
