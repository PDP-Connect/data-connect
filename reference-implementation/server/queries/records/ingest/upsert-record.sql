-- @terminator: exec
-- Insert a fresh record or update its payload, version, and emitted_at
-- on conflict, clearing the soft-delete flags so a previously-deleted
-- (connector_instance_id, stream, record_key) can be re-ingested.
-- first_copied_at is written only by the INSERT branch (the server's own clock
-- at the first copy, never the envelope's emitted_at). DO UPDATE never sets it, so a later save, a re-save after a
-- soft delete and a history repair all keep the time the record was first copied.
INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, semantic_time, first_copied_at)
VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(connector_instance_id, stream, record_key) DO UPDATE SET
  connector_id = excluded.connector_id,
  record_json = excluded.record_json,
  emitted_at = excluded.emitted_at,
  version = excluded.version,
  semantic_time = excluded.semantic_time,
  deleted = 0,
  deleted_at = NULL
