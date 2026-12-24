-- @terminator: exec
UPDATE pdpp_lifecycle_grants SET ended_by = ?, ended_reason = ?
WHERE grant_id = ? AND ending = 'revoked' AND ended_by IS NULL
