-- @terminator: many
-- @bounded_by: small_enumeration_table
-- @table: web_push_subscriptions
-- @max_rows: 512
SELECT push.id, push.owner_subject_id, push.endpoint, push.p256dh, push.auth, push.created_at, push.updated_at, push.revoked_at, push.last_success_at, push.last_failure_at, push.last_failure_reason, push.last_used_at, push.user_agent, push.platform, push.device_label, push.owner_session_hash, push.registration_revision, push.web_origin
FROM web_push_subscriptions AS push
WHERE push.owner_subject_id = ?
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
ORDER BY push.updated_at DESC, push.id ASC
