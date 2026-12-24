-- @terminator: one
SELECT l.subject_id, l.ending, l.ended_at, l.instruction_id, l.accepted_at, l.effective_at,
       g.status AS current_status, g.expires_at, g.access_mode, g.consumed,
       (SELECT t.expires_at FROM tokens AS t
         WHERE t.grant_id = l.grant_id AND t.token_kind = 'client'
         ORDER BY t.created_at, t.token_id LIMIT 1) AS window_ends_at
FROM pdpp_lifecycle_grants AS l
LEFT JOIN grants AS g
  ON g.grant_id = l.grant_id AND g.subject_id = l.subject_id AND g.client_id = l.client_id
WHERE l.grant_id = ? AND l.client_id = ?
