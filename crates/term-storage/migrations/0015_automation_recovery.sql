CREATE TABLE automation_epoch (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  generation INTEGER NOT NULL CHECK (generation >= 0)
) STRICT;
INSERT INTO automation_epoch VALUES (1, 0);

-- One latest decision per rule. Never store a review capability, command or prompt.
CREATE TABLE automation_recovery (
  rule_id TEXT PRIMARY KEY REFERENCES automation_rules(id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('expired','rejected','unconfirmed','submitted','inserted'))
) STRICT, WITHOUT ROWID;
