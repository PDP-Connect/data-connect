-- @terminator: exec
UPDATE pending_consents
SET status = 'denied', denied_at = ?, subject_id = COALESCE(?, subject_id)
WHERE device_code = ? AND status = 'pending'
  AND (? IS NULL OR (subject_id IS ? AND approval_review_revision IS ?))
