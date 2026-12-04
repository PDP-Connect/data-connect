-- @terminator: one
-- The most recent event of any type for a run, or null. Used by the
-- `GET /_ref/runs/:runId` run-handle status route as its last lookup, for runs
-- that only have browser-surface events. Parameters: run id, then the owning
-- connection id twice (NULL, NULL for an unscoped read). The connection filter
-- is part of the query, so it applies before the row is chosen: another
-- connection's newer events under the same run id never hide this one.
-- Postgres mirror: `postgresGetLatestRunEvent` in lib/postgres-spine.ts.
SELECT event_type, status, data_json, occurred_at, trace_id, actor_id
FROM spine_events
WHERE run_id = ?
  AND (? IS NULL OR COALESCE(spine_events.connector_instance_id, json_extract(spine_events.data_json, '$.connector_instance_id'), json_extract(spine_events.data_json, '$.connection_id')) = ?)
ORDER BY event_seq DESC
LIMIT 1
