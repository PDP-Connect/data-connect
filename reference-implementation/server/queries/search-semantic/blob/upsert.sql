-- @terminator: exec
-- Writes only for a connection that is not another person's: the last two
-- binds are the connection id again and the writing person.
INSERT INTO semantic_search_blob(connector_instance_id, connector_id, scope_key, record_key, embedding, input_identity)
SELECT ?, ?, ?, ?, ?, ?
WHERE ? NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
ON CONFLICT(connector_instance_id, scope_key, record_key) DO UPDATE SET
  connector_id = excluded.connector_id,
  embedding = excluded.embedding,
  input_identity = excluded.input_identity

WHERE semantic_search_blob.embedding IS NOT excluded.embedding
   OR semantic_search_blob.input_identity IS NOT excluded.input_identity
