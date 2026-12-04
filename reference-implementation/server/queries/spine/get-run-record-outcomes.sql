-- @terminator: one
-- Whole-run record outcomes for ONE run of ONE connection, summed in the
-- database over every event of the run, independent of any timeline page.
-- Parameters: run id, then the owning connection id (three times).
-- `run_id` alone is not a unique identity; the run is the pair (run_id,
-- connection). An event's connection is its `connector_instance_id` column,
-- else the same id in `data_json` (older rows have a NULL column). An event
-- that names no connection anywhere cannot be proven this run's, so it is not
-- summed: a batch event like that makes the rejected total unknown, an
-- evidence event like that is left out. Returns exactly one row:
--   rejected_in_batches  sum of `records_permanently_rejected` over this
--                        connection's `run.batch_ingested` events that
--                        report it
--   unreported_batches   this connection's `run.batch_ingested` events with
--                        no such count (events written before the field
--                        existed) plus batch events naming no connection
--   unaccounted_json     JSON object { stream: unaccounted }, summed over the
--                        stream's `run.stream_evidence_declared` events,
--                        streams with a positive count only
-- Postgres mirror: `postgresGetRunRecordOutcomes` in lib/postgres-spine.ts.
WITH scoped AS (
  SELECT event_type, stream_id, data_json,
         COALESCE(connector_instance_id,
                  json_extract(data_json, '$.connector_instance_id'),
                  json_extract(data_json, '$.connection_id')) AS owner_id
  FROM spine_events
  WHERE run_id = ?
    AND event_type IN ('run.batch_ingested', 'run.stream_evidence_declared')
),
batches AS (
  SELECT
    COALESCE(SUM(CASE WHEN owner_id = ? AND json_type(data_json, '$.records_permanently_rejected') = 'integer'
                      THEN json_extract(data_json, '$.records_permanently_rejected') ELSE 0 END), 0) AS rejected_in_batches,
    COALESCE(SUM(CASE WHEN owner_id IS NULL THEN 1
                      WHEN owner_id = ? AND json_type(data_json, '$.records_permanently_rejected') IS NOT 'integer' THEN 1
                      ELSE 0 END), 0) AS unreported_batches
  FROM scoped
  WHERE event_type = 'run.batch_ingested'
),
evidence AS (
  SELECT stream_id,
         SUM(CASE WHEN json_type(data_json, '$.outcomes.unaccounted') = 'integer'
                  THEN json_extract(data_json, '$.outcomes.unaccounted') ELSE 0 END) AS unaccounted
  FROM scoped
  WHERE event_type = 'run.stream_evidence_declared'
    AND owner_id = ?
    AND stream_id IS NOT NULL
  GROUP BY stream_id
  HAVING unaccounted > 0
)
SELECT rejected_in_batches,
       unreported_batches,
       (SELECT json_group_object(stream_id, unaccounted) FROM evidence) AS unaccounted_json
FROM batches
