-- Automation rules owned by the daemon: the user's standing "type this into
-- these terminals when …" requests. The definition travels as JSON
-- (term-contracts AutomationSpec) so new trigger kinds need no migration;
-- status mirrors term-contracts AutomationStatus exactly (enums.rs keeps them
-- tied). Per-terminal progress lives in daemon memory only.
CREATE TABLE automation_rules (
  id TEXT PRIMARY KEY,
  spec_json TEXT NOT NULL CHECK (length(spec_json) BETWEEN 2 AND 65536),
  status TEXT NOT NULL CHECK (status IN ('active','paused','ended')),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
  ended_reason TEXT
) STRICT;

-- The boot load and the list read every row; pruning keeps the newest ended
-- rows by updated_at_ms.
CREATE INDEX automation_rules_status ON automation_rules(status, updated_at_ms);
