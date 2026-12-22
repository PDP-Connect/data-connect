-- @terminator: exec
UPDATE pdpp_lifecycle_grants
SET completed_recorded_at = CASE WHEN completed_reported_at IS NULL THEN ? ELSE completed_recorded_at END,
    completed_reported_at = COALESCE(completed_reported_at, ?)
WHERE grant_id = ? AND subject_id = ? AND instruction_id IS NOT NULL
