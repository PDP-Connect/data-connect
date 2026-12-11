-- @terminator: one
SELECT data_json
FROM spine_events
WHERE grant_id = ? AND client_id = ? AND subject_id = ? AND event_type = 'grant.issued'
  AND object_id = grant_id AND object_type = 'grant' AND status = 'succeeded'
ORDER BY occurred_at, recorded_at
LIMIT 1
