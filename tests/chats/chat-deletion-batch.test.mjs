import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { AgentStore } from "../../packages/agents/dist/index.js";
import { registerConversationRoutes } from "../../apps/server/dist/routes/conversations.js";
import { fixture, fixtureTestOptions } from "../shared/fixture.mjs";

const Fastify = createRequire(new URL("../../apps/server/package.json", import.meta.url))("fastify");
const batchPath = "/api/workspace/chat-deletion-batches";
const initial = id => ({ id, expectedAgentIds: [] });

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

    // Exercise online admission of the exact prior schema while retaining
    // the Chats, assigned Agent, and working-folder data already saved there.
    store.sqlite.exec(`
      DROP TABLE chat_deletion_batch_members;
      DROP TABLE chat_deletion_batches;
      DELETE FROM _schema_version WHERE name = '0063_chat_deletion_batches.sql';
    `);
    await f.reopen();
    assert.ok(store.getAgent(agent.id));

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
    await f.reopen();
    const batch = f.ok(await f.api("GET", batchPath + "/" + id));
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

    await f.reopen();
    const notifications = f.ok(await f.api("GET", "/api/notifications"));
    const list = Array.isArray(notifications) ? notifications : notifications.items ?? notifications.notifications;
    assert.equal(list.filter(item => item.dedupeKey === `chat-deletion-batch:${id}`).length, 1);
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
