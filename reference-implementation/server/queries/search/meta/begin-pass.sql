-- @terminator: exec
-- A full pass of the lexical index starts: publish the field fingerprint and
-- restart the saved position at 0. A later attempt resumes from the position.
INSERT INTO lexical_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, updated_at, indexed_through_version)
VALUES(?, ?, ?, ?, ?, 0)
ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
  connector_id = excluded.connector_id,
  fields_fingerprint = excluded.fields_fingerprint,
  updated_at = excluded.updated_at,
  indexed_through_version = 0
