-- @terminator: iterate
-- @cursor_field: connector_instance_id
-- Background manifest maintenance covers every live binding of this connector.
SELECT connector_instance_id
FROM connector_instances
WHERE connector_id = ? AND status = 'active'
ORDER BY connector_instance_id ASC
