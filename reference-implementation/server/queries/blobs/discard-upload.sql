-- @terminator: exec
DELETE FROM blob_uploads WHERE upload_id = ? AND blob_id IS NULL
