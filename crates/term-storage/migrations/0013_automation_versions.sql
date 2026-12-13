-- A single unpublished new rule, plus one bounded version book per rule.
CREATE TABLE automation_versions (
  slot TEXT PRIMARY KEY,
  rule_id TEXT UNIQUE REFERENCES automation_rules(id) ON DELETE CASCADE,
  book TEXT NOT NULL CHECK(length(book) BETWEEN 2 AND 1048576),
  CHECK ((rule_id IS NULL AND slot = 'new') OR (rule_id IS NOT NULL AND slot = rule_id))
) STRICT;
