-- @terminator: exec
UPDATE blob_uploads SET blob_id = ? WHERE upload_id = ? AND blob_id IS NULL
