-- @terminator: exec
UPDATE connector_instance_credentials
SET
  status = 'rejected',
  rejected_at = ?,
  rejection_reason = ?,
  revoked_at = NULL,
  state_change_json = ?
WHERE connector_instance_id = ?
  AND owner_subject_id = ?
  AND status <> 'revoked';
