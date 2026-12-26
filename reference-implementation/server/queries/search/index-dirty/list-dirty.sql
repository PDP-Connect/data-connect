-- @terminator: iterate
-- @cursor_field: marked_at
-- Oldest-first view of currently-dirty AND currently-eligible scopes for
-- the bounded periodic sweep. Excludes a scope still serving out its
-- post-failure backoff (next_attempt_at in the future) so a permanently-
-- failing scope cannot occupy the front of this ordering forever and
-- starve healthy scopes behind it (failure never advances marked_at).
-- The caller breaks after collecting one bounded batch and re-queries this
-- same view every round -- a cleared scope simply stops appearing.
-- Unchecked words come first, so that streams waiting for the search model cannot fill a round; the oldest of those keeps its turn.
SELECT connector_instance_id, connector_id, stream, marked_at, revision, needs_full_check, words_checked_revision
FROM search_index_dirty
WHERE dirty <> 0
  AND operator_parked = 0
  AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
ORDER BY CASE WHEN words_checked_revision = revision AND ROW_NUMBER() OVER (
    PARTITION BY words_checked_revision = revision ORDER BY marked_at, connector_instance_id, stream
  ) > 1 THEN 1 ELSE 0 END, marked_at ASC, connector_instance_id ASC, stream ASC
