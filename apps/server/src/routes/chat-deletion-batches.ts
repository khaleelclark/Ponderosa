import type { FastifyInstance } from "fastify";
import {
  maxChatSelection,
  type ChatDeletionBatchDto,
  type ChatDeletionBatchRequest,
  type ChatDeletionReviewItemDto,
} from "@ponderosa/core";
import { activeAgentOwnerSql, withSourceMutation, type AgentStore, type ConversationDeletionReceipt } from "@ponderosa/agents";
import { isMemoryCleanupHold } from "../local-memory-authority.js";
import { requestProduct, resourceInProduct } from "../product-scope.js";

export const assistantChatDeletionBatchPrefix = "assistant-chat-deletion:";
const batchPath = "/api/workspace/chat-deletion-batches";
export const chatDeletionReviewRefusals = {
  agentCreation: "Wait for Agent creation to finish before deleting this Chat",
  messageDelivery: "Wait for message delivery to finish before deleting this Chat",
  changedAgents: "Assigned Agents changed. Review the current list before deleting this Chat.",
  activeAgents: "Stop active Agents before deleting this Chat.",
};
const reviewRefusals = new Set<string>(Object.values(chatDeletionReviewRefusals));

export function chatDeletionReviewTarget(store: AgentStore, dedupeKey: string, targetId?: string) {
  const prefix = "chat-deletion-batch:";
  if (!dedupeKey.startsWith(prefix)) return undefined;
  const id = dedupeKey.slice(prefix.length);
  if (id.startsWith(assistantChatDeletionBatchPrefix)) return undefined;
  const refused = store.sqlite.prepare(`
    SELECT member.conversation_id, member.refusal FROM chat_deletion_batch_members member
    WHERE member.batch_id = ? AND member.refusal IS NOT NULL
      AND (? IS NULL OR member.conversation_id = ?)
      AND NOT EXISTS (SELECT 1 FROM chat_archives WHERE conversation_id = member.conversation_id)
      AND NOT EXISTS (SELECT 1 FROM conversation_deletion_receipts WHERE conversation_id = member.conversation_id)
    ORDER BY member.conversation_id
  `).all(id, targetId ?? null, targetId ?? null) as { conversation_id: string; refusal: string }[];
  for (const row of refused) {
    if (!reviewRefusals.has(row.refusal) || !resourceInProduct(store, "conversation", row.conversation_id, "dev")) continue;
    const chat = store.getConversation(row.conversation_id);
    if (chat && !chat.executionId) return { projectId: chat.projectId, conversationId: chat.id };
  }
  return undefined;
}

const validId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 200;
const validIds = (ids: unknown, max: number): ids is string[] =>
  Array.isArray(ids) && ids.length <= max && ids.every(validId) && new Set(ids).size === ids.length;

interface BatchMember {
  conversation_id: string;
  title: string;
  refusal: string | null;
  canonical_deletion_completed: number | null;
  storage_cleanup_completed: number | null;
  server_cleanup_completed: number | null;
  last_error: string | null;
}

function batchMembers(store: AgentStore, id: string): BatchMember[] {
  return store.sqlite.prepare(`
    SELECT member.conversation_id, member.title, member.refusal,
      receipt.canonical_deletion_completed, receipt.storage_cleanup_completed,
      receipt.server_cleanup_completed, receipt.last_error
    FROM chat_deletion_batch_members member
    LEFT JOIN conversation_deletion_receipts receipt ON receipt.conversation_id = member.conversation_id
      AND receipt.ownership_token = member.receipt_ownership_token AND member.refusal IS NULL
    WHERE member.batch_id = ? ORDER BY member.conversation_id
  `).all(id) as BatchMember[];
}

export function chatDeletionBatchResult(store: AgentStore, id: string): ChatDeletionBatchDto {
  return { id, items: batchMembers(store, id).map(row => ({
    id: row.conversation_id,
    title: row.title,
    state: row.refusal ? "refused"
      : !row.canonical_deletion_completed ? "pending"
      : row.storage_cleanup_completed && row.server_cleanup_completed ? "removed"
      : "cleanup_pending",
    ...(row.refusal ? { refusal: row.refusal } : {}),
  })) };
}

