-- @terminator: many
-- @cursor_field: report_id
SELECT r.report_id, r.instruction_id, r.arrived_at, r.reported_at, r.retained_until, r.retention_basis, r.retention_scope,
       0 AS rowid
FROM json_each(?) AS asked
JOIN pdpp_lifecycle_retained_reports AS r ON r.instruction_id = asked.value AND r.subject_id = ?
ORDER BY r.arrived_at, r.report_id
LIMIT ?
