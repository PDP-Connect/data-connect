-- @terminator: exec
-- Give one schedule a fresh generation (a scheduler stop). Automatic runs
-- admitted under the old generation can no longer start.
UPDATE connector_schedules
SET generation = ?
WHERE connector_instance_id = ?
