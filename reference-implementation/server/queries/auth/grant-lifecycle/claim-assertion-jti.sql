-- @terminator: exec
INSERT INTO pdpp_lifecycle_client_assertions (client_id, jti_digest, valid_until_seconds)
VALUES (?, ?, ?)
ON CONFLICT (client_id, jti_digest) DO UPDATE
SET valid_until_seconds = excluded.valid_until_seconds
WHERE pdpp_lifecycle_client_assertions.valid_until_seconds <= ?
