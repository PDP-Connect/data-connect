-- @terminator: exec
-- The saved prefix counts from 0 when the list of usable records can be another one. It is the same list when its length
-- is and either the manifest is too, or every submitted record was and is usable.
UPDATE device_ingest_batch_outcomes
   SET durable_prefix_count = CASE
         WHEN record_count = ? AND (manifest_fingerprint = ? OR record_count = ?) THEN durable_prefix_count
         ELSE 0
       END,
       record_count = ?,
       manifest_fingerprint = ?,
       semantic_capability_identity = ?
 WHERE device_id = ?
   AND batch_id = ?
   AND body_hash = ?
   AND source_instance_id = ?
   AND connector_instance_id = ?
   AND connector_id = ?
   AND batch_seq = ?
   AND status = 'processing'
