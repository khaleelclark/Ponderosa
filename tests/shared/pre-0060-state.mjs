// Restore the published predecessor schema in a disposable current-state fixture
// before adding historical injection rows or reopening for upgrade.
export const removeAssistantIntakeSql = `
  DROP TABLE chat_deletion_batch_members;
  DROP TABLE chat_deletion_batches;
  DELETE FROM _schema_version WHERE name='0063_chat_deletion_batches.sql';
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
