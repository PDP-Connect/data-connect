-- @terminator: exec
-- Approve a request only while it is still pending and unexpired. A request that
-- closed (expired, denied, or out of wrong-code attempts) since it was read
-- changes nothing; the caller reads the zero change count as "not approved".
-- Expiry is judged by the statement's own clock, at write time (not by a time sampled earlier in the caller).
-- Binds: subject_id, token_id, approved_at, device_code.
UPDATE owner_device_auth
SET status = 'approved',
    subject_id = ?,
    token_id = ?,
    approved_at = ?
WHERE device_code = ?
  AND status = 'pending'
  AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
