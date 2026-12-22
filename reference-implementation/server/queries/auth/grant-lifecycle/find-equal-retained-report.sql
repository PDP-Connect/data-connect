-- @terminator: one
-- The first stored report with the same content, on SQLite and PostgreSQL.
SELECT arrived_at
FROM pdpp_lifecycle_retained_reports
WHERE instruction_id = ? AND subject_id = ? AND reported_at = ? AND retained_until = ?
  AND retention_basis IS NOT DISTINCT FROM ? AND retention_scope IS NOT DISTINCT FROM ?
ORDER BY arrived_at, report_id
LIMIT 1
