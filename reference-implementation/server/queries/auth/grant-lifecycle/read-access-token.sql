-- @terminator: one
SELECT subject_id, client_id, grant_id, package_id, expires_at,
       CASE WHEN revoked THEN 1 ELSE 0 END AS ended
FROM tokens
WHERE token_id = ? AND token_kind IN ('client', 'mcp_package') AND client_id IS NOT NULL
