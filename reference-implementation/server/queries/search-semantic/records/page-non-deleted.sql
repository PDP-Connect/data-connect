-- @terminator: many
-- @cursor_field: id
SELECT id, connector_instance_id, record_key, record_json, version
FROM records
WHERE connector_instance_id = ?
  AND stream = ?
  AND deleted = 0
  AND id > ?
  AND NOT EXISTS (
    SELECT 1 FROM connector_instances AS registered
    CROSS JOIN (SELECT ? AS person_id) AS scope
    WHERE registered.connector_instance_id = records.connector_instance_id
      AND (scope.person_id IS NULL OR registered.owner_subject_id <> scope.person_id)
  )
ORDER BY id ASC
LIMIT ?
