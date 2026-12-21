import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { AgentStore } from "../../packages/agents/dist/index.js";
import { publishCompletedChatDeletionBatches } from "../../apps/server/dist/routes/chat-deletion-batches.js";
import { registerChatArchiveRoutes } from "../../apps/server/dist/routes/chat-archives.js";
import { registerConversationRoutes } from "../../apps/server/dist/routes/conversations.js";
import { DraftService } from "../../apps/server/dist/routes/drafts.js";
import { fixture, fixtureTestOptions, until } from "../shared/fixture.mjs";

const Fastify = createRequire(new URL("../../apps/server/package.json", import.meta.url))("fastify");
const batchPath = "/api/workspace/chat-deletion-batches";
const initial = id => ({ id, expectedAgentIds: [] });

function restorePreAttentionSchema(sqlite) {
  // The batch fixtures below reconstruct 0062 and 0063. Remove the later
  // attention objects as well so the startup admission sees an exact prefix.
  for (const {name} of sqlite.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'
    AND (name GLOB 'coordination_*_attention_*' OR name GLOB '*_coordination_attention_*' OR name GLOB 'coordination_attention_*')`).all()) {
    sqlite.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`);
  }
  sqlite.exec(`
    DROP INDEX coordination_requests_attention_scope;
    DROP INDEX coordination_joins_attention_scope;
    DROP INDEX coordination_requests_attention_requester;
    DROP INDEX coordination_requests_attention_chatless_recipient;
    DROP INDEX coordination_joins_attention_owner;
    DROP TABLE coordination_attention_changes;
CREATE INDEX coordination_requests_attention
  ON coordination_requests(updated_at DESC, id DESC)
  WHERE state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable');
CREATE INDEX coordination_joins_attention
  ON coordination_joins(updated_at DESC, id DESC)
  WHERE state IN ('impossible', 'expired');
    DELETE FROM _schema_version WHERE name IN (
      '0065_project_coordination_attention.sql', '0066_coordination_attention_generations.sql', '0067_coordination_attention_scope.sql', '0068_coordination_attention_changes.sql'
    );
  `);
}

