-- @terminator: one
-- Count of live rows for one (connector_instance_id, stream). Teardown
-- reads it inside its fenced write transaction, summed over exactly the
-- streams being deleted, so the reported deleted count matches the
-- Postgres `deleted = FALSE` count for the same snapshot.
SELECT COUNT(*) AS count
FROM records
WHERE connector_instance_id = ? AND stream = ? AND deleted = 0
