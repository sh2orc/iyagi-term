-- Who sent the terminal input that arrived over the daemon's connections, counted per minute
-- and terminal: a person at this computer ('local') or a paired device ('remote'). Never the
-- text itself, only how many inputs and how many bytes. Kept for a bounded number of days.
CREATE TABLE input_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  minute_ms INTEGER NOT NULL CHECK (minute_ms >= 0),
  session_id TEXT NOT NULL,
  workload_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('local', 'remote')),
  device_id TEXT,
  inputs INTEGER NOT NULL CHECK (inputs > 0),
  bytes INTEGER NOT NULL CHECK (bytes >= 0)
) STRICT;
CREATE INDEX input_sources_minute ON input_sources(minute_ms);
