-- @terminator: one
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM web_push_subscriptions AS push
  WHERE push.id = ?
    AND push.owner_subject_id = ?
    AND push.owner_session_hash IS ?
    AND push.registration_revision = ?
    AND push.revoked_at IS NULL
    AND (
      push.owner_session_hash IS NULL
      OR EXISTS (
        SELECT 1 FROM owner_sessions AS session
        WHERE session.id_hash = push.owner_session_hash
          AND session.subject_id = push.owner_subject_id
          AND session.revoked_at IS NULL
      )
    )
) THEN 1 ELSE 0 END AS eligible
