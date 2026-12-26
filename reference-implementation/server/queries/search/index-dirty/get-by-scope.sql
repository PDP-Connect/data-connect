-- @terminator: one
-- Read-time self-heal check: is this exact (connector_instance_id, stream)
-- scope currently marked dirty? And may its index lack something (`unproven`):
-- an exact check is queued, or an index write or a repair failed?
SELECT dirty, (dirty <> 0 AND words_checked_revision IS NOT revision AND (needs_full_check <> 0 OR attempts > 0 OR last_error IS NOT NULL)) AS unproven
FROM search_index_dirty
WHERE connector_instance_id = ? AND stream = ?
