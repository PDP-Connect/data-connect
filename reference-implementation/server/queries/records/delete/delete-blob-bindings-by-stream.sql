-- @terminator: exec
-- @returning: bounded_many
-- Capture the blob IDs before dropping their bindings. The last reference
-- can belong to a different connection from the first uploader.
DELETE FROM blob_bindings
 WHERE rowid IN (
   SELECT rowid FROM blob_bindings
    WHERE connector_instance_id = ? AND stream = ?
    LIMIT ?
 )
 RETURNING blob_id
