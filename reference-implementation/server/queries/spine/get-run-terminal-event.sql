-- @terminator: one
-- Returns the most recent terminal event for a run, or null if the run
-- is still in progress. "Terminal" = run.completed | run.failed |
-- run.browser_surface_failed | run.cancelled | run.abandoned. Used by ref-control's run-summary
-- helper to extract `known_gaps` and `failure_reason` without scanning
-- the run's full event list, and by the `GET /_ref/runs/:runId` run-handle
-- status route (`trace_id`/`actor_id` identify the run's trace and
-- connector). Ordering is on `event_seq` (stable logical sequence) so
-- this query no longer leaks SQLite `rowid`.
-- Parameters: run id, then the owning connection id twice (NULL, NULL for an
-- unscoped read). `run_id` alone is not a unique identity: with a connection
-- the read sees only that connection's events (its `connector_instance_id`
-- column, else the same id in `data_json`).
SELECT event_type, status, data_json, occurred_at, trace_id, actor_id
FROM spine_events
WHERE run_id = ?
  AND (? IS NULL OR COALESCE(connector_instance_id, json_extract(data_json, '$.connector_instance_id'), json_extract(data_json, '$.connection_id')) = ?)
  AND event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled', 'run.abandoned')
ORDER BY event_seq DESC
LIMIT 1
