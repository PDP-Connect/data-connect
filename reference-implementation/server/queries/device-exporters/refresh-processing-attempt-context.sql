-- @terminator: exec
-- `restartedReservation` in stores/device-exporter-store.ts decides the prefix and the positions, in this transaction.
UPDATE device_ingest_batch_outcomes
   SET durable_prefix_count = ?,
       record_positions_json = ?,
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
