-- @terminator: iterate
-- @cursor_field: stream
-- The stored parts of the state change of one connection that is on its way.
SELECT stream, state_json
FROM connector_state
WHERE connector_id = ? AND connector_instance_id = ? AND stream LIKE '$changes/%'
  AND EXISTS (
    SELECT 1 FROM connector_instances AS c
    WHERE c.connector_instance_id = connector_state.connector_instance_id AND c.owner_subject_id = ?
  )
