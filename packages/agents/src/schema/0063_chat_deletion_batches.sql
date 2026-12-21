CREATE TABLE IF NOT EXISTS chat_deletion_batches (
  id TEXT PRIMARY KEY,
  reviewed_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notified_at TEXT
);

CREATE INDEX IF NOT EXISTS chat_deletion_batches_pending
  ON chat_deletion_batches (created_at, id) WHERE notified_at IS NULL;

CREATE TABLE IF NOT EXISTS chat_deletion_batch_members (
  batch_id TEXT NOT NULL REFERENCES chat_deletion_batches (id),
  conversation_id TEXT NOT NULL,
  title TEXT NOT NULL,
  expected_agent_ids_json TEXT NOT NULL,
  refusal TEXT,
  PRIMARY KEY (batch_id, conversation_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS chat_deletion_batch_admitted_member
  ON chat_deletion_batch_members (conversation_id) WHERE refusal IS NULL;
