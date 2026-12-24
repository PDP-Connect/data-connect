-- @terminator: exec_one
UPDATE pdpp_lifecycle_recovery_codes
SET consumed_ms = ?
WHERE code_digest = ? AND client_id = ? AND redirect_uri = ? AND code_challenge = ?
  AND expires_ms > ? AND consumed_ms IS NULL
RETURNING subject_id, client_id, approval_json
