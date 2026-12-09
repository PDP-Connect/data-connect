-- @terminator: exec
-- The caller holds the write transaction and passes one bounded batch of blob
-- IDs returned by DELETE FROM blob_bindings. A live reference always wins.
DELETE FROM blobs
 WHERE blob_id IN (SELECT value FROM json_each(?))
   AND NOT EXISTS (
     SELECT 1 FROM blob_bindings WHERE blob_bindings.blob_id = blobs.blob_id
   )
