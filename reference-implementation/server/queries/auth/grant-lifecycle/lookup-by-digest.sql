-- @terminator: many
-- @cursor_field: grant_id
SELECT c.subject_id, c.client_id, c.token_kind, c.disabled_at,
       l.grant_id, l.ending, l.ended_at, l.instruction_id, l.accepted_at,
       l.effective_at, l.first_returned_at, l.receipt_reported_at, l.completed_reported_at,
       g.status AS current_status, g.expires_at, g.access_mode, g.consumed,
       0 AS rowid
FROM pdpp_lifecycle_credentials AS c
JOIN pdpp_lifecycle_credential_grants AS b
  ON b.token_digest = c.token_digest AND b.subject_id = c.subject_id AND b.client_id = c.client_id
JOIN pdpp_lifecycle_grants AS l
  ON l.grant_id = b.grant_id AND l.subject_id = b.subject_id AND l.client_id = b.client_id
LEFT JOIN grants AS g
  ON g.grant_id = l.grant_id AND g.subject_id = l.subject_id AND g.client_id = l.client_id
WHERE c.token_digest = ?
ORDER BY b.grant_id
LIMIT ?
