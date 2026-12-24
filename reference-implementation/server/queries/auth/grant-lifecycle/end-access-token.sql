-- @terminator: exec
-- The app gives back one access token. The grants it covers go on when a refresh token still covers them.
UPDATE tokens SET revoked = TRUE WHERE token_id = ? AND subject_id = ? AND client_id = ? AND NOT revoked
