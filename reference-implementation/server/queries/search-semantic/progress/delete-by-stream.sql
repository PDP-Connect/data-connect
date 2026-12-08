-- @terminator: exec
DELETE FROM semantic_search_backfill_progress
WHERE connector_id = ? AND stream = ?
  AND connector_instance_id NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