export function registerChatDeletionBatches(app: FastifyInstance, options: {
  store: AgentStore;
  admit(id: string, expectedAgentIds: string[]): ConversationDeletionReceipt;
  registerPending(id: string): void;
  wake(): void;
}) {
  const { store } = options;
  const findBatch = store.sqlite.prepare("SELECT reviewed_json FROM chat_deletion_batches WHERE id = ?");
  const available = (id: string) => resourceInProduct(store, "conversation", id, "dev");
  const unavailable = "Chat is unavailable for deletion.";
  const archive = store.sqlite.prepare("SELECT 1 FROM chat_archives WHERE conversation_id = ?");
  const archived = "Chat is outside this selection because it is archived or archiving.";

  function admitBatch(id: string, items: (ChatDeletionBatchRequest["items"][number] & { title?: string })[],
    preflight?: () => void, batchRefusal?: string): ChatDeletionBatchDto {
    const reviewed = JSON.stringify(items.map(item => ({
      id: item.id, expectedAgentIds: [...item.expectedAgentIds].sort(),
    })).sort((a, b) => a.id.localeCompare(b.id)));
    const insertMember = store.sqlite.prepare(`INSERT INTO chat_deletion_batch_members
      (batch_id, conversation_id, title, expected_agent_ids_json, refusal, receipt_ownership_token)
      VALUES (?, ?, ?, ?, ?, ?)`);
    const getTitle = store.sqlite.prepare("SELECT title FROM conversations WHERE id = ?");
    const admitted: string[] = [];
    const matches = store.sqlite.transaction(() => {
      const prior = findBatch.get(id) as { reviewed_json: string } | undefined;
      if (prior) return prior.reviewed_json === reviewed;
      store.sqlite.prepare("INSERT INTO chat_deletion_batches (id, reviewed_json, created_at) VALUES (?, ?, ?)")
        .run(id, reviewed, new Date().toISOString());
      preflight?.();
      for (const item of items) {
        const visible = preflight || batchRefusal ? true : available(item.id);
        const title = batchRefusal ? item.title : visible ? (getTitle.get(item.id) as { title: string } | undefined)?.title : undefined;
        let refusal: string | undefined = batchRefusal;
        let receiptToken: string | undefined;
        if (!refusal && !visible) refusal = unavailable;
        if (!refusal && archive.get(item.id)) refusal = archived;
        if (!refusal) {
          try {
            receiptToken = options.admit(item.id, item.expectedAgentIds).ownershipToken;
            if (!receiptToken) throw new Error("Chat deletion admission did not record receipt ownership.");
            admitted.push(item.id);
          } catch (error) {
            const failure = error as Error & { statusCode?: number };
            if (preflight || (failure.statusCode !== 409 && failure.statusCode !== 404)) throw error;
            refusal = failure.message;
          }
        }
        insertMember.run(id, item.id, title ?? "Unavailable Chat", JSON.stringify(item.expectedAgentIds),
          refusal ?? null, receiptToken ?? null);
      }
      return true;
    }).immediate();
    if (!matches) throw Object.assign(new Error("This batch was already confirmed with a different review."), { statusCode: 409 });
    for (const chatId of admitted) options.registerPending(chatId);
    return chatDeletionBatchResult(store, id);
  }

  app.post<{ Body: { ids?: unknown } }>("/api/workspace/chat-deletion-review", async (request, reply) => {
    if (requestProduct(request) !== "dev") return reply.code(404).send({ error: unavailable });
    const ids = request.body?.ids;
    if (!validIds(ids, maxChatSelection) || !ids.length) return reply.code(400).send({ error: "Select distinct Chat IDs." });
    const agents = store.sqlite.prepare(`
      SELECT a.conversation_id, a.id, a.title, a.handle
      FROM json_each(?) selected JOIN agents a ON a.conversation_id = selected.value
      WHERE ${activeAgentOwnerSql("a")} ORDER BY a.title COLLATE NOCASE, a.id
    `).all(JSON.stringify(ids)) as { conversation_id: string; id: string; title: string; handle: string }[];
    const byChat = new Map<string, ChatDeletionReviewItemDto["agents"]>();
    for (const { conversation_id, ...agent } of agents) {
      const roster = byChat.get(conversation_id) ?? [];
      roster.push(agent);
      byChat.set(conversation_id, roster);
    }
    return ids.map(id => {
      const refusal = !available(id) ? unavailable : archive.get(id) ? archived : undefined;
      return refusal ? { id, agents: [], refusal } : { id, agents: byChat.get(id) ?? [] };
    }) satisfies ChatDeletionReviewItemDto[];
  });

  app.get<{ Params: { batchId: string } }>(batchPath + "/:batchId", async (request, reply) => {
    const { batchId } = request.params;
    reply.header("cache-control", "no-store");
    if (requestProduct(request) !== "dev" || !validId(batchId) || batchId.startsWith(assistantChatDeletionBatchPrefix)) {
      return reply.code(404).send({ error: "Chat deletion batch is unavailable." });
    }
    if (!findBatch.get(batchId)) {
      return reply.code(404).send({ error: "Chat deletion batch is unavailable.", state: "missing" });
    }
    return chatDeletionBatchResult(store, batchId);
  });

  app.post<{ Body: ChatDeletionBatchRequest }>(batchPath, {
    bodyLimit: 4 * 1024 * 1024,
    onResponse: async (_request, reply) => { if (reply.statusCode === 202) options.wake(); },
  }, async (request, reply) => withSourceMutation(async () => {
    if (requestProduct(request) !== "dev") return reply.code(404).send({ error: unavailable });
    const id = request.headers["idempotency-key"];
    const items = request.body?.items;
    if (!validId(id) || id.startsWith(assistantChatDeletionBatchPrefix) || !Array.isArray(items) || !items.length || items.length > maxChatSelection ||
        items.some(item => !item || !validId(item.id) || !validIds(item.expectedAgentIds, 1000)) ||
        new Set(items.map(item => item.id)).size !== items.length) {
      return reply.code(400).send({ error: "Provide a batch identity and distinct reviewed Chats and Agents." });
    }
    try {
      return reply.code(202).send(admitBatch(id, items));
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 409) {
        return reply.code(409).send({ error: (error as Error).message });
      }
      throw error;
    }
  }));
  return { admitBatch, result: (id: string) => findBatch.get(id) ? chatDeletionBatchResult(store, id) : undefined };
}

