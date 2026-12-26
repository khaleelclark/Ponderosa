export function restorePreAttentionSchema(sqlite) {
  // Admission requires the exact historical schema, including derived indexes and triggers.
  if (sqlite.prepare("SELECT 1 FROM _schema_version WHERE name='0070_moderator_followups.sql'").get()) {
    sqlite.exec(`
      DROP TABLE moderator_followups;
      DELETE FROM _schema_version WHERE name IN ('0070_moderator_followups.sql','0071_moderator_challenge_resolutions.sql');
    `);
  }
  if (sqlite.prepare("SELECT 1 FROM _schema_version WHERE name='0069_assistant_memory_retirements.sql'").get()) {
    sqlite.exec(`
      ALTER TABLE memory_exposure_runs DROP COLUMN assistant_retirement_json;
      DELETE FROM _schema_version WHERE name='0069_assistant_memory_retirements.sql';
    `);
  }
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

// Restore the published predecessor schema in a disposable current-state fixture
// before adding historical injection rows or reopening for upgrade.
export const removeAssistantIntakeSql = `
  DROP TABLE chat_deletion_batch_members;
  DROP TABLE chat_deletion_batches;
  DELETE FROM _schema_version WHERE name IN ('0063_chat_deletion_batches.sql','0064_chat_deletion_batch_receipt_ownership.sql');
  ALTER TABLE branches DROP COLUMN assistant_draft_json;
  ALTER TABLE branches DROP COLUMN assistant_draft_revision;
  ALTER TABLE branches DROP COLUMN assistant_author_id;
  DELETE FROM _schema_version WHERE name='0062_assistant_branch_drafts.sql';
  DROP TABLE assistant_intake_inputs;
  DELETE FROM _schema_version WHERE name='0061_assistant_intake_inputs.sql';
`;
export const removePromptInjectionMembershipSql = `${removeAssistantIntakeSql}
  DROP TRIGGER prompt_injection_members_insert;
  DROP TRIGGER prompt_injection_members_update;
  DROP TRIGGER prompt_injection_members_delete;
  DROP TABLE prompt_injection_members;
  DROP TABLE prompt_injection_backfill;
  DELETE FROM _schema_version WHERE name='0060_prompt_injection_membership.sql';
`;
