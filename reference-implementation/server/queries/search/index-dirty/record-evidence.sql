-- @terminator: exec
-- Diagnostic message only (write-path index maintenance failure). Never touches
-- attempts / next_attempt_at / dirty / revision, and skips a scope with nothing
-- dirty or one the operator parked.
UPDATE search_index_dirty SET last_error = ?
WHERE connector_instance_id = ? AND stream = ? AND dirty <> 0 AND operator_parked = 0
