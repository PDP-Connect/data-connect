-- @terminator: exec
INSERT INTO pdpp_lifecycle_credential_grants (token_digest, grant_id, subject_id, client_id)
SELECT ?, grant_id, subject_id, client_id FROM pdpp_lifecycle_credential_grants WHERE token_digest = ?
