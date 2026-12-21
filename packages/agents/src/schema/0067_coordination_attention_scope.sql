DROP INDEX coordination_requests_project_attention;
DROP INDEX coordination_joins_project_attention;

-- Seek across exact source scopes without scanning terminal rows for a
-- deleted Chat. Chatless records include the owners used by retirement checks.
CREATE INDEX coordination_requests_attention_scope
  ON coordination_requests(project_id,
    json_array(conversation_id, CASE WHEN conversation_id IS NULL THEN requester_agent_id END,
      CASE WHEN conversation_id IS NULL THEN recipient_agent_id END), updated_at DESC, id DESC)
  WHERE state IN ('blocked', 'failed', 'outcome_unknown', 'expired', 'recipient_unavailable');

CREATE INDEX coordination_joins_attention_scope
  ON coordination_joins(project_id,
    json_array(conversation_id, CASE WHEN conversation_id IS NULL THEN owner_agent_id END), updated_at DESC, id DESC)
  WHERE state IN ('impossible', 'expired');
