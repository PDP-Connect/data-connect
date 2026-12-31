-- @terminator: one
-- Read an older inline value once. A new large file has only a pointer to the exact upload we may read.
SELECT b.blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256,
       CASE WHEN u.upload_id IS NULL THEN b.data END AS data, u.upload_id
FROM blobs b LEFT JOIN blob_uploads u ON u.blob_id = b.blob_id
WHERE b.blob_id = ?
