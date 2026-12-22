-- @terminator: exec
UPDATE pending_consents
SET status = 'approved', subject_id = ?, approved_at = ?
WHERE device_code = ? AND status = 'pending' AND expires_at > ?
