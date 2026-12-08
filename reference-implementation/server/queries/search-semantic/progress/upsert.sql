-- @terminator: exec
-- Writes only for a connection that is not another person's: the last two
-- binds are the connection id again and the writing person.
INSERT INTO semantic_search_backfill_progress(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
SELECT ?, ?, ?, ?, ?, ?, ?, ?
WHERE ? NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
  connector_id         = excluded.connector_id,
  fields_fingerprint = excluded.fields_fingerprint,
  model_id           = excluded.model_id,
  dimensions         = excluded.dimensions,
  distance_metric    = excluded.distance_metric,
  updated_at         = excluded.updated_at
