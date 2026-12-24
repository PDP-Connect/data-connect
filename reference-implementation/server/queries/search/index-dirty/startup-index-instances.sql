-- @terminator: iterate
-- @cursor_field: connector_instance_id
-- Every instance that holds records or search-index state for a connector, so
-- a failed startup backfill queues state it would have repaired or cleaned up
-- even when no active binding names the instance. An instance with neither
-- records nor index state has nothing to repair and needs no ticket.
-- Loose index scan of the large tables: one probe per connection and per stream
-- or scope key, not one read per row. listStartupSearchIndexInstances says why
-- the first and last row show the connector ids of a stream. The full-text table
-- (FTS5) has no index by connection, so that one is still read as a whole.
WITH RECURSIVE asked(connector_id) AS (SELECT ?),
records_ids(id) AS (
  SELECT min(connector_instance_id) FROM records
  UNION ALL
  SELECT (SELECT min(t.connector_instance_id) FROM records AS t WHERE t.connector_instance_id > prior.id)
  FROM records_ids AS prior WHERE prior.id IS NOT NULL
), records_scopes(id, scope) AS (
  SELECT ids.id, (SELECT min(t.stream) FROM records AS t WHERE t.connector_instance_id = ids.id)
  FROM records_ids AS ids WHERE ids.id IS NOT NULL
  UNION ALL
  SELECT prior.id, (SELECT min(t.stream) FROM records AS t WHERE t.connector_instance_id = prior.id AND t.stream > prior.scope)
  FROM records_scopes AS prior WHERE prior.scope IS NOT NULL
), semantic_search_blob_ids(id) AS (
  SELECT min(connector_instance_id) FROM semantic_search_blob
  UNION ALL
  SELECT (SELECT min(t.connector_instance_id) FROM semantic_search_blob AS t WHERE t.connector_instance_id > prior.id)
  FROM semantic_search_blob_ids AS prior WHERE prior.id IS NOT NULL
), semantic_search_blob_scopes(id, scope) AS (
  SELECT ids.id, (SELECT min(t.scope_key) FROM semantic_search_blob AS t WHERE t.connector_instance_id = ids.id)
  FROM semantic_search_blob_ids AS ids WHERE ids.id IS NOT NULL
  UNION ALL
  SELECT prior.id, (SELECT min(t.scope_key) FROM semantic_search_blob AS t WHERE t.connector_instance_id = prior.id AND t.scope_key > prior.scope)
  FROM semantic_search_blob_scopes AS prior WHERE prior.scope IS NOT NULL
), semantic_search_rowid_ids(id) AS (
  SELECT min(connector_instance_id) FROM semantic_search_rowid
  UNION ALL
  SELECT (SELECT min(t.connector_instance_id) FROM semantic_search_rowid AS t WHERE t.connector_instance_id > prior.id)
  FROM semantic_search_rowid_ids AS prior WHERE prior.id IS NOT NULL
), semantic_search_rowid_scopes(id, scope) AS (
  SELECT ids.id, (SELECT min(t.scope_key) FROM semantic_search_rowid AS t WHERE t.connector_instance_id = ids.id)
  FROM semantic_search_rowid_ids AS ids WHERE ids.id IS NOT NULL
  UNION ALL
  SELECT prior.id, (SELECT min(t.scope_key) FROM semantic_search_rowid AS t WHERE t.connector_instance_id = prior.id AND t.scope_key > prior.scope)
  FROM semantic_search_rowid_scopes AS prior WHERE prior.scope IS NOT NULL
)
SELECT id AS connector_instance_id FROM records_scopes AS s WHERE scope IS NOT NULL AND (
  (SELECT connector_id FROM asked) = (SELECT connector_id FROM records WHERE connector_instance_id = s.id AND stream = s.scope ORDER BY version LIMIT 1)
  OR (SELECT connector_id FROM asked) = (SELECT connector_id FROM records WHERE connector_instance_id = s.id AND stream = s.scope ORDER BY version DESC LIMIT 1))
UNION SELECT id FROM records_ids AS s WHERE
  CASE WHEN (SELECT connector_id FROM asked) = (SELECT connector_id FROM connector_instances WHERE connector_instance_id = s.id)
       THEN EXISTS (SELECT 1 FROM records WHERE connector_instance_id = s.id AND connector_id = (SELECT connector_id FROM asked)) END
UNION SELECT id FROM semantic_search_blob_scopes AS s WHERE scope IS NOT NULL AND (
  (SELECT connector_id FROM asked) = (SELECT connector_id FROM semantic_search_blob WHERE connector_instance_id = s.id AND scope_key = s.scope ORDER BY record_key LIMIT 1)
  OR (SELECT connector_id FROM asked) = (SELECT connector_id FROM semantic_search_blob WHERE connector_instance_id = s.id AND scope_key = s.scope ORDER BY record_key DESC LIMIT 1))
UNION SELECT id FROM semantic_search_rowid_scopes AS s WHERE scope IS NOT NULL AND (
  (SELECT connector_id FROM asked) = (SELECT connector_id FROM semantic_search_rowid WHERE connector_instance_id = s.id AND scope_key = s.scope ORDER BY record_key LIMIT 1)
  OR (SELECT connector_id FROM asked) = (SELECT connector_id FROM semantic_search_rowid WHERE connector_instance_id = s.id AND scope_key = s.scope ORDER BY record_key DESC LIMIT 1))
UNION SELECT connector_instance_id FROM lexical_search_index WHERE connector_id = (SELECT connector_id FROM asked)
UNION SELECT connector_instance_id FROM lexical_search_meta WHERE connector_id = (SELECT connector_id FROM asked)
UNION SELECT connector_instance_id FROM semantic_search_meta WHERE connector_id = (SELECT connector_id FROM asked)
UNION SELECT connector_instance_id FROM semantic_search_backfill_progress WHERE connector_id = (SELECT connector_id FROM asked)
