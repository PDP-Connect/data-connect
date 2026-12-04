-- @terminator: one
-- The distinct connections that have a lifecycle event (`run.started` or a
-- terminal event) for a run id, as a JSON array in `connection_ids_json`.
-- `run_id` alone is not a unique identity, so a run id with more than one
-- connection here is ambiguous. An event's connection is its
-- `connector_instance_id` column, else the same id in `data_json`; an event
-- naming none adds nothing. Postgres mirror:
-- `postgresGetRunLifecycleConnections` in lib/postgres-spine.ts.
SELECT json_group_array(DISTINCT owner_id) AS connection_ids_json
FROM (
  SELECT COALESCE(connector_instance_id, json_extract(data_json, '$.connector_instance_id'), json_extract(data_json, '$.connection_id')) AS owner_id
  FROM spine_events
  WHERE run_id = ?
    AND event_type IN ('run.started', 'run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled', 'run.abandoned')
)
WHERE owner_id IS NOT NULL
