import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentStore, BranchStore, CoordinationV3Store, WorkspaceStore } from "@ponderosa/agents";
import { createServer } from "../../apps/server/dist/app.js";

for (const fixture of [false, true]) test(`app approval uses one revision-conditional commit (${fixture ? "isolated" : "ordinary"} authority)`, { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "branches-app-decision-"));
  const dataDir = join(root, "engine");
  let store = new AgentStore(dataDir);
  const workspace = new WorkspaceStore(dataDir);
  const branches = new BranchStore(store.sqlite, new CoordinationV3Store(store.sqlite));
  const branch = branches.create("Test application Branch", "app-branch");
  const project = store.createProject({ label: "Test app conversation", hostPath: root,
    defaultEngine: "codex", chatOwned: true, branchId: branch.id });
  const chatId = project.lastConversationId;
  const agent = store.createAgent(project.id, { title: "Test reviewer", engine: "codex", conversationId: chatId });
  const owner = { branchId: branch.id, projectId: project.id, chatId, agentId: agent.id };
  const optionId = "accept-packet";
  const seeds = ["old revision", "live revision", "delayed revision", "next revision", "unknown binding"];
  const [old, live, delayed, next, unknown] = seeds.map(question => workspace.createDecision({
    projectId: project.id, agentId: agent.id, conversationId: chatId, runId: "review-run", mode: "approval", question,
    options: [{ id: optionId, label: "Approve" }], allowOther: true, blocking: true, idempotencyKey: question,
  }));
  const notice = workspace.createNotification({ ...owner, conversationId: chatId,
    kind: "decision", category: "decision", severity: "attention", title: "App approval", body: old.question,
    action: { kind: "open_decision", targetId: old.id }, decision: old,
  });

  const fixtures = new DatabaseSync(join(root, "approval-owner.sqlite"));
  fixtures.exec(`CREATE TABLE packets (id TEXT PRIMARY KEY, revision INTEGER, hash TEXT, receipt TEXT);
    CREATE TABLE current (id TEXT PRIMARY KEY); CREATE TABLE effects (id TEXT PRIMARY KEY)`);
  for (const [index, row] of [old, live, delayed, next].entries()) {
    fixtures.prepare("INSERT INTO packets VALUES (?, ?, ?, NULL)").run(row.id, index + 1, String(index + 1).repeat(64));
  }
  fixtures.prepare("INSERT INTO current VALUES (?)").run(old.id);
  const currentId = () => fixtures.prepare("SELECT id FROM current").get().id;
  const advance = (row) => fixtures.prepare("UPDATE current SET id=?").run(row.id);
  function commit(input) {
    // One atomic compare/update and its durable result. The effects table stands in for a harmless local job.
    fixtures.exec("BEGIN IMMEDIATE");
    try {
      if (input.optionId === optionId && currentId() === input.decisionId) {
        const update = fixtures.prepare("UPDATE packets SET receipt=? WHERE id=? AND revision=? AND hash=? AND receipt IS NULL")
          .run("receipt-" + input.decisionId, input.decisionId, input.revision, input.reviewHash);
        if (update.changes) fixtures.prepare("INSERT INTO effects VALUES (?)").run(input.decisionId);
      }
      fixtures.exec("COMMIT");
    } catch (error) {
      fixtures.exec("ROLLBACK");
      throw error;
    }
  }
  let held, outage = false, foreign = false, drop = false, approvalCalls = 0;
  const peer = createHttpServer(async (request, response) => {
    const url = new URL(request.url, "http://fixture");
    const result = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (url.pathname !== "/internal/branches/approval" || request.headers.authorization !== "Bearer loopback-fixture") return result(403, {});
    if (outage) return result(503, {});
    const chunks = [];
    for await (const bytes of request) chunks.push(bytes);
    const isPost = request.method === "POST";
    const input = isPost ? JSON.parse(Buffer.concat(chunks).toString()) : Object.fromEntries(url.searchParams);
    if (Object.entries(owner).some(([key, value]) => input[key] !== value)) return result(404, {});
    const row = fixtures.prepare("SELECT * FROM packets WHERE id=?").get(input.decisionId);
    if (!row) return result(404, {});
    if (isPost) {
      approvalCalls++;
      if (held) await held(input);
      commit(input);
      if (drop) { response.destroy(); return; }
    }
    const saved = fixtures.prepare("SELECT * FROM packets WHERE id=?").get(input.decisionId);
    const resultOwner = { ...owner, decisionId: row.id, ...(foreign ? { agentId: "different-owner" } : {}) };
    const packet = { ...resultOwner, revision: row.revision, reviewHash: row.hash,
      artifacts: [{ name: `Fixture revision ${row.revision}`, sha256: "a".repeat(64) }] };
    if (currentId() !== row.id) return result(isPost ? 409 : 200, { ...packet, state: "superseded", currentDecisionId: currentId() });
    const matches = input.revision === row.revision && input.reviewHash === row.hash;
    if (saved.receipt && (!isPost || matches)) return result(200, { ...packet, state: "resolved",
      receipt: { id: saved.receipt, optionId, approvedAt: "2026-01-01T00:00:00.000Z" } });
    return result(isPost ? 409 : 200, { ...packet, state: "current" });
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const env = {
    PONDEROSA_JOB_RADAR_BRANCH_ID: branch.id,
    PONDEROSA_JOB_RADAR_APPROVAL_ORIGIN: `http://127.0.0.1:${peer.address().port}`,
    PONDEROSA_JOB_RADAR_APPROVAL_TOKEN: "loopback-fixture",
  };
  if (fixture) {
    Object.assign(env, {
      PONDEROSA_GUARDED_FIXTURE_SCOPE: [owner.projectId, owner.chatId, owner.agentId].join(":"),
      PONDEROSA_GUARDED_FIXTURE_APPROVAL_BRANCH_ID: branch.id,
      PONDEROSA_GUARDED_FIXTURE_APPROVAL_ORIGIN: env.PONDEROSA_JOB_RADAR_APPROVAL_ORIGIN,
      PONDEROSA_GUARDED_FIXTURE_APPROVAL_TOKEN: env.PONDEROSA_JOB_RADAR_APPROVAL_TOKEN,
      PONDEROSA_JOB_RADAR_BRANCH_ID: "other-live-branch",
      PONDEROSA_JOB_RADAR_APPROVAL_TOKEN: "wrong-for-fixture",
    });
  }
  const previous = Object.keys(env).map(key => [key, process.env[key]]);
  Object.assign(process.env, env);
  let app;
  t.after(async () => {
    for (const [key, value] of previous) value === undefined ? delete process.env[key] : process.env[key] = value;
    if (app) { app.prepareForShutdown(); await app.close(); }
    peer.closeAllConnections();
    await new Promise(resolve => peer.close(resolve));
    fixtures.close();
    await rm(root, { recursive: true, force: true });
  });
  workspace.close();
  const open = async () => {
    app = createServer({ dataDir, store, logger: false, engines: [], startDrained: true, allowedBrowseRoots: [root] });
    await app.ready();
  };
  await open();
  const maybe = async (method, path, payload) => app.inject({ method, url: path, ...(payload ? { payload } : {}) });
  const ok = async (path) => {
    const response = await maybe("GET", path);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const base = "/api/branches/engine/decisions";
  const view = async (row) => (await ok(base + "?id=" + row.id))[0];
  const approve = (row, appRevision) => maybe("POST", `${base}/${row.id}/respond`, {
    optionId, ...(appRevision ? { appRevision } : {}),
  });
  const binding = ({ appApproval: { revision, reviewHash } }) => ({ revision, reviewHash });
  const effects = () => fixtures.prepare("SELECT id FROM effects ORDER BY id").all().map(row => row.id);
  const wakes = row => store.sqlite.prepare("SELECT COUNT(*) n FROM activation_sources WHERE source_id=?")
    .get(`decision:${row.id}:response`).n;

  if (fixture) {
    process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE = [owner.projectId, owner.chatId, "foreign-agent"].join(":");
    assert.equal((await view(old)).appApproval, undefined);
    assert.equal(approvalCalls, 0);
    process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE = env.PONDEROSA_GUARDED_FIXTURE_SCOPE;
  }
  const oldReview = await view(old);
  assert.equal(oldReview.appApproval.state, "current");
  assert.equal(oldReview.appApproval.artifacts[0].name, "Fixture revision 1");
  assert.equal((await approve(old)).statusCode, 409, "A legacy tab cannot send a bare option");
  assert.equal((await maybe("POST", `/api/decisions/${old.id}/respond`, { optionId })).statusCode, 404);
  assert.equal(approvalCalls, 0);

  advance(live);
  const liveReview = await view(live);
  assert.equal((await approve(live, binding(oldReview))).statusCode, 409);
  assert.deepEqual(effects(), []);
  const [one, two] = await Promise.all([
    approve(live, binding(liveReview)),
    Promise.resolve().then(() => { // Existing native app approval has the same transaction and receipt.
      commit({ ...owner, decisionId: live.id, ...binding(liveReview), optionId });
      return approve(live, binding(liveReview));
    }),
  ]);
  assert.equal(one.statusCode, 200, one.body);
  assert.equal(two.statusCode, 200, two.body);
  assert.deepEqual(one.json().appApproval, two.json().appApproval);
  assert.equal(one.json().appApproval.receipt.id, "receipt-" + live.id);
  assert.deepEqual(effects(), [live.id]);
  assert.equal(wakes(live), 1);

  // An old notification resolves to the old, read-only record, even if its tab kept a prior actionable view.
  const before = await ok("/api/branches/engine/notifications");
  assert.equal(before.openActionCount, 1);
  assert.equal((await ok("/api/branches/attention/" + notice.id)).state, "superseded");
  const oldAfter = await view(old);
  assert.equal(oldAfter.status, "cancelled");
  assert.equal(oldAfter.appApproval.currentDecisionId, live.id);
  assert.equal((await approve(old, binding(oldReview))).statusCode, 409);
  assert.equal((await ok("/api/branches/engine/notifications")).openActionCount, 0);
  assert.deepEqual(effects(), [live.id]);
  assert.equal(wakes(old), 0);

  advance(delayed);
  const delayedReview = await view(delayed);
  let release, received;
  const waiting = new Promise(resolve => { received = resolve; });
  held = () => new Promise(resolve => { release = resolve; received(); });
  const inFlight = approve(delayed, binding(delayedReview));
  await waiting;
  advance(next);
  release();
  assert.equal((await inFlight).statusCode, 409, "App checks revision at commit even when the response was delayed");
  held = undefined;
  assert.deepEqual(effects(), [live.id]);
  assert.equal(wakes(delayed), 0);

  assert.equal((await view(unknown)).appApproval.state, "unavailable");
  const nextReview = await view(next);
  outage = true;
  assert.equal((await approve(next, binding(nextReview))).statusCode, 503);
  assert.equal((await view(next)).appApproval.state, "unavailable");
  outage = false;
  foreign = true;
  assert.equal((await view(next)).appApproval.state, "unavailable");
  foreign = false;
  assert.deepEqual(effects(), [live.id]);
  drop = true;
  assert.equal((await approve(next, binding(nextReview))).statusCode, 503, "Lost response never becomes assumed approval");
  drop = false;
  assert.equal((await view(next)).appApproval.receipt.id, "receipt-" + next.id);
  assert.deepEqual(new Set(effects()), new Set([live.id, next.id]));
  assert.equal(wakes(next), 1);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM scheduler_runs").get().n, 0);

  app.prepareForShutdown(); await app.close();
  store = new AgentStore(dataDir);
  await open();
  assert.equal((await view(old)).appApproval.state, "superseded");
  assert.equal((await approve(next, binding(nextReview))).statusCode, 200);
  assert.equal(wakes(next), 1, "Restart and retry retain one durable wake");
  assert.equal(effects().length, 2);
});
