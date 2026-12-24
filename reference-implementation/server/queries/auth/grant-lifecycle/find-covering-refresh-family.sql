-- @terminator: one
-- Whether a refresh-token family that still works covers the grant or package an access token was issued for.
SELECT family_id
FROM oauth_refresh_tokens
WHERE subject_id = ? AND client_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
  AND (grant_id = ? OR package_id = ?
       OR package_id IN (SELECT package_id FROM grant_package_members WHERE grant_id = ? AND status = 'active'))
ORDER BY family_id
LIMIT 1
