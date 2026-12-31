-- One private receipt per attempt. The mission projection remains unchanged
-- until the normal fenced transition publishes the candidate and result.
CREATE TABLE orch_pending_patches (
  run_id TEXT PRIMARY KEY REFERENCES orch_runs(id) ON DELETE CASCADE,
  document_json TEXT NOT NULL CHECK (json_valid(document_json))
) STRICT;

-- A successful publication, cancellation or recovery consumes the receipt in
-- the same transaction. A rollback keeps it available for restart.
CREATE TRIGGER orch_clear_pending_patch AFTER UPDATE OF state, fencing_token ON orch_runs
WHEN OLD.state = 'running' AND (NEW.state != 'running' OR NEW.fencing_token != OLD.fencing_token)
BEGIN
  DELETE FROM orch_pending_patches WHERE run_id = OLD.id;
END;
