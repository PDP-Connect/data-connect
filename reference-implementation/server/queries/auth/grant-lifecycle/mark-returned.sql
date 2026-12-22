-- @terminator: exec
UPDATE pdpp_lifecycle_grants
SET first_returned_at = ?, effective_at = COALESCE(effective_at, ?)
WHERE grant_id = ? AND subject_id = ? AND instruction_id IS NOT NULL AND first_returned_at IS NULL
