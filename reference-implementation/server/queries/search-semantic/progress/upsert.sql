-- @terminator: exec
-- Saves where a full pass stands. With a NULL full_check_revision the pass
-- starts: it then answers the full check asked for at this moment (-1: none).
INSERT INTO semantic_search_backfill_progress(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at,
  indexed_identity, indexed_through_version, cursor_key, full_check_revision)
VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
  COALESCE(?, (SELECT d.revision - d.marks_since_full_check FROM search_index_dirty d
    WHERE d.connector_instance_id = ? AND d.stream = ? AND d.needs_full_check <> 0), -1))
ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
  connector_id         = excluded.connector_id,
  fields_fingerprint = excluded.fields_fingerprint,
  model_id           = excluded.model_id,
  dimensions         = excluded.dimensions,
  distance_metric    = excluded.distance_metric,
  updated_at         = excluded.updated_at,
  indexed_identity        = excluded.indexed_identity,
  indexed_through_version = excluded.indexed_through_version,
  cursor_key              = excluded.cursor_key,
  full_check_revision     = excluded.full_check_revision
