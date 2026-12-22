-- @terminator: exec
UPDATE pdpp_lifecycle_credentials
SET disabled_at = COALESCE(disabled_at, ?)
WHERE subject_id = ? AND client_id = ?
  AND token_digest IN (
    SELECT token_digest FROM pdpp_lifecycle_credential_grants
    WHERE grant_id = ? AND subject_id = ? AND client_id = ?
  )
