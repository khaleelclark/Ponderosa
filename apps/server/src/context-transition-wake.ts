import { observeIndependentSourceWrite, type AgentStore, type WorkspaceStore } from "@ponderosa/agents";

type Scope = "activation" | "agent" | "chat" | "project" | "policy";
type ScopeChange = { scope: Scope; id: string };
type Db = AgentStore["sqlite"];

// These tables carry evidence, not permission. Dirty identities only schedule
// another read of canonical state. TEMP triggers share the writer transaction.
const watches = [
  ["agent_activations", "activation", "id", "payload_json,state,scope_key,available_at,dispatch_policy,steering_wait_reason"],
  ["activation_sources", "activation", "activation_id", ""],
  ["scheduler_run_activations", "activation", "activation_id", "consumed_at"],
  ["agents", "agent", "id", "active_session_id,active_engine,active_session_contract_hash,model,effort,speed,working_copy_json,preset_snapshot_json,conversation_id,deleted_at"],
  ["conversations", "chat", "id", "default_engine,default_model,default_effort"],
  ["projects", "project", "id", "default_engine,default_model,default_effort,host_path"],
  ["scheduler_runs", "agent", "agent_id", "status,provider_session_id,prompt_injection_state,terminal_at,side_effects_fenced_at"],
  ["provider_inputs", "agent", "agent_id", "source_manifest_json,prompt_hash,system_prompt_hash"],
  ["provider_context_recovery_requests", "agent", "agent_id", "state,progress_json"],
  ["context_rollovers", "agent", "agent_id", "state,last_error"],
  ["provider_process_authority", "agent", "agent_id", ""],
  ["agent_run_pauses", "agent", "agent_id", "state"],
  ["capability_policies", "policy", "scope_id", "revision"],
] as const;

export class ContextTransitionWake {
  private nextPeriodic = 0;
  private nextMaintenance = 0;
  private cursor = 0;
  private previousSettings?: string;
  private readonly changed: () => ScopeChange[];

  constructor(db: Db) {
    db.exec("CREATE TEMP TABLE transition_dirty(scope TEXT,id TEXT,PRIMARY KEY(scope,id)) WITHOUT ROWID");
    // An outer UPSERT can override a trigger’s INSERT OR IGNORE conflict policy.
    for (const [table, scope, id, columns] of watches) {
      for (const event of [
        { action: "INSERT", row: "NEW" },
        { action: "DELETE", row: "OLD" },
        ...(columns ? [{ action: `UPDATE OF ${columns}`, row: "NEW" }] : []),
      ]) {
        db.exec(`CREATE TEMP TRIGGER transition_dirty_${table}_${event.action.split(" ")[0]}
          AFTER ${event.action} ON main.${table} WHEN ${event.row}.${id} IS NOT NULL
          BEGIN INSERT INTO transition_dirty VALUES('${scope}',${event.row}.${id})
          ON CONFLICT(scope,id) DO NOTHING; END`);
      }
    }
    // Provider acknowledgements and exit proofs can arrive without editing the activation.
    for (const event of ["INSERT", "UPDATE OF state,submitted_at,acknowledged_at,provider_turn_id,terminal_at", "DELETE"]) {
      const row = event === "DELETE" ? "OLD" : "NEW";
      db.exec(`CREATE TEMP TRIGGER transition_dirty_injection_${event.split(" ")[0]}
        AFTER ${event} ON main.scheduler_prompt_injections BEGIN
        INSERT INTO transition_dirty
          SELECT 'agent',agent_id FROM scheduler_runs WHERE id=${row}.run_id
          ON CONFLICT(scope,id) DO NOTHING;
        END`);
    }
    db.exec(`CREATE TEMP TRIGGER transition_dirty_provider_receipt AFTER INSERT ON main.host_lifecycle_commits
      WHEN NEW.kind IN ('provider-process-registration','provider-process-exit',
        'provider-start-admission','provider-start-settlement','provider-start-unknown')
      BEGIN INSERT INTO transition_dirty
        SELECT 'agent',agent_id FROM scheduler_runs WHERE id=json_extract(NEW.receipt_json,'$.runId')
        ON CONFLICT(scope,id) DO NOTHING;
      END`);
    const read = db.prepare("SELECT scope,id FROM transition_dirty");
    const clear = db.prepare("DELETE FROM transition_dirty");
    this.changed = () => {
      const changes = read.all() as ScopeChange[];
      if (changes.length) observeIndependentSourceWrite(db, null, () => clear.run());
      return changes;
    };
  }

  take(preferences: ReturnType<WorkspaceStore["getPreferences"]>, now: number) {
    const settings = JSON.stringify([
      preferences.globalInstructions, preferences.profile, preferences.engineDefaults,
      preferences.contextRolloverTokens, preferences.contextRolloverWindowFraction,
      preferences.claudeModelOptions, preferences.connectedToolApprovals,
      preferences.computerUseEnabled, preferences.outputApps?.speakerAgentId,
    ]);
    const settingsChanged = settings !== this.previousSettings;
    this.previousSettings = settings;
    const changes = this.changed();
    const periodic = now >= this.nextPeriodic;
    if (periodic) this.nextPeriodic = now + 2_000;
    const maintenance = now >= this.nextMaintenance;
    if (maintenance) this.nextMaintenance = now + 5_000;
    if (!periodic && !maintenance && !settingsChanged && !changes.length) return;

    const keys = new Set(changes.map(change => `${change.scope}:${change.id}`));
    return {
      maintenance,
      select: <T extends {id:string;project_id:string;agent_id:string;chat_id:string|null;branch_id:string|null}>(rows: T[]) => {
        const limit = 8;
        const next = periodic && rows.length ? this.cursor % rows.length : 0;
        if (periodic) this.cursor = next + limit;
        return rows.filter((row, position) => settingsChanged ||
          (periodic && (position + rows.length - next) % rows.length < limit) ||
          keys.has(`activation:${row.id}`) || keys.has(`agent:${row.agent_id}`) ||
          keys.has(`project:${row.project_id}`) || keys.has(`chat:${row.chat_id}`) ||
          ["ponderosa", "interactive", "branches", row.agent_id, row.chat_id, row.branch_id]
            .some(id => keys.has(`policy:${id}`)));
      },
    };
  }
}