export function publishCompletedChatDeletionBatches(
  store: AgentStore,
  notify: (input: { dedupeKey: string; title: string; body: string; severity: "info" | "attention" }) => void,
): void {
  const pending = store.sqlite.prepare("SELECT id FROM chat_deletion_batches WHERE notified_at IS NULL ORDER BY created_at, id")
    .all() as { id: string }[];
  for (const { id } of pending) {
    const items = batchMembers(store, id);
    if (items.some(row => !row.refusal && !isMemoryCleanupHold(row.last_error) &&
        (!row.canonical_deletion_completed ||
          (!row.last_error && !(row.storage_cleanup_completed && row.server_cleanup_completed))))) continue;
    const removed = items.filter(row => row.canonical_deletion_completed).length;
    const issues = items.flatMap(row => {
      if (row.refusal) return [`${row.title}: ${row.refusal}`];
      if (!row.canonical_deletion_completed) return [`${row.title}: removal is held for review.`];
      if (!row.storage_cleanup_completed || !row.server_cleanup_completed) return [`${row.title}: removed. Cleanup is still pending.`];
      return [];
    });
    const needsReview = items.some(row => row.refusal || isMemoryCleanupHold(row.last_error));
    notify({
      dedupeKey: `chat-deletion-batch:${id}`,
      severity: needsReview ? "attention" : "info",
      title: needsReview ? "Chat deletion needs review" : "Chat deletion finished",
      body: `${removed} of ${items.length} Chats removed.${issues.length ? "\n" + issues.slice(0, 12).join("\n") : ""}${
        issues.length > 12 ? `\n${issues.length - 12} more items need review.` : ""}`,
    });
    store.sqlite.prepare("UPDATE chat_deletion_batches SET notified_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
  }
}
