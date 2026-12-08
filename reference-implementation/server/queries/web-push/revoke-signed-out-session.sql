-- @terminator: exec
UPDATE web_push_subscriptions
SET revoked_at = ?,
    updated_at = ?,
    registration_revision = ?
WHERE owner_subject_id = ?
  AND revoked_at IS NULL
  AND (owner_session_hash = ? OR owner_session_hash IS NULL)
