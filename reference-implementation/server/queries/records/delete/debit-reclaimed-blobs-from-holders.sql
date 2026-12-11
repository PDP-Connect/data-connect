-- @terminator: exec
-- SQLite only. Runs just before delete-unbound-blob-candidates.sql, in the same
-- transaction and on the same batch of blob IDs (a JSON array, bound twice).
-- Each file in the batch that no binding still references is about to be
-- deleted: take its bytes off the stored-by figure (blob_owned_bytes) of the
-- connection that holds it. That holder may still be live: it stopped binding
-- the file earlier, and another connection's delete is the one reclaiming it.
-- PostgreSQL's reclaim makes the same debit (deleteUnreferencedBlobsPostgres in
-- records.ts). Only a person's connection is debited, as there: an ownerless
-- holder has no figure a page reads. A holder with no figures row is skipped;
-- that row is seeded later by counting `blobs`, which no longer holds the file.
-- Moves generation, as a size delta does.
UPDATE retained_size_connection
   SET blob_owned_bytes = MAX(0, blob_owned_bytes - (
         SELECT COALESCE(SUM(bl.size_bytes), 0)
           FROM blobs bl
          WHERE bl.blob_id IN (SELECT value FROM json_each(?))
            AND bl.connector_instance_id = retained_size_connection.connector_instance_id
            AND NOT EXISTS (
              SELECT 1 FROM blob_bindings b WHERE b.blob_id = bl.blob_id
            )
       )),
       generation = generation + 1
 WHERE connector_instance_id IN (
         SELECT bl.connector_instance_id
           FROM blobs bl
           JOIN connector_instances ci ON ci.connector_instance_id = bl.connector_instance_id
          WHERE bl.blob_id IN (SELECT value FROM json_each(?))
            AND ci.owner_subject_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM blob_bindings b WHERE b.blob_id = bl.blob_id
            )
       )