test("native cleanup restarts an admitted exact Chat batch and emits one completion notice", fixtureTestOptions, async () => {
  let store;
  const f = await fixture({ storeFactory: dir => (store = new AgentStore(dir)) });
  const admission = Fastify();
  try {
    const first = await f.createChat("Canonical removal committed before restart");
    const second = await f.createChat("Admitted removal resumes after restart");
    const blocked = await f.createChat("New Agent requires another review");
    const survivor = await f.createChat("Unrelated Chat");
    const agent = await f.createIdleAgent(blocked, "Unreviewed Agent");
    const userFile = path.join(second.workingDirectory, "keep.txt");
    await writeFile(userFile, "User-owned output");

    // Mount the exact admission route without a cleanup wake to model the host
    // losing its response and stopping between commit and worker dispatch.
    registerConversationRoutes(admission, {
      store, hasActiveRun: () => false, deletingConversationIds: new Set(),
      agentCreationConversationLeases: new Map(), conversationDeliveryLeases: new Map(),
    });
    const id = randomUUID();
    const items = [first, second, blocked].map(chat => initial(chat.id));
    const submit = payload => admission.inject({
      method: "POST", url: batchPath, headers: { "idempotency-key": id }, payload,
    });
    const response = await submit({ items });
    assert.equal(response.statusCode, 202, response.body);
    const pending = response.json().items;
    assert.equal(pending.find(item => item.id === blocked.id).state, "refused");
    assert.equal(pending.find(item => item.id === second.id).state, "pending");
    assert.equal((await submit({ items: items.toReversed() })).statusCode, 202);
    assert.equal((await submit({ items: [initial(survivor.id)] })).statusCode, 409);
    assert.equal(store.getConversationDeletionReceipt(blocked.id), undefined);
    assert.equal(store.getConversationDeletionReceipt(survivor.id), undefined);
    const started = store.getConversationDeletionReceipt(second.id);
    assert.ok(started && !started.canonicalDeletionCompleted);

    const removed = store.commitConversationDeletion(first.id);
    assert.equal(removed.canonicalDeletionCompleted, true);
    assert.equal(removed.storageCleanupCompleted, false);

    await admission.close();
    store.sqlite.exec(`
      ALTER TABLE chat_deletion_batch_members DROP COLUMN receipt_ownership_token;
      DELETE FROM _schema_version WHERE name = '0064_chat_deletion_batch_receipt_ownership.sql';
    `);
    restorePreAttentionSchema(store.sqlite);
    await f.reopen();
    const batch = await until(async () => {
      const result = f.ok(await f.api("GET", batchPath + "/" + id));
      return result.items.filter(item => item.state === "removed").length === 2 && result;
    }, "admitted Chat deletion receipts settle");
    assert.deepEqual(batch.items.filter(item => item.state === "removed").map(item => item.id).sort(), [first.id, second.id].sort());
    assert.equal(store.getConversationDeletionReceipt(second.id).ownershipToken, started.ownershipToken);
    assert.equal(store.getConversationDeletionReceipt(first.id).ownershipToken, removed.ownershipToken);
    assert.equal(store.getConversationDeletionReceipt(second.id).serverCleanupCompleted, true);
    assert.equal(store.getConversationDeletionReceipt(first.id).serverCleanupCompleted, true);
    assert.ok(store.getConversation(survivor.id));
    assert.ok(store.getAgent(agent.id));
    assert.equal(await readFile(userFile, "utf8"), "User-owned output");
    const pathForReceipt = `/api/conversations/${second.id}/deletion`;
    assert.equal(f.ok(await f.api("GET", pathForReceipt)).deleted, true);
    assert.equal((await f.api("GET", "/api/branches/engine/conversations/" + second.id + "/deletion")).status, 404);
    assert.equal((await f.api("GET", "/api/branches/engine/workspace/chat-deletion-batches/" + id)).status, 404);
    assert.deepEqual(f.ok(await f.api("GET", `/api/conversations/${survivor.id}/deletion`)), { state: "available" });
    assert.equal((await f.api("GET", `/api/conversations/${randomUUID()}/deletion`)).status, 404);

    const completionNotices = async () => f.ok(await f.api("GET", "/api/notifications")).items
      .filter(item => item.dedupeKey === `chat-deletion-batch:${id}`);
    await until(async () => (await completionNotices()).length === 1, "exact batch completion is published");
    assert.ok(store.sqlite.prepare("SELECT notified_at FROM chat_deletion_batches WHERE id = ?").get(id)?.notified_at);
    const repeatNotices = [];
    publishCompletedChatDeletionBatches(store, notice => repeatNotices.push(notice));
    assert.deepEqual(repeatNotices, []);
    const replay = f.ok(await f.api("POST", batchPath, { items }, { "idempotency-key": id }));
    assert.deepEqual(replay, batch);
    assert.equal((await completionNotices()).length, 1);
  } finally {
    await admission.close().catch(() => {});
    await f.dispose();
  }
});

test("a batch can remove a reviewed Chat while preserving an active reviewed Agent", fixtureTestOptions, async () => {
  let store;
  const f = await fixture({ storeFactory: dir => (store = new AgentStore(dir)) });
  try {
    const running = await f.createChat("Active evaluated Chat");
    const idle = await f.createChat("Idle reviewed Chat");
    const agent = await f.createIdleAgent(running, "Active worker");
    await f.hold(agent.id);
    const id = randomUUID();
    const result = f.ok(await f.api("POST", batchPath, {
      items: [{ id: running.id, expectedAgentIds: [agent.id] }, initial(idle.id)],
    }, { "idempotency-key": id }));
    assert.match(result.items.find(item => item.id === running.id).refusal, /Stop active Agents/);
    assert.equal(store.getConversationDeletionReceipt(running.id), undefined);
    assert.ok(store.getAgent(agent.id));
    assert.ok(store.getConversationDeletionReceipt(idle.id));
  } finally { await f.dispose(); }
});

