-- @terminator: exec
UPDATE web_push_subscriptions
SET revoked_at = ?,
    updated_at = ?,
    registration_revision = ?
WHERE owner_subject_id = ?
  AND endpoint = ?
