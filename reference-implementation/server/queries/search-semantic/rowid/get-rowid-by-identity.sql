-- @terminator: one
SELECT rowid, input_identity FROM semantic_search_rowid
WHERE connector_instance_id = ? AND scope_key = ? AND record_key = ?
  AND NOT EXISTS (
    SELECT 1 FROM connector_instances AS registered
    CROSS JOIN (SELECT ? AS person_id) AS scope
    WHERE registered.connector_instance_id = semantic_search_rowid.connector_instance_id
      AND (scope.person_id IS NULL OR registered.owner_subject_id <> scope.person_id)
  )
