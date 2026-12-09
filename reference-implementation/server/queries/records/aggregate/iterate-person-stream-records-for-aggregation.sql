-- @terminator: iterate
-- @cursor_field: record_key
-- Stream one person's live records for a connection and stream, ordered by
-- record_key. Consumed by `aggregateRecords` to compute count / sum /
-- min / max / group_by aggregations in JS — the iterator is exhausted
-- on every aggregation request. Pagination is the caller's
-- responsibility; the wrapper does not impose a cap because the
-- aggregation must see every visible row to be correct.
SELECT record_key, record_json
FROM records
WHERE connector_instance_id = ?
  AND stream = ?
  AND deleted = 0
  AND connector_instance_id NOT IN (
    SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id <> ?
  )
ORDER BY record_key ASC
