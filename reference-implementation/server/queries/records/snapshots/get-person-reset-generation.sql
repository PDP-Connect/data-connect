-- @terminator: one
-- Read the connection owner's reset generation as exact decimal text.
SELECT CAST(record_reset_generation AS TEXT) AS reset_generation
FROM connector_instances
WHERE connector_instance_id = ? AND owner_subject_id = ?
