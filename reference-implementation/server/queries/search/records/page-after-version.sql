-- @terminator: many
-- @cursor_field: version
-- One page of a stream's records changed after a position, no newer than the
-- pass's high-water mark. `version` is the stream-wide change sequence (every
-- upsert and delete takes the next number), so deleted rows are tombstones the
-- caller removes from the index. A version is not unique in the schema, so a
-- page resumes after (version, record_key): with a NULL record_key bound it
-- starts after the version alone. `version >= ?` repeats the bound of the next
-- line in the form that lets the index start there and not at the first record.
SELECT id, record_key, record_json, version, deleted
FROM records
WHERE connector_instance_id = ?
  AND stream = ?
  AND version >= ?
  AND (version > ? OR (? IS NOT NULL AND version = ? AND record_key > ?))
  AND version <= ?
ORDER BY version ASC, record_key ASC
LIMIT ?
