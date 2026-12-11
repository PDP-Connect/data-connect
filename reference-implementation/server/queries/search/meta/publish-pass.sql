-- @terminator: exec
-- A full pass of the lexical index finished: publish the field fingerprint and
-- the saved position together. Neither is written earlier, so an aborted pass
-- leaves the old pair and the next pass sees the same mismatch again.
INSERT INTO lexical_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, updated_at, indexed_through_version)
VALUES(?, ?, ?, ?, ?, ?)
ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
  connector_id = excluded.connector_id,
  fields_fingerprint = excluded.fields_fingerprint,
  updated_at = excluded.updated_at,
  indexed_through_version = excluded.indexed_through_version
