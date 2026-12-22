-- @terminator: exec
INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id)
SELECT grant_id, subject_id, client_id FROM grants WHERE grant_id = ? AND subject_id = ? AND client_id = ?
ON CONFLICT (grant_id) DO NOTHING
