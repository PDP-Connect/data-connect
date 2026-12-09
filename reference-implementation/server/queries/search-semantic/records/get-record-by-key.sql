-- @terminator: one
SELECT emitted_at, record_json FROM records
WHERE connector_instance_id = ? AND stream = ? AND record_key = ? AND deleted = 0
  AND connector_instance_id NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> ?)
