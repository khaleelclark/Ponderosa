CREATE INDEX branch_checkpoints_pending_audit ON branch_checkpoints(id) WHERE audit_published = 0;
