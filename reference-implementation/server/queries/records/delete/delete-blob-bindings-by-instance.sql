-- @terminator: exec
-- @returning: bounded_many
-- Connection-scoped, all-streams blob-binding erase keyed STRICTLY on one
-- connector_instance_id. By-instance sibling of delete-blob-bindings-by-stream.
-- Spec: add-owner-connection-delete-contract.
-- Capture the blob IDs before dropping their bindings. The last reference
-- can belong to a different connection from the first uploader.
DELETE FROM blob_bindings
 WHERE rowid IN (
   SELECT rowid FROM blob_bindings
    WHERE connector_instance_id = ?
    LIMIT ?
 )
 RETURNING blob_id
