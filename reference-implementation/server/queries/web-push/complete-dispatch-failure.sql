-- @terminator: exec
UPDATE web_push_subscriptions
SET last_failure_at = ?,
    last_failure_reason = ?,
    last_used_at = ?,
    revoked_at = COALESCE(?, revoked_at),
    updated_at = ?
WHERE id = ?
  AND owner_subject_id = ?
  AND owner_session_hash IS ?
  AND registration_revision = ?
  AND revoked_at IS NULL
  AND (
    owner_session_hash IS NULL
    OR EXISTS (
      SELECT 1 FROM owner_sessions AS session
      WHERE session.id_hash = web_push_subscriptions.owner_session_hash
        AND session.subject_id = web_push_subscriptions.owner_subject_id
        AND session.revoked_at IS NULL
    )
  )
