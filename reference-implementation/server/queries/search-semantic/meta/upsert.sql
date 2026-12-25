-- @terminator: exec
-- A save passes NULL for the position, which then stays as it is.
INSERT INTO semantic_search_meta(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at,
  indexed_identity, indexed_through_version, full_check_revision)
VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
  connector_id         = excluded.connector_id,
  fields_fingerprint = excluded.fields_fingerprint,
  model_id           = excluded.model_id,
  dimensions         = excluded.dimensions,
  distance_metric    = excluded.distance_metric,
  updated_at         = excluded.updated_at,
  indexed_identity        = COALESCE(excluded.indexed_identity, semantic_search_meta.indexed_identity),
  indexed_through_version = COALESCE(excluded.indexed_through_version, semantic_search_meta.indexed_through_version),
  full_check_revision     = COALESCE(excluded.full_check_revision, semantic_search_meta.full_check_revision)
