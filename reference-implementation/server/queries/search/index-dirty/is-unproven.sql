-- @terminator: one
-- May this (connector_instance_id, stream) scope's index lack something: an
-- exact check is queued, or an index write or a repair failed?
SELECT (dirty <> 0 AND (needs_full_check <> 0 OR attempts > 0 OR last_error IS NOT NULL)) AS unproven
FROM search_index_dirty
WHERE connector_instance_id = ? AND stream = ?
