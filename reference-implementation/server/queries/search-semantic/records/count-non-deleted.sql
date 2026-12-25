-- @terminator: one
-- The live records that changed after a version.
SELECT COUNT(*) AS n
FROM records
WHERE connector_instance_id = ? AND stream = ? AND deleted = 0 AND version > ?
