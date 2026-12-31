-- @terminator: exec
UPDATE blob_uploads SET writer_until = ?
WHERE upload_id = ? AND blob_id IS NULL AND writer_until > 0
