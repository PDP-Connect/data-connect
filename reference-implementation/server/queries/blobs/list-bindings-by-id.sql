-- @terminator: many
-- @cursor_field: record_key
-- One page of the records of one connection that reference a file, including
-- the record named on the `blobs` row at upload time. `GET /v1/blobs/:blob_id`
-- reads the references of each connection the caller may read, so the
-- records of other people or accounts that share the file never use up the page.
-- `id` is there for the page reader only. A page starts after the (stream, record_key) of the last row of the one before.
SELECT 0 AS id, connector_id, connector_instance_id, stream, record_key
FROM blob_bindings
WHERE blob_id = ? AND connector_instance_id = ? AND (stream, record_key) > (?, ?)
UNION
SELECT 0 AS id, connector_id, connector_instance_id, stream, record_key
FROM blobs
WHERE blob_id = ? AND connector_instance_id = ? AND (stream, record_key) > (?, ?)
ORDER BY stream, record_key, connector_id
LIMIT ?
