-- @terminator: one
-- A token that acts for its owner and covers no grant, so no lifecycle record names it.
SELECT subject_id, client_id
FROM tokens
WHERE token_id = ? AND token_kind = 'owner' AND client_id IS NOT NULL
