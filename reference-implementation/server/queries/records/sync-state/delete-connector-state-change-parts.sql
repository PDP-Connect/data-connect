-- @terminator: exec
DELETE FROM connector_state
WHERE connector_id = ? AND connector_instance_id = ? AND stream LIKE '$changes/%'
  AND EXISTS (
    SELECT 1 FROM connector_instances AS c
    WHERE c.connector_instance_id = connector_state.connector_instance_id AND c.owner_subject_id = ?
  )
