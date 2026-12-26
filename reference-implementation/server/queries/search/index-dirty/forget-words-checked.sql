-- @terminator: exec
-- The words of this scope are no longer proven. An open mark then checks them again.
UPDATE search_index_dirty SET words_checked_revision = NULL
WHERE connector_instance_id = ? AND stream = ?
