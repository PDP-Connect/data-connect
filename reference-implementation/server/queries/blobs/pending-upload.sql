-- @terminator: one
SELECT upload_id, writer_pid FROM blob_uploads WHERE blob_id IS NULL AND upload_id > ? ORDER BY upload_id LIMIT 1
