-- @terminator: one
-- Returns the most recent terminal event for a run, or null if the run
-- is still in progress. "Terminal" = run.completed | run.failed |
-- run.browser_surface_failed | run.cancelled | run.abandoned. Used by ref-control's run-summary
-- helper to extract `known_gaps` and `failure_reason` without scanning
-- the run's full event list, and by the `GET /_ref/runs/:runId` run-handle
-- status route (`trace_id`/`actor_id` identify the run's trace and
-- connector). Ordering is on `event_seq` (stable logical sequence) so
-- this query no longer leaks SQLite `rowid`.
-- Parameters: run id, then the owning connection id three times (NULL x3 for an
-- unscoped read). `run_id` alone is not a unique identity: with a connection
-- the read sees that connection's terminal events (its `connector_instance_id`
-- column, else the same id in `data_json`). A terminal event that names no
-- connection is read only through a unique trace link: it carries the trace of
-- this connection's attributed `run.started`, and no other `run.started` of the
-- run has that trace. Otherwise it is not this connection's to claim.
SELECT e.event_type, e.status, e.data_json, e.occurred_at, e.trace_id, e.actor_id
FROM spine_events e
WHERE e.run_id = ?
  AND e.event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled', 'run.abandoned')
  AND (
    ? IS NULL
    OR COALESCE(e.connector_instance_id, json_extract(e.data_json, '$.connector_instance_id'), json_extract(e.data_json, '$.connection_id')) = ?
    OR (
      COALESCE(e.connector_instance_id, json_extract(e.data_json, '$.connector_instance_id'), json_extract(e.data_json, '$.connection_id')) IS NULL
      AND e.trace_id IS NOT NULL
      AND e.trace_id IN (
        SELECT s.trace_id
        FROM spine_events s
        WHERE s.run_id = e.run_id
          AND s.event_type = 'run.started'
          AND s.trace_id IS NOT NULL
          AND COALESCE(s.connector_instance_id, json_extract(s.data_json, '$.connector_instance_id'), json_extract(s.data_json, '$.connection_id')) = ?
          AND (SELECT COUNT(*) FROM spine_events o
               WHERE o.run_id = e.run_id AND o.event_type = 'run.started' AND o.trace_id = s.trace_id) = 1
      )
    )
  )
ORDER BY e.event_seq DESC
LIMIT 1
