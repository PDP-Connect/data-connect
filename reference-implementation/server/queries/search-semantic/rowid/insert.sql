-- @terminator: exec
-- Writes only for a connection that is not another person's: the last two
-- binds are the connection id again and the writing person.
INSERT INTO semantic_search_rowid(connector_instance_id, connector_id, scope_key, record_key, rowid, input_identity)
SELECT ?, ?, ?, ?, ?, ?
WHERE ? NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
