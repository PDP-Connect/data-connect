-- @terminator: one
-- The latest stored report, if it has the same content, on SQLite and PostgreSQL. An equal report behind a correction
-- is not a repeat: a later report that differs from the latest one corrects it.
SELECT latest.arrived_at
FROM (
  SELECT arrived_at, reported_at, retained_until, retention_basis, retention_scope
  FROM pdpp_lifecycle_retained_reports
  WHERE instruction_id = ? AND subject_id = ?
  ORDER BY arrived_at DESC, report_id DESC
  LIMIT 1
) AS latest
WHERE latest.reported_at = ? AND latest.retained_until = ?
  AND latest.retention_basis IS NOT DISTINCT FROM ? AND latest.retention_scope IS NOT DISTINCT FROM ?
