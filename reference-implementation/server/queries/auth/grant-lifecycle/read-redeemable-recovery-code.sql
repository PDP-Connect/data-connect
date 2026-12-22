-- @terminator: one
SELECT subject_id, client_id, approval_json FROM pdpp_lifecycle_recovery_codes
WHERE code_digest = ? AND client_id = ? AND redirect_uri = ? AND code_challenge = ?
  AND expires_ms > ? AND consumed_ms IS NULL
