-- @terminator: many
-- @cursor_field: grant_id
-- Every grant of one owner, ended and consumed ones too, with the package that still holds it.
-- metadata_json is the app's registration, the source of the name the owner knows it by.
SELECT g.grant_id, g.client_id, g.issued_at, g.access_mode, g.status, g.grant_json, c.metadata_json,
       (SELECT MIN(m.package_id)
        FROM grant_package_members m
        JOIN grant_packages p ON p.package_id = m.package_id
        WHERE m.grant_id = g.grant_id AND m.status = 'active'
          AND p.status = 'active' AND p.subject_id = g.subject_id) AS package_id
FROM grants g
LEFT JOIN oauth_clients c ON c.client_id = g.client_id
WHERE g.subject_id = ?
ORDER BY g.issued_at, g.grant_id
LIMIT ?
