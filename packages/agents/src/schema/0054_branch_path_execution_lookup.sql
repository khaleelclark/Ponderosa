-- Advancement and resource retirement prove paths for one execution.
CREATE INDEX branch_paths_execution_state ON branch_paths(execution_id, state);
