-- @terminator: one
SELECT rowid, input_identity FROM semantic_search_rowid
WHERE connector_instance_id = ? AND scope_key = ? AND record_key = ?
  AND connector_instance_id NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
