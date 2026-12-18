-- Membership is a projection of the canonical JSON packet, independent of Run attachments.
CREATE TABLE prompt_injection_members (
  activation_id TEXT NOT NULL,
  injection_id TEXT NOT NULL,
  PRIMARY KEY (activation_id, injection_id)
) WITHOUT ROWID;
CREATE INDEX prompt_injection_members_by_injection ON prompt_injection_members(injection_id);
CREATE TABLE prompt_injection_backfill (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  after_rowid INTEGER,
  complete INTEGER NOT NULL CHECK (complete IN (0,1))
);
INSERT INTO prompt_injection_backfill VALUES (1,NULL,0);

CREATE TRIGGER prompt_injection_members_insert AFTER INSERT ON scheduler_prompt_injections
BEGIN
  DELETE FROM prompt_injection_members WHERE injection_id=NEW.id;
  INSERT OR IGNORE INTO prompt_injection_members
  SELECT member.value, NEW.id FROM json_each(NEW.activation_ids_json) member WHERE member.type='text';
END;
CREATE TRIGGER prompt_injection_members_update AFTER UPDATE OF activation_ids_json,id ON scheduler_prompt_injections
BEGIN
  DELETE FROM prompt_injection_members WHERE injection_id=OLD.id;
  INSERT OR IGNORE INTO prompt_injection_members
  SELECT member.value, NEW.id FROM json_each(NEW.activation_ids_json) member WHERE member.type='text';
END;
CREATE TRIGGER prompt_injection_members_delete AFTER DELETE ON scheduler_prompt_injections
BEGIN
  DELETE FROM prompt_injection_members WHERE injection_id=OLD.id;
END;
