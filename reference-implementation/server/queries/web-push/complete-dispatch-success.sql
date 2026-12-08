-- @terminator: exec
UPDATE web_push_subscriptions
SET last_success_at = ?,
    last_used_at = ?,
    last_failure_reason = NULL,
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
