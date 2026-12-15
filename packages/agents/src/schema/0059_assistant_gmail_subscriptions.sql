CREATE TABLE assistant_gmail_subscriptions (
  -- The derived agents rows are rebuilt during open.
  agent_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  start_cursor TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  notified_through TEXT NOT NULL,
  PRIMARY KEY (agent_id, grant_id)
);
