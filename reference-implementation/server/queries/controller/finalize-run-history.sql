-- @terminator: exec
-- Finalize the run-grain row at the terminal spine event
-- (run.completed/run.failed/run.cancelled). Only transitions a row still
-- in `running` state, so a retried/duplicate terminal emission for the
-- same (run_id, connector_instance_id) is a no-op (idempotent finalize).
-- If no started row exists (the `run.started` write raced or was lost),
-- this UPDATE affects zero rows; the caller falls back to
-- insert-finalized directly. `AND connector_instance_id = ?` is required,
-- not optional: run_id alone is NOT globally unique (two different
-- connections can independently mint the same run_id — see
-- openspec/changes/run-history-backfill-list-cutover), so a bare
-- `WHERE run_id = ? AND status = 'running'` could finalize a DIFFERENT
-- connection's still-running row that happens to share this run_id. See
-- openspec/changes/generalize-run-history-write-authority.
-- A NULL count keeps the count the run's committed batches recorded: a
-- terminal event that omits the count is not evidence of zero.
-- `actor_type` is the terminal event's actor_type: the run's provenance, read
-- by the coverage selector (server/ref-control.ts coverageClassifyingRun).
UPDATE run_history
SET status = ?,
    completed_at = ?,
    records_emitted = COALESCE(?, records_emitted),
    connector_error_json = ?,
    failure_reason = ?,
    terminal_reason = ?,
    facts_json = CASE
      WHEN ? IS NULL AND json_type(facts_json, '$.records_emitted') IN ('integer', 'real')
        THEN json_set(?, '$.records_emitted', records_emitted)
      ELSE ?
    END,
    actor_type = ?,
    scheduler_managed = CASE WHEN ? = 'local_device' THEN 0 ELSE scheduler_managed END
WHERE run_id = ?
  AND connector_instance_id = ?
  AND status = 'running'