test("archiving a refused Chat updates ordinary inbox and badge counts with push disabled", fixtureTestOptions, async () => {
  let store;
  const f = await fixture({ storeFactory: dir => (store = new AgentStore(dir)) });
  try {
    const archived = await f.createChat("Refused and later archived");
    const kept = await f.createChat("Another refused Chat");
    const page = async (prefix = "/api") => f.ok(await f.api("GET", prefix + "/notifications"));
    const badgeScope = { projectIds: [archived.projectId, kept.projectId], conversationIds: [archived.id, kept.id] };
    const projection = async () => f.ok(await f.api("POST", "/api/notifications/projection", badgeScope));
    const baseline = await page();
    assert.equal(f.ok(await f.api("GET", "/api/push/status")).configured, false);
    const refuse = async chat => {
      await f.createIdleAgent(chat, "Assigned after review");
      const id = randomUUID();
      const batch = f.ok(await f.api("POST", batchPath, { items: [initial(chat.id)] }, { "idempotency-key": id }));
      assert.equal(batch.items[0].state, "refused");
      const notice = await until(async () => (await page()).items
        .find(item => item.dedupeKey === "chat-deletion-batch:" + id), "refused batch notice");
      assert.equal(notice.kind, "operational");
      return { batch, notice };
    };
    const { batch, notice } = await refuse(archived);
    const live = await refuse(kept);
    const before = await page();
    const badgesBefore = await projection();
    assert.equal(before.openActionCount, baseline.openActionCount + 2);
    assert.equal(badgesBefore.conversations[archived.id].importantCount, 1);

    assert.equal(f.ok(await f.api("POST", `/api/conversations/${archived.id}/archive`, { stopRunIds: [] })).archived, true);
    const assertArchivedNotice = async () => {
      // Exercise ordinary reads before any active-push probe can reconcile the notice.
      const badges = await projection();
      const current = await page();
      assert.equal(badges.workspace.importantCount, badgesBefore.workspace.importantCount - 1);
      assert.equal(badges.conversations[archived.id].importantCount, 0);
      assert.equal(badges.conversations[kept.id].importantCount, 1);
      assert.equal(current.openActionCount, before.openActionCount - 1);
      assert.equal(current.unacknowledgedActionCount, before.unacknowledgedActionCount - 1);
      assert.equal(current.unreadUpdateCount, before.unreadUpdateCount + 1);
      const copies = current.items.filter(item => item.dedupeKey === notice.dedupeKey);
      assert.equal(copies.length, 1);
      assert.equal(copies[0].id, notice.id);
      assert.equal(copies[0].kind, "information");
      assert.equal(copies[0].body, notice.body);
      assert.equal(current.items.find(item => item.id === live.notice.id)?.kind, "operational");
      assert.ok(!(await page("/api/branches/engine")).items.some(item => item.id === notice.id));
      assert.equal((await f.api("POST", "/api/branches/engine/notifications/projection", badgeScope)).status, 404);
      assert.equal(store.getConversationDeletionReceipt(archived.id), undefined);
    };
    await assertArchivedNotice();
    const replay = f.ok(await f.api("POST", batchPath, { items: [initial(archived.id)] }, { "idempotency-key": batch.id }));
    assert.deepEqual(replay, batch);
    await f.reopen();
    await assertArchivedNotice();
  } finally { await f.dispose(); }
});

