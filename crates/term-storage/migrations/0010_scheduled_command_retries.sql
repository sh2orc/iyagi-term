-- Preserve the original fire_at_ms ordering while an attempt waits to retry.
ALTER TABLE scheduled_commands
  ADD COLUMN retry_at_ms INTEGER CHECK (retry_at_ms IS NULL OR retry_at_ms >= 0);
