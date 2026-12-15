-- Agent catalog projections are rebuilt from the event log on startup.
-- Retirement survives that rebuild and is cleared by canonical deletion.
CREATE TABLE assistant_worker_retirements (
  agent_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  owner_agent_id TEXT NOT NULL,
  retired_at TEXT NOT NULL
) WITHOUT ROWID;
