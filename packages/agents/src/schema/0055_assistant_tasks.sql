-- Identity projections are rebuilt on startup. Durable tasks follow the
-- canonical Agent, Chat and Project deletion transactions instead.
CREATE TABLE assistant_tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  communication_id TEXT NOT NULL,
  authored_json TEXT NOT NULL,
  details_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','waiting','paused','cancelled','completed')),
  revision INTEGER NOT NULL DEFAULT 0,
  wake_sequence INTEGER NOT NULL DEFAULT 0,
  wake_activation_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agent_id, conversation_id, communication_id)
);
CREATE INDEX assistant_tasks_owner ON assistant_tasks (agent_id, conversation_id, updated_at DESC, id);

CREATE TABLE assistant_task_watches (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES assistant_tasks(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('request','decision','execution','external')),
  target_id TEXT NOT NULL,
  input_json TEXT NOT NULL,
  next_check_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, input_json)
);
CREATE INDEX assistant_task_watch_target ON assistant_task_watches (target_kind, target_id, task_id);

CREATE TABLE assistant_task_watch_evidence (
  id TEXT PRIMARY KEY,
  watch_id TEXT NOT NULL REFERENCES assistant_task_watches(id) ON DELETE CASCADE,
  transition_key TEXT NOT NULL,
  state TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  activation_id TEXT,
  recorded_at TEXT NOT NULL,
  UNIQUE (watch_id, transition_key)
);
CREATE INDEX assistant_task_pending_evidence ON assistant_task_watch_evidence (watch_id) WHERE activation_id IS NULL;
