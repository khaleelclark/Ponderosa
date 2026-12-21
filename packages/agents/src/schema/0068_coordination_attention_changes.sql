-- The previous Project generation invalidation is superseded by exact changes.
DROP TRIGGER coordination_requests_attention_insert;
DROP TRIGGER coordination_requests_attention_update;
DROP TRIGGER coordination_requests_attention_delete;
DROP TRIGGER coordination_joins_attention_insert;
DROP TRIGGER coordination_joins_attention_update;
DROP TRIGGER coordination_joins_attention_delete;
DROP TRIGGER agents_coordination_attention_insert;
DROP TRIGGER agents_coordination_attention_restore;
DROP TRIGGER chats_coordination_attention_insert;

-- This is a coalescing work queue, not a copy of candidate history.
CREATE TABLE coordination_attention_changes (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('request', 'join', 'owner', 'chat')),
  target_id TEXT NOT NULL,
  UNIQUE(project_id, kind, target_id)
);
CREATE INDEX coordination_attention_changes_project ON coordination_attention_changes(project_id, sequence);

CREATE INDEX coordination_requests_attention_requester ON coordination_requests(project_id, requester_agent_id, id)
  WHERE state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable');
CREATE INDEX coordination_requests_attention_chatless_recipient ON coordination_requests(project_id, recipient_agent_id, id)
  WHERE conversation_id IS NULL AND state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable');
CREATE INDEX coordination_joins_attention_owner ON coordination_joins(project_id, owner_agent_id, id)
  WHERE state IN ('impossible', 'expired');

CREATE TRIGGER coordination_attention_request_created AFTER INSERT ON coordination_requests
WHEN NEW.state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable')
BEGIN
  INSERT INTO coordination_attention_changes(project_id,kind,target_id)
  VALUES (NEW.project_id,'request',NEW.id)
  ON CONFLICT(project_id,kind,target_id) DO UPDATE SET sequence=excluded.sequence;
END;
CREATE TRIGGER coordination_attention_request_changed
AFTER UPDATE OF id, project_id, conversation_id, requester_agent_id, recipient_agent_id, state, updated_at, superseded_by_request_id ON coordination_requests
WHEN NEW.state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable')
BEGIN
  INSERT INTO coordination_attention_changes(project_id,kind,target_id)
  VALUES (NEW.project_id,'request',NEW.id)
  ON CONFLICT(project_id,kind,target_id) DO UPDATE SET sequence=excluded.sequence;
END;
CREATE TRIGGER coordination_attention_join_created AFTER INSERT ON coordination_joins
WHEN NEW.state IN ('impossible', 'expired')
BEGIN
  INSERT INTO coordination_attention_changes(project_id,kind,target_id)
  VALUES (NEW.project_id,'join',NEW.id)
  ON CONFLICT(project_id,kind,target_id) DO UPDATE SET sequence=excluded.sequence;
END;
CREATE TRIGGER coordination_attention_join_changed
AFTER UPDATE OF id, project_id, conversation_id, owner_agent_id, state, updated_at ON coordination_joins
WHEN NEW.state IN ('impossible', 'expired')
BEGIN
  INSERT INTO coordination_attention_changes(project_id,kind,target_id)
  VALUES (NEW.project_id,'join',NEW.id)
  ON CONFLICT(project_id,kind,target_id) DO UPDATE SET sequence=excluded.sequence;
END;

CREATE TRIGGER coordination_attention_owner_created AFTER INSERT ON agents
WHEN NEW.deleted_at IS NULL
BEGIN
  INSERT INTO coordination_attention_changes(project_id,kind,target_id)
  VALUES (NEW.project_id,'owner',NEW.id)
  ON CONFLICT(project_id,kind,target_id) DO UPDATE SET sequence=excluded.sequence;
END;
CREATE TRIGGER coordination_attention_owner_changed
AFTER UPDATE OF id, project_id, conversation_id, deleted_at ON agents
WHEN OLD.id IS NOT NEW.id OR OLD.project_id IS NOT NEW.project_id OR
     OLD.conversation_id IS NOT NEW.conversation_id OR OLD.deleted_at IS NOT NEW.deleted_at
BEGIN
  INSERT INTO coordination_attention_changes(project_id,kind,target_id)
  VALUES (OLD.project_id,'owner',OLD.id),(NEW.project_id,'owner',NEW.id)
  ON CONFLICT(project_id,kind,target_id) DO UPDATE SET sequence=excluded.sequence;
END;
CREATE TRIGGER coordination_attention_owner_deleted AFTER DELETE ON agents
BEGIN
  INSERT INTO coordination_attention_changes(project_id,kind,target_id)
  VALUES (OLD.project_id,'owner',OLD.id)
  ON CONFLICT(project_id,kind,target_id) DO UPDATE SET sequence=excluded.sequence;
END;

-- A pending receipt can release its hold without a candidate key changing.
CREATE TRIGGER coordination_attention_chat_deletion_released AFTER DELETE ON conversation_deletion_receipts
WHEN OLD.canonical_deletion_completed = 0 AND
     EXISTS (SELECT 1 FROM conversations WHERE id=OLD.conversation_id AND project_id=OLD.project_id)
BEGIN
  INSERT INTO coordination_attention_changes(project_id,kind,target_id)
  VALUES (OLD.project_id,'chat',OLD.conversation_id)
  ON CONFLICT(project_id,kind,target_id) DO UPDATE SET sequence=excluded.sequence;
END;
