-- @terminator: one
-- Read only the size of a content-addressed blob by primary key. Distinct
-- from `get-row-by-id.sql` (which also returns the raw bytes for
-- `GET /v1/blobs/:blob_id`) and `get-stored-by-id.sql` (post-INSERT
-- collision check) — this is the lean lookup for decorating a record's
-- `blob_ref.size_bytes` without pulling the blob's bytes into memory.
SELECT size_bytes
FROM blobs
WHERE blob_id = ?
  AND (
    connector_instance_id NOT IN (
      SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id <> ?
    )
    OR EXISTS (
      SELECT 1 FROM blob_bindings AS binding
      WHERE binding.blob_id = blobs.blob_id
        AND binding.connector_instance_id NOT IN (
          SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id <> ?
        )
    )
  )
