-- @terminator: exec
-- Keeps the owner-delete mark of a connection id but frees its binding, for a
-- later connection of the same account: when the owner adds that account
-- again, and when that later connection is deleted and leaves its own mark.
-- Spec: openspec/changes/fix-owner-delete-resurrection.
UPDATE connector_instance_tombstones
SET source_binding_key = 'released_' || connector_instance_id
WHERE owner_subject_id = ?
  AND connector_id = ?
  AND source_kind = ?
  AND source_binding_key = ?
