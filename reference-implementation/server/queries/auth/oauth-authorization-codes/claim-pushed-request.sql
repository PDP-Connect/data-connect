-- @terminator: exec
UPDATE oauth_authorization_codes
SET pushed_request_claimed_at = ?
WHERE device_code = ? AND client_id = ? AND status = 'pending'
  AND pushed_request_claimed_at IS NULL AND expires_at > ?
