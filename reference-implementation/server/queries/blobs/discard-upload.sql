-- @terminator: exec
DELETE FROM blob_uploads WHERE upload_id = ? AND blob_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM blob_pieces WHERE upload_id = blob_uploads.upload_id)
