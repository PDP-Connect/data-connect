-- @terminator: one
SELECT subject_id, client_id, grant_id, package_id, expires_at,
       CASE WHEN status = 'active' THEN 0 ELSE 1 END AS ended
FROM oauth_refresh_tokens
WHERE refresh_token_hash = ?
