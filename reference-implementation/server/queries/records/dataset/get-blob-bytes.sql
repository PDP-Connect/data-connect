-- @terminator: one
-- Total bytes stored for the person's connections. Blobs are not soft-deleted.
SELECT COALESCE(SUM(size_bytes), 0) AS blob_bytes
FROM blobs
WHERE connector_instance_id IN (
  SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?
)
