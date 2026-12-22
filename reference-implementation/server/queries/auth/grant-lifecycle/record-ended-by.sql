-- @terminator: exec
UPDATE pdpp_lifecycle_grants SET ended_by = ?
WHERE grant_id = ? AND ending = 'revoked' AND ended_by IS NULL
