-- @terminator: many
-- @cursor_field: grant_id
SELECT grant_id, 0 AS rowid
FROM grant_package_members
WHERE package_id = ?
ORDER BY grant_id
LIMIT ?
