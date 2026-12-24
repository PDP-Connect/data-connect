-- @terminator: one
-- A full pass that has not ended, for an index that is not usable yet. The
-- full pass that only checks a finished index again does not count.
SELECT 1 AS n
FROM semantic_search_backfill_progress p
WHERE NOT EXISTS (SELECT 1 FROM semantic_search_meta m
  WHERE m.connector_instance_id = p.connector_instance_id AND m.stream = p.stream
    AND m.indexed_identity = p.indexed_identity)
LIMIT 1
