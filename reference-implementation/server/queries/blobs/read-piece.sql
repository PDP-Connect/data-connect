-- @terminator: one
-- The visible record may belong to a different connection than the first writer.
SELECT CASE WHEN b.data IS NULL THEN p.data ELSE substr(b.data, ?, ?) END AS data
FROM blobs b
JOIN connector_instances i ON i.connector_instance_id = ? AND i.owner_subject_id = ?
LEFT JOIN blob_uploads u ON u.blob_id = b.blob_id
LEFT JOIN blob_pieces p ON p.upload_id = u.upload_id AND p.position = ?
WHERE b.blob_id = ? AND (b.connector_instance_id = i.connector_instance_id OR EXISTS (
  SELECT 1 FROM blob_bindings r WHERE r.blob_id = b.blob_id AND r.connector_instance_id = i.connector_instance_id
))
