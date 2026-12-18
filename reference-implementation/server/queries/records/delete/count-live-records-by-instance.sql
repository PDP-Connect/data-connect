-- @terminator: one
-- Count of live rows across all streams for one connector_instance_id.
-- Teardown and the reconcile checkpoint read it inside their fenced write
-- transaction so the reported deleted count matches the Postgres
-- `deleted = FALSE` count and never double-counts under concurrent
-- invalidations.
SELECT COUNT(*) AS count
FROM records
WHERE connector_instance_id = ? AND deleted = 0
