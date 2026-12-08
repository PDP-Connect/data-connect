-- @terminator: exec
DELETE FROM semantic_search_blob
WHERE connector_id = ?
  AND connector_instance_id = ?
  AND record_key = ?
  AND scope_key COLLATE BINARY >= ?
  AND scope_key COLLATE BINARY < ?
  AND NOT EXISTS (
    SELECT 1 FROM connector_instances AS registered
    CROSS JOIN (SELECT ? AS person_id) AS scope
    WHERE registered.connector_instance_id = semantic_search_blob.connector_instance_id
      AND (scope.person_id IS NULL OR registered.owner_subject_id <> scope.person_id)
  )
