-- @terminator: one
-- Most recent write to any interrupted-rebuild progress row, or NULL when
-- there is none. Tells a rebuild that is moving from one that stopped.
SELECT MAX(updated_at) AS updated_at
FROM semantic_search_backfill_progress
