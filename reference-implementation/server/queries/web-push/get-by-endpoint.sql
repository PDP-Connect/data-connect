-- @terminator: one
SELECT id, owner_subject_id, endpoint, p256dh, auth, created_at, updated_at, revoked_at, last_success_at, last_failure_at, last_failure_reason, last_used_at, user_agent, platform, device_label, owner_session_hash, registration_revision, web_origin
FROM web_push_subscriptions
WHERE owner_subject_id = ? AND endpoint = ?
LIMIT 1
