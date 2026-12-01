-- @terminator: exec
UPDATE pending_consents
SET status = 'denied', denied_at = ?
WHERE device_code = ? AND status = 'pending'
  AND (NOT ? OR (subject_id IS ? AND approval_review_revision IS ?))
