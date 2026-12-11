-- @terminator: exec
UPDATE device_ingest_credentials
SET last_used_at = ?
WHERE credential_id = ? AND status = 'active'
  AND EXISTS (SELECT 1 FROM device_exporters d WHERE d.device_id = device_ingest_credentials.device_id AND d.status = 'active')
