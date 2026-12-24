-- @terminator: one
-- The person's next app token after this id that still names a grant of theirs.
SELECT t.token_id AS stored_id, t.subject_id, t.client_id, t.grant_id, t.package_id
FROM tokens t
WHERE t.subject_id = ? AND t.token_id > ? AND t.token_kind IN ('client', 'mcp_package') AND t.client_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM grants g
              WHERE g.subject_id = t.subject_id AND g.client_id = t.client_id
                AND (g.grant_id = t.grant_id
                     OR g.grant_id IN (SELECT m.grant_id FROM grant_package_members m WHERE m.package_id = t.package_id)))
ORDER BY t.token_id
LIMIT 1
