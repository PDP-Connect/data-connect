-- @terminator: iterate
-- @cursor_field: record_key
-- Live records for one (connector_instance_id, stream) ordered by
-- record_key, from a given key on ('' is before every key). Consumed by
-- listRowsForAggregation in server/storage-backend.ts, which reads for a
-- short turn, closes the iterator, and starts again at the last key it
-- read, so that other requests get in between. There is no cap, because
-- a count must see every visible row to be correct.
SELECT record_key, record_json
FROM records
WHERE connector_instance_id = ?
  AND stream = ?
  AND deleted = 0
  AND record_key >= ?
ORDER BY record_key ASC