test("a stale batch review cannot delete a Chat once archival starts", fixtureTestOptions, async () => {
  let store;
  const f = await fixture({ storeFactory: dir => (store = new AgentStore(dir)) });
  const archive = Fastify();
  const admission = Fastify();
  const draining = Promise.withResolvers();
  const finishArchive = Promise.withResolvers();
  try {
    const chat = await f.createChat("Review before archive");
    const other = await f.createChat("Admit before archive");
    registerChatArchiveRoutes(archive, {
      store, hasLocalRun: () => false, hasProviderOperation: () => false, hasIntake: () => false,
      stopRun: () => assert.fail("No Runs to stop"), notifyScheduler: () => {}, publishChanged: () => {},
      drainProviders: async () => { draining.resolve(); await finishArchive.promise; },
    });
    registerConversationRoutes(admission, {
      store, hasActiveRun: () => false, deletingConversationIds: new Set(),
      agentCreationConversationLeases: new Map(), conversationDeliveryLeases: new Map(),
    });

    const review = async id => f.ok(await f.api("POST", "/api/workspace/chat-deletion-review", { ids: [id] }))[0];
    const preview = await review(chat.id);
    assert.equal(preview.refusal, undefined);
    const items = [{ id: preview.id, expectedAgentIds: preview.agents.map(agent => agent.id) }];
    const startArchive = id => archive.inject({ method: "POST", url: `/api/conversations/${id}/archive`, payload: { stopRunIds: [] } });
    const pendingArchive = startArchive(chat.id);
    await draining.promise;
    const submit = async () => f.ok(await f.api("POST", batchPath, { items }, { "idempotency-key": randomUUID() })).items[0];
    assert.match((await review(chat.id)).refusal, /archived or archiving/);
    assert.match((await submit()).refusal, /archived or archiving/);
    assert.equal(store.getConversationDeletionReceipt(chat.id), undefined);

    finishArchive.resolve();
    const archived = await pendingArchive;
    assert.equal(archived.statusCode, 200, archived.body);
    assert.ok(f.ok(await f.api("GET", "/api/chat-archives")).chats.some(item => item.id === chat.id));
    assert.match((await review(chat.id)).refusal, /archived or archiving/);
    assert.match((await submit()).refusal, /archived or archiving/);
    assert.equal(store.getConversationDeletionReceipt(chat.id), undefined);
    assert.equal(f.ok(await f.api("DELETE", `/api/conversations/${chat.id}`, { expectedAgentIds: [] })).deleted, true);

    const admitted = await admission.inject({
      method: "POST", url: batchPath, headers: { "idempotency-key": randomUUID() }, payload: { items: [initial(other.id)] },
    });
    assert.equal(admitted.json().items[0].state, "pending");
    assert.equal((await startArchive(other.id)).statusCode, 404);
    assert.equal(store.sqlite.prepare("SELECT 1 FROM chat_archives WHERE conversation_id = ?").get(other.id), undefined);
  } finally {
    finishArchive.resolve();
    await Promise.all([archive.close(), admission.close()]);
    await f.dispose();
  }
});

test("completion notices count only the receipts admitted by their exact batch", fixtureTestOptions, async () => {
  let store;
  const f = await fixture({ storeFactory: dir => (store = new AgentStore(dir)) });
  const admission = Fastify();
  try {
    const chat = await f.createChat("Chat with a stale Agent review");
    const oldId = randomUUID();
    const newId = randomUUID();
    registerConversationRoutes(admission, {
      store, hasActiveRun: () => false, deletingConversationIds: new Set(),
      agentCreationConversationLeases: new Map(), conversationDeliveryLeases: new Map(),
    });
    const submit = async (id, expectedAgentIds) => {
      const response = await admission.inject({
        method: "POST", url: batchPath, headers: { "idempotency-key": id },
        payload: { items: [{ id: chat.id, expectedAgentIds }] },
      });
      assert.equal(response.statusCode, 202, response.body);
      return response.json().items[0];
    };
    const staleReview = [randomUUID()];
    const refused = await submit(oldId, staleReview);
    assert.equal(refused.state, "refused");
    assert.equal(store.getConversationDeletionReceipt(chat.id), undefined);
    const reviewed = f.ok(await f.api("POST", "/api/workspace/chat-deletion-review", { ids: [chat.id] }));
    assert.equal((await submit(newId, reviewed[0].agents.map(agent => agent.id))).state, "pending");
    const receipt = store.commitConversationDeletion(chat.id);
    store.finishConversationDeletionStorageCleanup(receipt);
    store.markConversationDeletionServerCleanupComplete(chat.id);

    const notices = new Map();
    const notify = notice => {
      assert.ok(!notices.has(notice.dedupeKey));
      notices.set(notice.dedupeKey, notice);
    };
    publishCompletedChatDeletionBatches(store, notify);
    publishCompletedChatDeletionBatches(store, notify);
    const older = notices.get(`chat-deletion-batch:${oldId}`);
    assert.match(older.body, /0 of 1 Chats removed/);
    assert.match(older.body, /Assigned Agents changed/);
    const newer = notices.get(`chat-deletion-batch:${newId}`);
    assert.equal(newer.body, "1 of 1 Chats removed.");
    assert.equal((await submit(oldId, staleReview)).state, "refused");
  } finally {
    await admission.close();
    await f.dispose();
  }
});

