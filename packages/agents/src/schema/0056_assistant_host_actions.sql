CREATE TABLE assistant_host_actions (
  task_id TEXT NOT NULL REFERENCES assistant_tasks(id) ON DELETE CASCADE,
  operation_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('outcome_unknown', 'succeeded', 'failed')),
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, operation_key)
) WITHOUT ROWID;
