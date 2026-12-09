-- Existing snapshots have no exact capture timestamp; keep their value unknown.
ALTER TABLE branch_unit_snapshots ADD COLUMN captured_at TEXT;
