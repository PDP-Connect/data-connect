-- @terminator: one
-- The newest change number of a stream (live or deleted). The lexical index
-- is complete when its saved position equals this.
SELECT COALESCE(MAX(version), 0) AS max_version
FROM records
WHERE connector_instance_id = ? AND stream = ?
