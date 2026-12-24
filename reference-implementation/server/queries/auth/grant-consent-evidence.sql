-- @terminator: many
-- @cursor_field: grant_id
SELECT g.grant_id, pc.approved_at, pc.approval_review_revision, pc.approval_review_json,
       CASE WHEN pc.grant_id = g.grant_id THEN 1 ELSE 0 END AS direct_review,
       CASE WHEN p.package_id IS NOT NULL THEN m.source_json ELSE NULL END AS member_source_json
FROM grants g
LEFT JOIN grant_package_members m ON m.grant_id = g.grant_id
LEFT JOIN grant_packages p ON p.package_id = m.package_id
  AND p.subject_id = g.subject_id AND p.client_id = g.client_id
LEFT JOIN pending_consents pc ON pc.subject_id = g.subject_id
  AND (pc.grant_id = g.grant_id OR pc.grant_id = p.package_id)
  AND pc.approved_at IS NOT NULL
WHERE g.grant_id = ? AND g.subject_id = ?
ORDER BY g.grant_id, pc.approved_at
LIMIT ?
