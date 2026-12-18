-- @terminator: many
-- @bounded_by: small_enumeration_table
-- @table: records
-- @max_rows: 256
-- Distinct streams that have at least one row (live or soft-deleted) for one
-- connector_instance_id. Used by the connection-delete cascade to drive
-- per-stream search-index teardown (lexical + semantic) through the proven
-- stream-scoped helpers, which correctly tear down the SQLite vec0 sidecar that
-- a flat by-instance DELETE cannot. Spec: add-owner-connection-delete-contract.
-- Extended: the union below also covers record_changes, version_counter,
-- blob_bindings and the stream-column search projections (lexical
-- index/meta, semantic meta/backfill), so a stream whose records were
-- already pruned is still enumerated and its search rows do not survive
-- deletion of the connection. Scope-key-only semantic leftovers (blob /
-- rowid / vec) are unioned in by the caller, which can decode scope_keys.
SELECT stream
FROM (
  SELECT stream FROM records WHERE connector_instance_id = ?
  UNION
  SELECT stream FROM record_changes WHERE connector_instance_id = ?
  UNION
  SELECT stream FROM version_counter WHERE connector_instance_id = ?
  UNION
  SELECT stream FROM blob_bindings WHERE connector_instance_id = ?
  UNION
  SELECT stream FROM lexical_search_index WHERE connector_instance_id = ?
  UNION
  SELECT stream FROM lexical_search_meta WHERE connector_instance_id = ?
  UNION
  SELECT stream FROM semantic_search_meta WHERE connector_instance_id = ?
  UNION
  SELECT stream FROM semantic_search_backfill_progress WHERE connector_instance_id = ?
) AS streams
ORDER BY stream ASC
