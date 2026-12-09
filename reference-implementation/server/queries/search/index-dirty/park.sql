-- @terminator: exec
UPDATE search_index_dirty
SET operator_parked = 1, revision = revision + 1
WHERE connector_instance_id = ? AND stream = ? AND dirty <> 0
  AND connector_instance_id NOT IN (
    SELECT other_people.connector_instance_id
    FROM connector_instances AS other_people
    WHERE other_people.owner_subject_id <> ?
  )
