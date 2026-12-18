CREATE TABLE assistant_intake_inputs (
  activation_id TEXT PRIMARY KEY REFERENCES agent_activations(id) ON DELETE CASCADE,
  engine_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  source_manifest_json TEXT NOT NULL CHECK (json_valid(source_manifest_json)),
  created_at TEXT NOT NULL
) WITHOUT ROWID;
