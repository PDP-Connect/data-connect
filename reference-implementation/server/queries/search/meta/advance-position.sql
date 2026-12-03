-- @terminator: exec
-- Save the stream version the lexical index is complete through. Runs in the
-- same transaction as the page's index write.
UPDATE lexical_search_meta
   SET indexed_through_version = ?
 WHERE connector_instance_id = ? AND stream = ?
   AND (indexed_through_version IS NULL OR indexed_through_version < ?)
