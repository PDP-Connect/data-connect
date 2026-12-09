-- @terminator: one
SELECT fields_fingerprint, model_id, dimensions, distance_metric
FROM semantic_search_backfill_progress
WHERE connector_instance_id = ? AND stream = ?
  AND NOT EXISTS (
    SELECT 1 FROM connector_instances AS registered
    CROSS JOIN (SELECT ? AS person_id) AS scope
    WHERE registered.connector_instance_id = semantic_search_backfill_progress.connector_instance_id
      AND (scope.person_id IS NULL OR registered.owner_subject_id <> scope.person_id)
  )
