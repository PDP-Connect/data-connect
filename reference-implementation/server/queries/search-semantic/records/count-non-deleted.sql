-- @terminator: one
SELECT COUNT(*) AS n
FROM records
WHERE connector_instance_id = ? AND stream = ? AND deleted = 0
  AND connector_instance_id NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
