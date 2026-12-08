-- @terminator: one
SELECT fields_fingerprint, model_id, dimensions, distance_metric
FROM semantic_search_backfill_progress
WHERE connector_instance_id = ? AND stream = ?
  AND connector_instance_id NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