test("restart serves unrelated reads while a committed Chat receipt awaits cleanup", fixtureTestOptions, async t => {
  let store;
  const f = await fixture({ storeFactory: dir => (store = new AgentStore(dir)) });
  const admission = Fastify();
  const release = Promise.withResolvers();
  const deleteSurface = DraftService.prototype.deleteSurface;
  let reopening;
  try {
    const chat = await f.createChat("Pending reviewed Chat");
    const survivor = await f.createChat("Unrelated surviving Chat");
    registerConversationRoutes(admission, {
      store, hasActiveRun: () => false, deletingConversationIds: new Set(),
      agentCreationConversationLeases: new Map(), conversationDeliveryLeases: new Map(),
    });
    const id = randomUUID();
    const response = await admission.inject({
      method: "POST", url: batchPath, headers: { "idempotency-key": id },
      payload: { items: [initial(chat.id)] },
    });
    assert.equal(response.statusCode, 202);
    const admitted = store.getConversationDeletionReceipt(chat.id);
    assert.equal(admitted.canonicalDeletionCompleted, false);

    let reachedCleanup = false, ready = false;
    t.mock.method(DraftService.prototype, "deleteSurface", async function(surfaceId) {
      if (surfaceId === chat.id) {
        reachedCleanup = true;
        await release.promise;
      }
      return deleteSurface.call(this, surfaceId);
    });
    reopening = f.reopen().then(() => { ready = true; });
    await until(() => reachedCleanup, "the admitted receipt reaches the cleanup barrier");
    await until(() => ready, "unrelated requests can start while cleanup is still held", 2500);
    assert.equal((await f.api("GET", "/api/conversations/" + survivor.id)).status, 200);
    assert.equal((await f.api("PATCH", "/api/conversations/" + chat.id, { title: "Must not change" })).status, 404);
    assert.equal((await f.api("GET", "/api/branches/engine/workspace/chat-deletion-batches/" + id)).status, 404);
    const held = store.getConversationDeletionReceipt(chat.id);
    assert.equal(held.ownershipToken, admitted.ownershipToken);
    assert.equal(held.canonicalDeletionCompleted, true);
    assert.equal(held.serverCleanupCompleted, false);
    assert.equal(f.ok(await f.api("GET", batchPath + "/" + id)).items[0].state, "cleanup_pending");

    release.resolve();
    await until(() => store.getConversationDeletionReceipt(chat.id)?.serverCleanupCompleted, "exact receipt cleanup completes");
    const settled = f.ok(await f.api("GET", batchPath + "/" + id));
    assert.equal(settled.items[0].state, "removed");
    assert.equal(store.getConversationDeletionReceipt(survivor.id), undefined);
  } finally {
    release.resolve();
    await reopening?.catch(() => {});
    await admission.close().catch(() => {});
    await f.dispose();
  }
});
