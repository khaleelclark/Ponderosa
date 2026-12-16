import type Database from "better-sqlite3";
import {
  CAPABILITY_IDS,
  normalizeRestrictedCapabilityIds,
  parseConnectorCapabilityId,
  resolveCapabilityPolicy,
  type CapabilityPolicyHistory,
  type CapabilityPolicyLayer,
  type CapabilityPolicyRecord,
  type CapabilityScopeKind,
  type EffectiveCapabilityPolicy,
} from "@ponderosa/core";

interface PolicyRow {
  scope_kind: CapabilityScopeKind;
  scope_id: string;
  revision: number;
  restricted_capability_ids_json: string;
  updated_at: string;
}

interface OwnershipRow {
  agent_id?: string;
  agent_title?: string;
  spawned_by_agent_id?: string | null;
  conversation_id: string;
  conversation_title: string;
  branch_id: string | null;
  branch_name: string | null;
}

export class CapabilityPolicyRevisionConflictError extends Error {
  constructor(readonly current: CapabilityPolicyRecord | undefined) {
    super("Capability policy changed before this update was applied");
  }
}

function parseIds(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every(item => typeof item === "string")) throw new Error("Invalid restriction list");
    if (parsed.some(id => !Object.values<string>(CAPABILITY_IDS).includes(id) && !parseConnectorCapabilityId(id))) throw new Error("Unknown capability restriction");
    return normalizeRestrictedCapabilityIds(parsed);
  } catch (cause) {
    throw new Error("Stored capability restrictions are invalid", {cause});
  }
}

function record(row: PolicyRow): CapabilityPolicyRecord {
  return {
    scopeKind: row.scope_kind,
    scopeId: row.scope_id,
    revision: row.revision,
    restrictedCapabilityIds: parseIds(row.restricted_capability_ids_json),
    updatedAt: row.updated_at,
  };
}

export class CapabilityPolicyStore {
  constructor(readonly sqlite: Database.Database) {}

  get(scopeKind: CapabilityScopeKind, scopeId: string): CapabilityPolicyRecord | undefined {
    const row = this.sqlite.prepare(`
      SELECT scope_kind, scope_id, revision, restricted_capability_ids_json, updated_at
      FROM capability_policies
      WHERE scope_kind = ? AND scope_id = ?
    `).get(scopeKind, scopeId) as PolicyRow | undefined;
    return row ? record(row) : undefined;
  }

