-- @terminator: exec
-- Records that this connector-instance IDENTITY was owner-deleted. Run
-- inside the SAME cascade transaction as the connector_instances row
-- removal, immediately before it and after release-tombstone-binding.sql, so
-- that an earlier deleted connection of the same account keeps its own mark.
-- An id has one mark: the newest.
-- Spec: openspec/changes/fix-owner-delete-resurrection.
INSERT INTO connector_instance_tombstones(
  connector_instance_id,
  owner_subject_id,
  connector_id,
  source_kind,
  source_binding_key,
  deleted_at
)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(connector_instance_id) DO UPDATE SET
  owner_subject_id = excluded.owner_subject_id,
  connector_id = excluded.connector_id,
  source_kind = excluded.source_kind,
  source_binding_key = excluded.source_binding_key,
  deleted_at = excluded.deleted_at;
