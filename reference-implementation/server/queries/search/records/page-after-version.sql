-- @terminator: many
-- @cursor_field: version
-- One page of a stream's records changed after a position. `version` is the
-- stream-wide change sequence (every upsert and delete takes the next number),
-- so deleted rows are tombstones the caller removes from the index.
SELECT id, record_key, record_json, version, deleted
FROM records
WHERE connector_instance_id = ?
  AND stream = ?
  AND version > ?
ORDER BY version ASC
LIMIT ?
