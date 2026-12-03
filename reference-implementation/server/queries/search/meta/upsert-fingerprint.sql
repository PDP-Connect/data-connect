-- @terminator: exec
-- Ingest records that the stream participates. An existing fingerprint is kept:
-- it says which fields the saved position was built under, and only a finished
-- pass (publish-pass.sql) may change it.
INSERT INTO lexical_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, updated_at)
VALUES(?, ?, ?, ?, ?)
ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
  connector_id = excluded.connector_id,
  updated_at = excluded.updated_at
