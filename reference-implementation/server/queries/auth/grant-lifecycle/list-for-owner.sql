-- @terminator: many
-- @cursor_field: grant_id
SELECT asked.value AS grant_id, l.ending, l.ended_at, l.ended_by, l.ended_reason, l.owner_kept_at, l.instruction_id, l.accepted_at,
       l.effective_at, l.first_returned_at, l.receipt_reported_at, l.receipt_recorded_at,
       l.completed_reported_at, l.completed_recorded_at,
       g.status AS current_status, g.expires_at, g.access_mode, g.consumed,
       0 AS rowid
FROM json_each(?) AS asked
LEFT JOIN pdpp_lifecycle_grants AS l ON l.grant_id = asked.value AND l.subject_id = ?
LEFT JOIN grants AS g ON g.grant_id = asked.value AND g.subject_id = ?
WHERE l.grant_id IS NOT NULL OR g.grant_id IS NOT NULL
ORDER BY asked.value
LIMIT ?
