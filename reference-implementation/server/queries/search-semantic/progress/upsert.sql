-- @terminator: exec
-- Writes only for a connection that is not another person's: the last two
-- binds are the connection id again and the writing person.
INSERT INTO semantic_search_backfill_progress(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
SELECT ?, ?, ?, ?, ?, ?, ?, ?
WHERE NOT EXISTS (
    SELECT 1 FROM connector_instances AS registered
    CROSS JOIN (SELECT ? AS connection_id, ? AS person_id) AS scope
    WHERE registered.connector_instance_id = scope.connection_id
      AND (scope.person_id IS NULL OR registered.owner_subject_id <> scope.person_id)
  )
ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
  connector_id         = excluded.connector_id,
  fields_fingerprint = excluded.fields_fingerprint,
  model_id           = excluded.model_id,
  dimensions         = excluded.dimensions,
  distance_metric    = excluded.distance_metric,
  updated_at         = excluded.updated_at
