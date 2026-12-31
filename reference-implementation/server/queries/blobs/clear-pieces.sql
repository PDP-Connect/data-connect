-- @terminator: exec
DELETE FROM blob_pieces WHERE upload_id = ? AND position IN (
  SELECT position FROM blob_pieces WHERE upload_id = ? ORDER BY position LIMIT ?
)
