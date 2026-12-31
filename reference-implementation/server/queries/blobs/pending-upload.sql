-- @terminator: one
SELECT upload_id FROM blob_uploads
WHERE blob_id IS NULL AND writer_until <= ?
  AND upload_id NOT IN (SELECT value FROM json_each(?))
ORDER BY writer_until, upload_id LIMIT 1
