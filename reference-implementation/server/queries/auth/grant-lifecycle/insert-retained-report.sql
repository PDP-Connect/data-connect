-- @terminator: exec
INSERT INTO pdpp_lifecycle_retained_reports
  (report_id, instruction_id, subject_id, arrived_at, reported_at, retained_until, retention_basis, retention_scope)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
