-- @terminator: exec
-- Before a connection's surviving shared blobs are handed on
-- (hand-on-shared-blobs-by-instance.sql), add their bytes to the stored-by
-- figure (blob_owned_bytes) of the connection each one goes to. Same
-- transaction, after the connection's own bindings and unreferenced blobs are
-- gone. The heir is the connection of the blob's first remaining binding, a
-- person's connection (owner_subject_id set) before an ownerless one; it must
-- match the heir the hand-on picks. Moves generation, as a size delta does, so
-- the heir's next pass re-measures. A heir with no figures row gets the bytes
-- when its row is first seeded, which counts owned blobs from `blobs`.
-- Binds the deleted connector_instance_id twice. SQLite only: its single writer
-- runs this and the hand-on with nothing in between. PostgreSQL locks the files,
-- then picks each heir once (SHARED_BLOB_HAND_ON_POSTGRES_SQL in records.ts): one
-- statement moves the holder and returns the credit, applied with the debits.
UPDATE retained_size_connection
   SET blob_owned_bytes = blob_owned_bytes + (
         SELECT COALESCE(SUM(bl.size_bytes), 0)
           FROM blobs bl
          WHERE bl.connector_instance_id = ?
            AND retained_size_connection.connector_instance_id = (
              SELECT b.connector_instance_id
                FROM blob_bindings b
                LEFT JOIN connector_instances ci ON ci.connector_instance_id = b.connector_instance_id
               WHERE b.blob_id = bl.blob_id
               ORDER BY CASE WHEN ci.owner_subject_id IS NULL THEN 1 ELSE 0 END, b.connector_instance_id
               LIMIT 1
            )
       ),
       generation = generation + 1
 WHERE connector_instance_id IN (
         SELECT (
                  SELECT b.connector_instance_id
                    FROM blob_bindings b
                    LEFT JOIN connector_instances ci ON ci.connector_instance_id = b.connector_instance_id
                   WHERE b.blob_id = bl.blob_id
                   ORDER BY CASE WHEN ci.owner_subject_id IS NULL THEN 1 ELSE 0 END, b.connector_instance_id
                   LIMIT 1
                )
           FROM blobs bl
          WHERE bl.connector_instance_id = ?
       )
