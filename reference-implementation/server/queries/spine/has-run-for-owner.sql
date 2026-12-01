-- @terminator: one
SELECT 1 AS visible
FROM spine_events e
JOIN connector_instances c ON c.connector_instance_id = e.connector_instance_id
WHERE e.run_id = ? AND c.owner_subject_id = ?
LIMIT 1
