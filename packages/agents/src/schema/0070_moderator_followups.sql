CREATE TABLE moderator_followups (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  assignment_id TEXT NOT NULL,
  moderator_id TEXT NOT NULL,
  respondent_id TEXT NOT NULL,
  challenges_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('watching','reminded','report_due','reported','stopped','resolved')),
  reminder_activation_id TEXT,
  evidence_id TEXT,
  PRIMARY KEY(state,conversation_id,id)
) WITHOUT ROWID;
