-- @terminator: exec
INSERT INTO connectors(connector_id, manifest, created_at)
VALUES(?, ?, ?)
ON CONFLICT(connector_id) DO UPDATE SET manifest = excluded.manifest
