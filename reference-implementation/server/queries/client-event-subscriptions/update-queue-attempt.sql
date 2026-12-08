-- @terminator: exec
UPDATE client_event_queue
SET attempt_count = ?, next_attempt_at = ?, status = ?, last_error = ?,
    delivery_claim_id = NULL, delivery_claim_until = NULL
WHERE queue_id = ? AND status = 'pending' AND delivery_claim_id = ? AND delivery_claim_until > ?
