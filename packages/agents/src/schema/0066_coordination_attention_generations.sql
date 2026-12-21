-- Cache validation for receipt-backed skips in the Project attention scan.
-- Ordinary activation and Run writes do not affect this generation.
CREATE TRIGGER coordination_requests_attention_insert AFTER INSERT ON coordination_requests
WHEN NEW.state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable')
BEGIN
  INSERT INTO collection_generations (name, generation)
  VALUES ('coordination-attention:project:' || NEW.project_id, 1)
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER coordination_requests_attention_update AFTER UPDATE OF id, project_id, state, updated_at, conversation_id, requester_agent_id, recipient_agent_id
ON coordination_requests
WHEN OLD.state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable') OR NEW.state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable')
BEGIN
  INSERT INTO collection_generations (name, generation)
  SELECT 'coordination-attention:project:' || OLD.project_id, 1 WHERE OLD.state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable')
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
  INSERT INTO collection_generations (name, generation)
  SELECT 'coordination-attention:project:' || NEW.project_id, 1
  WHERE NEW.state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable')
    AND (OLD.state NOT IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable') OR NEW.project_id <> OLD.project_id)
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER coordination_requests_attention_delete AFTER DELETE ON coordination_requests
WHEN OLD.state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable')
BEGIN
  INSERT INTO collection_generations (name, generation)
  VALUES ('coordination-attention:project:' || OLD.project_id, 1)
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER coordination_joins_attention_insert AFTER INSERT ON coordination_joins
WHEN NEW.state IN ('impossible', 'expired')
BEGIN
  INSERT INTO collection_generations (name, generation)
  VALUES ('coordination-attention:project:' || NEW.project_id, 1)
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER coordination_joins_attention_update AFTER UPDATE OF id, project_id, state, updated_at, conversation_id, owner_agent_id
ON coordination_joins
WHEN OLD.state IN ('impossible', 'expired') OR NEW.state IN ('impossible', 'expired')
BEGIN
  INSERT INTO collection_generations (name, generation)
  SELECT 'coordination-attention:project:' || OLD.project_id, 1 WHERE OLD.state IN ('impossible', 'expired')
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
  INSERT INTO collection_generations (name, generation)
  SELECT 'coordination-attention:project:' || NEW.project_id, 1
  WHERE NEW.state IN ('impossible', 'expired')
    AND (OLD.state NOT IN ('impossible', 'expired') OR NEW.project_id <> OLD.project_id)
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER coordination_joins_attention_delete AFTER DELETE ON coordination_joins
WHEN OLD.state IN ('impossible', 'expired')
BEGIN
  INSERT INTO collection_generations (name, generation)
  VALUES ('coordination-attention:project:' || OLD.project_id, 1)
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
END;

-- A new live owner or recipient can invalidate a retired-source skip.
-- Routine Agent telemetry and Chat recency do not change source eligibility.
CREATE TRIGGER agents_coordination_attention_insert AFTER INSERT ON agents
WHEN NEW.deleted_at IS NULL
BEGIN
  INSERT INTO collection_generations (name, generation)
  VALUES ('coordination-attention:project:' || NEW.project_id, 1)
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER agents_coordination_attention_restore AFTER UPDATE OF id, project_id, deleted_at ON agents
WHEN NEW.deleted_at IS NULL AND (OLD.deleted_at IS NOT NULL OR OLD.id <> NEW.id OR OLD.project_id <> NEW.project_id)
BEGIN
  INSERT INTO collection_generations (name, generation)
  VALUES ('coordination-attention:project:' || NEW.project_id, 1)
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER chats_coordination_attention_insert AFTER INSERT ON conversations
BEGIN
  INSERT INTO collection_generations (name, generation)
  VALUES ('coordination-attention:project:' || NEW.project_id, 1)
  ON CONFLICT(name) DO UPDATE SET generation = generation + 1;
END;
