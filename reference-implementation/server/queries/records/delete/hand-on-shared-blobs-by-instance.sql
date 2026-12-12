-- @terminator: exec
-- A connection is being deleted. A blob it stored that another connection
-- still binds stays stored, so it is handed to the connection of its first
-- remaining binding, a person's connection (owner_subject_id set) before an
-- ownerless one. `blobs.connector_instance_id` is who counts the stored bytes
-- (blob_owned_bytes): the server total and each person's Storage page count
-- every stored blob once, through it. Left on the deleted connection, the blob
-- would be stored but counted by no one. Runs after the connection's own
-- bindings and unreferenced blobs are gone, and after
-- add-shared-blob-bytes-to-heirs-by-instance.sql, which picks the same heir.
-- SQLite only; PostgreSQL locks the files, then uses one statement
-- (SHARED_BLOB_HAND_ON_POSTGRES_SQL in records.ts) so the credit and the move
-- share one heir decision.
UPDATE blobs
   SET connector_id = (
         SELECT b.connector_id
           FROM blob_bindings b
           LEFT JOIN connector_instances ci ON ci.connector_instance_id = b.connector_instance_id
          WHERE b.blob_id = blobs.blob_id
          ORDER BY CASE WHEN ci.owner_subject_id IS NULL THEN 1 ELSE 0 END, b.connector_instance_id
          LIMIT 1
       ),
       connector_instance_id = (
         SELECT b.connector_instance_id
           FROM blob_bindings b
           LEFT JOIN connector_instances ci ON ci.connector_instance_id = b.connector_instance_id
          WHERE b.blob_id = blobs.blob_id
          ORDER BY CASE WHEN ci.owner_subject_id IS NULL THEN 1 ELSE 0 END, b.connector_instance_id
          LIMIT 1
       )
 WHERE connector_instance_id = ?
   AND EXISTS (SELECT 1 FROM blob_bindings b WHERE b.blob_id = blobs.blob_id)
