-- @terminator: one
-- Whether anyone other than the acting person still holds access through a client (the id is a LIKE pattern with `\`
-- as the escape, so a caller can match one id or every id that ends in a hosted document's path): an active grant, an active
-- grant package, or a live bearer. Params: client id pattern, acting subject id (three times), now (ISO). Used by the client-delete
-- paths (`DELETE /oauth/register/{client_id}`, `DELETE /_ref/cimd-client-documents/{document_id}`) to refuse a
-- delete that would end another person's access. Returns no row when nobody else holds access.
SELECT 1 AS held FROM (
  SELECT 1 FROM grants WHERE client_id LIKE ? ESCAPE '\' AND status = 'active' AND subject_id <> ?
  UNION ALL
  SELECT 1 FROM grant_packages WHERE client_id LIKE ? ESCAPE '\' AND status = 'active' AND subject_id <> ?
  UNION ALL
  SELECT 1 FROM tokens WHERE client_id LIKE ? ESCAPE '\' AND revoked = 0 AND subject_id <> ? AND (expires_at IS NULL OR expires_at > ?)
) LIMIT 1
