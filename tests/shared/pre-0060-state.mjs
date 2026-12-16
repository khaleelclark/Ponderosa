// Restore the published predecessor schema in a disposable current-state fixture
// before adding historical injection rows or reopening for upgrade.
export const removePromptInjectionMembershipSql = `
  DROP TRIGGER prompt_injection_members_insert;
  DROP TRIGGER prompt_injection_members_update;
  DROP TRIGGER prompt_injection_members_delete;
  DROP TABLE prompt_injection_members;
  DROP TABLE prompt_injection_backfill;
  DELETE FROM _schema_version WHERE name='0060_prompt_injection_membership.sql';
`;
