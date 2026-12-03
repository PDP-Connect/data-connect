-- @terminator: exec
-- Apply a validated patch to an existing schedule row. Bumps updated_at
-- so the dashboard can show the most recent edit timestamp. A flip of
-- `enabled` takes a fresh generation in this same write (the right-hand
-- sides read the old row).
UPDATE connector_schedules
SET interval_seconds = ?, jitter_seconds = ?,
    generation = CASE WHEN enabled <> ? THEN ? ELSE generation END,
    enabled = ?, updated_at = ?
WHERE connector_instance_id = ?
