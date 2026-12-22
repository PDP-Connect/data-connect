-- @terminator: exec
UPDATE pdpp_lifecycle_grants
SET receipt_reported_at = COALESCE(receipt_reported_at, ?)
WHERE grant_id = ? AND subject_id = ? AND instruction_id IS NOT NULL
