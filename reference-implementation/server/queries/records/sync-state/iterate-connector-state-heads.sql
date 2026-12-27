-- @terminator: iterate
-- @cursor_field: stream
-- Every row of one connection without its state, and the change id of the reserved rows.
SELECT stream, updated_at, collection_revision,
       CASE WHEN substr(stream, 1, 1) = '$' THEN json_extract(state_json, '$.id') END AS changes_id
FROM connector_state
WHERE connector_id = ? AND connector_instance_id = ?
  AND EXISTS (
    SELECT 1 FROM connector_instances AS c
    WHERE c.connector_instance_id = connector_state.connector_instance_id AND c.owner_subject_id = ?
  )
