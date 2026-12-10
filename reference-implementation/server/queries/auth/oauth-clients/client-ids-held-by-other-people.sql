-- @terminator: many
-- @bounded_by: small_enumeration_table
-- @table: grants
-- @max_rows: 1024
-- Every https client id through which a person other than the acting person holds access now: an active grant, an
-- active grant package, or a live bearer. Used by `DELETE /_ref/cimd-client-documents/{id}`: the code decides which of
-- these ids resolve to the document being deleted (`cimdDocumentIdOfClientId`) and refuses when any does. Params:
-- person id, three times (grants, grant_packages, tokens), and now (ISO) for the bearer expiry.
SELECT client_id FROM grants WHERE status = 'active' AND subject_id <> ? AND client_id LIKE 'https:%'
UNION
SELECT client_id FROM grant_packages WHERE status = 'active' AND subject_id <> ? AND client_id LIKE 'https:%'
UNION
SELECT client_id FROM tokens WHERE revoked = 0 AND subject_id <> ? AND client_id LIKE 'https:%'
  AND (expires_at IS NULL OR expires_at > ?)
