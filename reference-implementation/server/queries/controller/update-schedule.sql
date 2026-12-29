-- @terminator: exec
-- Apply a validated patch to an existing schedule row. Bumps updated_at
-- so the dashboard can show the most recent edit timestamp. Every edit
-- takes a fresh generation in this same write: an automatic run queued
-- under the old schedule must not start under the edited one.
UPDATE connector_schedules
SET interval_seconds = ?, jitter_seconds = ?,
    generation = ?,
    enabled = ?, owner_assisted = ?, updated_at = ?
WHERE connector_instance_id = ?
