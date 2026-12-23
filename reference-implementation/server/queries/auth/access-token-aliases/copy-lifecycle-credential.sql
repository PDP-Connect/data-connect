-- @terminator: exec
INSERT INTO pdpp_lifecycle_credentials (token_digest, subject_id, client_id, token_kind, disabled_at)
SELECT ?, subject_id, client_id, token_kind, disabled_at FROM pdpp_lifecycle_credentials WHERE token_digest = ?
