-- @terminator: exec
-- Approve a request only while it is still pending and unexpired. A request that
-- closed (expired, denied, or out of wrong-code attempts) since it was read
-- changes nothing; the caller reads the zero change count as "not approved".
-- Binds: subject_id, token_id, approved_at, device_code, now.
UPDATE owner_device_auth
SET status = 'approved',
    subject_id = ?,
    token_id = ?,
    approved_at = ?
WHERE device_code = ?
  AND status = 'pending'
  AND expires_at > ?
