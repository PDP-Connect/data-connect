-- @terminator: exec
-- Writes only for a connection that is not another person's: the last two
-- binds are the connection id again and the writing person.
INSERT INTO semantic_search_rowid(connector_instance_id, connector_id, scope_key, record_key, rowid, input_identity)
SELECT ?, ?, ?, ?, ?, ?
WHERE NOT EXISTS (
    SELECT 1 FROM connector_instances AS registered
    CROSS JOIN (SELECT ? AS connection_id, ? AS person_id) AS scope
    WHERE registered.connector_instance_id = scope.connection_id
      AND (scope.person_id IS NULL OR registered.owner_subject_id <> scope.person_id)
  )
