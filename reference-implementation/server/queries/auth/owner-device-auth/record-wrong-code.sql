-- @terminator: exec
-- Count one wrong user code against a pending request, in one statement. The row
-- changes only while it is still pending, unexpired and under the limit; the
-- limit-th wrong code moves it to 'expired' in the same statement, so a later
-- approval (a conditional update on 'pending') cannot also win.
-- Expiry is judged by the statement's own clock, at write time.
-- Binds: limit, approval_id, limit.
UPDATE owner_device_auth
SET wrong_attempts = wrong_attempts + 1,
    status = CASE WHEN wrong_attempts + 1 >= ? THEN 'expired' ELSE status END
WHERE approval_id = ?
  AND status = 'pending'
  AND wrong_attempts < ?
  AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
