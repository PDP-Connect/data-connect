-- @terminator: exec
UPDATE pdpp_lifecycle_grants
SET receipt_recorded_at = CASE WHEN receipt_reported_at IS NULL THEN ? ELSE receipt_recorded_at END,
    receipt_reported_at = COALESCE(receipt_reported_at, ?)
WHERE grant_id = ? AND subject_id = ? AND instruction_id IS NOT NULL
