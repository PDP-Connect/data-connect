-- @terminator: exec
-- The words of this scope were proven right at this revision. A mark that came meanwhile has a newer revision, and its
-- own check is still owed.
UPDATE search_index_dirty SET words_checked_revision = ?
WHERE connector_instance_id = ? AND stream = ? AND revision = ?
