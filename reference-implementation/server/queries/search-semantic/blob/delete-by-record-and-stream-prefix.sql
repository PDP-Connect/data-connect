-- @terminator: exec
DELETE FROM semantic_search_blob
WHERE connector_id = ?
  AND connector_instance_id = ?
  AND record_key = ?
  AND scope_key COLLATE BINARY >= ?
  AND scope_key COLLATE BINARY < ?
  AND connector_instance_id NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
