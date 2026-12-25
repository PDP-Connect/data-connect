-- @terminator: iterate
-- @cursor_field: connector_instance_id
-- Background manifest maintenance covers every binding whose saved records can be read (READABLE_CONNECTION_STATUSES).
SELECT connector_instance_id
FROM connector_instances
WHERE connector_id = ? AND status IN ('active', 'paused', 'revoked')
ORDER BY connector_instance_id ASC
