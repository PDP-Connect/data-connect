-- @terminator: one
SELECT upload_id FROM blob_uploads
WHERE blob_id IS NULL AND writer_until <= ?
ORDER BY writer_until, upload_id LIMIT 1
