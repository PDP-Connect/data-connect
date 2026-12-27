-- @terminator: exec
-- Model readiness changes only the semantic retry, not the content mark.
UPDATE search_index_dirty
SET attempts = 0,
    next_attempt_at = NULL,
    last_error = NULL,
    words_checked_revision = CASE WHEN words_checked_revision = revision THEN revision + 1 ELSE words_checked_revision END,
    revision = revision + 1
WHERE dirty <> 0 AND operator_parked = 0 AND next_attempt_at IS NOT NULL AND last_error IN (?, ?)
