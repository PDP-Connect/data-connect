-- @terminator: exec
INSERT INTO web_push_subscriptions(
  id, owner_subject_id, endpoint, p256dh, auth, created_at, updated_at, revoked_at,
  user_agent, platform, device_label, owner_session_hash, registration_revision, web_origin
) VALUES(?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
ON CONFLICT(owner_subject_id, endpoint) DO UPDATE SET
  p256dh = excluded.p256dh,
  auth = excluded.auth,
  updated_at = excluded.updated_at,
  revoked_at = NULL,
  user_agent = excluded.user_agent,
  platform = excluded.platform,
  device_label = excluded.device_label,
  owner_session_hash = excluded.owner_session_hash,
  registration_revision = excluded.registration_revision,
  web_origin = COALESCE(excluded.web_origin, web_push_subscriptions.web_origin)
