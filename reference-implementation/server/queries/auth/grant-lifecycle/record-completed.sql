-- @terminator: exec
UPDATE pdpp_lifecycle_grants
SET completed_reported_at = COALESCE(completed_reported_at, ?)
WHERE grant_id = ? AND subject_id = ? AND instruction_id IS NOT NULL
