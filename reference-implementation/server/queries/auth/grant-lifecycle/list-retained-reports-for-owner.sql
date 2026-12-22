-- @terminator: many
-- @cursor_field: report_id
SELECT report_id, instruction_id, reported_at, retained_until, retention_basis, retention_scope,
       0 AS rowid
FROM pdpp_lifecycle_retained_reports
WHERE subject_id = ? AND instruction_id IN (SELECT value FROM json_each(?))
ORDER BY arrived_at, report_id
LIMIT ?
