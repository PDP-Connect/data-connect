-- @terminator: exec
-- Toggle the enabled flag on an existing schedule without touching the
-- interval/jitter fields. Bumps updated_at so the projection reflects
-- the pause/resume action. A flip of `enabled` takes a fresh generation in
-- this same write (the right-hand sides read the old row).
UPDATE connector_schedules
SET generation = CASE WHEN enabled <> ? OR owner_assisted <> ? THEN ? ELSE generation END,
    enabled = ?, owner_assisted = ?, updated_at = ?
WHERE connector_instance_id = ?
