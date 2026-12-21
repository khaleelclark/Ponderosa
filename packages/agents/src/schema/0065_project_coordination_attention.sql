DROP INDEX IF EXISTS coordination_requests_attention;
DROP INDEX IF EXISTS coordination_joins_attention;

CREATE INDEX IF NOT EXISTS coordination_requests_project_attention
  ON coordination_requests(project_id, updated_at DESC, id DESC)
  WHERE state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable');

CREATE INDEX IF NOT EXISTS coordination_joins_project_attention
  ON coordination_joins(project_id, updated_at DESC, id DESC)
  WHERE state IN ('impossible', 'expired');
