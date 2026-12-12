-- A claim must survive daemon restarts and history truncation. Keep only
-- identifiers and discard them when the owning rule is deleted or pruned.
CREATE TABLE automation_fire_requests (
  request_id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX automation_fire_requests_rule ON automation_fire_requests(rule_id);
