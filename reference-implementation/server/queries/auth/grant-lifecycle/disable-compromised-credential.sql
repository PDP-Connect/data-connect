-- @terminator: exec
UPDATE pdpp_lifecycle_credentials
SET disabled_at = COALESCE(disabled_at, ?)
WHERE token_digest = ? AND subject_id = ? AND client_id = ?
