-- @terminator: one
-- Larger legacy rows use bounded slices. New large files have separate pieces.
SELECT blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256,
       CASE WHEN size_bytes <= 8388608 THEN data END AS data
FROM blobs
WHERE blob_id = ?
