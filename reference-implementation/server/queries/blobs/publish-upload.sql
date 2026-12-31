-- @terminator: exec
UPDATE blob_uploads SET blob_id = ?, writer_until = 0
WHERE upload_id = ? AND blob_id IS NULL AND writer_until > 0
