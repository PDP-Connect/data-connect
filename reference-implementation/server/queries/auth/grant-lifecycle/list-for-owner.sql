-- @terminator: many
-- @cursor_field: grant_id
SELECT l.grant_id, l.client_id, l.ending, l.ended_at, l.instruction_id, l.accepted_at,
       l.effective_at, l.first_returned_at, l.receipt_reported_at, l.completed_reported_at,
       g.status AS current_status, g.expires_at, g.access_mode, g.consumed,
       0 AS rowid
FROM pdpp_lifecycle_grants AS l
LEFT JOIN grants AS g
  ON g.grant_id = l.grant_id AND g.subject_id = l.subject_id AND g.client_id = l.client_id
WHERE l.subject_id = ? AND l.grant_id IN (SELECT value FROM json_each(?))
ORDER BY l.grant_id
LIMIT ?
