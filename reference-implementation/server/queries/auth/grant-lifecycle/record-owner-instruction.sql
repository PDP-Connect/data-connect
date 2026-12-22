-- @terminator: exec
UPDATE pdpp_lifecycle_grants
SET instruction_id = COALESCE(instruction_id, ?),
    accepted_at = COALESCE(accepted_at, ?),
    effective_at = COALESCE(effective_at, CASE WHEN instruction_id IS NULL THEN ? ELSE ended_at END)
WHERE grant_id = ? AND subject_id = ? AND ending IS NOT NULL AND ended_at IS NOT NULL
