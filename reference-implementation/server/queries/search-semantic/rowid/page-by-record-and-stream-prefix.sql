-- @terminator: many
-- @cursor_field: rowid
SELECT rowid, scope_key FROM semantic_search_rowid
WHERE connector_id = ?
  AND connector_instance_id = ?
  AND record_key = ?
  AND scope_key COLLATE BINARY >= ?
  AND scope_key COLLATE BINARY < ?
  AND rowid > ?
  AND connector_instance_id NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
ORDER BY rowid ASC
LIMIT ?