  put(input: {
    scopeKind: CapabilityScopeKind;
    scopeId: string;
    expectedRevision: number;
    restrictedCapabilityIds: readonly string[];
    actor?: "operator" | "system";
    reason?: string;
  }): CapabilityPolicyRecord {
    const scopeId = input.scopeId.trim();
    if (!scopeId) throw new Error("Capability policy scope ID is required");
    const ids = normalizeRestrictedCapabilityIds(input.restrictedCapabilityIds);
    const now = new Date().toISOString();
    return this.sqlite.transaction(() => {
      const current = this.get(input.scopeKind, scopeId);
      if ((current?.revision ?? 0) !== input.expectedRevision) {
        throw new CapabilityPolicyRevisionConflictError(current);
      }
      const revision = input.expectedRevision + 1;
      this.sqlite.prepare(`
        INSERT INTO capability_policies (
          scope_kind, scope_id, revision, restricted_capability_ids_json, updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(scope_kind, scope_id) DO UPDATE SET
          revision = excluded.revision,
          restricted_capability_ids_json = excluded.restricted_capability_ids_json,
          updated_at = excluded.updated_at
      `).run(input.scopeKind, scopeId, revision, JSON.stringify(ids), now);
      this.sqlite.prepare(`INSERT INTO capability_policy_history
        (scope_kind, scope_id, revision, before_json, after_json, actor, reason, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.scopeKind, scopeId, revision, JSON.stringify(current?.restrictedCapabilityIds ?? []),
          JSON.stringify(ids), input.actor ?? "system", input.reason ?? "Capability policy store update", now);
      return this.get(input.scopeKind, scopeId)!;
    })();
  }

  history(scopeKind: CapabilityScopeKind, scopeId: string, beforeRevision?: number): CapabilityPolicyHistory {
    const rows = this.sqlite.prepare(`SELECT revision, before_json, after_json, actor, reason, changed_at
      FROM capability_policy_history WHERE scope_kind = ? AND scope_id = ? AND revision < ?
      ORDER BY revision DESC LIMIT 51`).all(scopeKind, scopeId, beforeRevision ?? Number.MAX_SAFE_INTEGER) as Array<{
        revision: number; before_json: string; after_json: string; actor: "operator" | "system"; reason: string; changed_at: string;
      }>;
    const changes = rows.slice(0, 50).map(row => ({revision: row.revision,
      before: parseIds(row.before_json), after: parseIds(row.after_json), actor: row.actor,
      reason: row.reason, changedAt: row.changed_at}));
    return {changes, ...(rows.length > 50 ? {nextBeforeRevision: changes.at(-1)!.revision} : {})};
  }

  resolveForProduct(product: "interactive" | "branches"): EffectiveCapabilityPolicy {
    return this.resolveLayers([["global", "ponderosa", "Installation defaults"],
      ["product", product, product === "branches" ? "Ponderosa Branches defaults" : "Ponderosa defaults"]]);
  }

  resolveForBranch(branchId: string): EffectiveCapabilityPolicy {
    const branch = this.sqlite.prepare("SELECT id, name FROM branches WHERE id = ?").get(branchId) as { id: string; name: string } | undefined;
    if (!branch) throw new Error("Branch not found");
    return this.resolveLayers([
      ["global", "ponderosa", "Installation defaults"],
      ["product", "branches", "Ponderosa Branches defaults"],
      ["branch", branch.id, branch.name],
    ]);
  }

  resolveForChat(chatId: string): EffectiveCapabilityPolicy {
    const owner = this.ownershipForChat(chatId);
    return this.resolveOwnership(owner);
  }

  resolveForAgent(agentId: string, runId?: string): EffectiveCapabilityPolicy {
    const owner = this.sqlite.prepare(`
      SELECT agents.id AS agent_id, agents.title AS agent_title,
             agents.spawned_by_agent_id AS spawned_by_agent_id,
             conversations.id AS conversation_id, conversations.title AS conversation_title,
             conversations.branch_id AS branch_id, branches.name AS branch_name
      FROM agents
      JOIN conversations ON conversations.id = agents.conversation_id
      LEFT JOIN branches ON branches.id = conversations.branch_id
      WHERE agents.id = ? AND agents.deleted_at IS NULL
    `).get(agentId) as OwnershipRow | undefined;
    if (!owner) throw new Error("Agent not found");
    const ancestors: Array<{ id: string; title: string; relation: string }> = [];
    const seen = new Set([agentId]);
    let parentId = owner.spawned_by_agent_id ?? this.assignmentPolicyParent(agentId);
    let relation = owner.spawned_by_agent_id ? "spawner" : "Assistant assignment";
    while (parentId) {
      if (seen.has(parentId)) {
        throw new Error("Agent spawner lineage contains a cycle");
      }
      seen.add(parentId);
      // Spawner lineage is immutable authority, not the mutable reporting tree.
      // Deletion clears private Agent fields. Its restriction-only ID edge
      // remains canonical so a surviving child cannot regain ancestor authority.
      const parent = this.sqlite.prepare(
        `SELECT a.id,a.title,CASE WHEN a.deleted_at IS NULL THEN a.spawned_by_agent_id
          ELSE r.spawned_by_agent_id END spawned_by_agent_id
         FROM agents a LEFT JOIN capability_retired_spawners r ON r.agent_id=a.id WHERE a.id=?`,
      ).get(parentId) as { id: string; title: string; spawned_by_agent_id: string | null } | undefined;
      if (!parent) {
        throw new Error("Agent spawner lineage is incomplete");
      }
      ancestors.push({ id: parent.id, title: parent.title, relation });
      parentId = parent.spawned_by_agent_id ?? this.assignmentPolicyParent(parent.id);
      relation = parent.spawned_by_agent_id ? "spawner" : "Assistant assignment";
    }
    return this.resolveOwnership(owner, runId, ancestors.reverse());
  }

  private assignmentPolicyParent(agentId: string): string | undefined {
    // The worker creation key and operator dispatch receipt bind the exact
    // assignment independently of reporting changes and task cleanup.
    const row = this.sqlite.prepare(`
      SELECT request.requester_agent_id AS id
      FROM agents worker
      JOIN coordination_requests request ON request.id = worker.creation_idempotency_key
        AND request.recipient_agent_id = worker.id AND request.project_id = worker.project_id
        AND request.conversation_id = worker.conversation_id
      JOIN coordination_idempotency receipt ON receipt.project_id = request.project_id
        AND receipt.actor_scope = 'user:local-operator' AND receipt.operation = 'coordinate'
        AND receipt.idempotency_key = request.id AND json_extract(receipt.result_json, '$.requestIds[0]') = request.id
      WHERE worker.id = ? AND request.id = 'assistant-assignment:' || json_extract(request.payload_json, '$.assistantTaskId')
    `).get(agentId) as { id: string | null } | undefined;
    return row?.id ?? undefined;
  }

  private ownershipForChat(chatId: string): OwnershipRow {
    const owner = this.sqlite.prepare(`
      SELECT conversations.id AS conversation_id, conversations.title AS conversation_title,
             conversations.branch_id AS branch_id, branches.name AS branch_name
      FROM conversations
      LEFT JOIN branches ON branches.id = conversations.branch_id
      WHERE conversations.id = ?
    `).get(chatId) as OwnershipRow | undefined;
    if (!owner) throw new Error("Chat not found");
    return owner;
  }

  private resolveOwnership(owner: OwnershipRow, runId?: string, agentAncestors:Array<{id:string;title:string;relation:string}>=[]): EffectiveCapabilityPolicy {
    const layers: Array<[CapabilityScopeKind, string, string]> = [
      ["global", "ponderosa", "Installation defaults"],
      ["product", owner.branch_id ? "branches" : "interactive", owner.branch_id ? "Ponderosa Branches defaults" : "Ponderosa defaults"],
    ];
    if (owner.branch_id) layers.push(["branch", owner.branch_id, owner.branch_name ?? "Branch"]);
    layers.push(["chat", owner.conversation_id, owner.conversation_title]);
    for(const ancestor of agentAncestors)layers.push(["agent",ancestor.id,`${ancestor.title} (${ancestor.relation})`]);
    if (owner.agent_id) layers.push(["agent", owner.agent_id, owner.agent_title ?? "Agent"]);
    if (runId) layers.push(["run", runId, "Run"]);
    return this.resolveLayers(layers);
  }

  private resolveLayers(specs: Array<[CapabilityScopeKind, string, string]>): EffectiveCapabilityPolicy {
    const layers: CapabilityPolicyLayer[] = specs.map(([scopeKind, scopeId, label]) => ({
      scopeKind,
      scopeId,
      label,
      restrictedCapabilityIds: this.get(scopeKind, scopeId)?.restrictedCapabilityIds ?? [],
    }));
    return resolveCapabilityPolicy(layers);
  }
}
