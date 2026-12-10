-- @terminator: many
-- @bounded_by: small_enumeration_table
-- @table: grants
-- @max_rows: 64
-- Client ids that the acting person's own grants, grant packages and tokens name and that match a LIKE pattern
-- (`\` is the escape). Used by `DELETE /_ref/cimd-client-documents/{id}` with `%/oauth/client-metadata/<document id>`,
-- so the revoke runs on the client ids that are stored, never on one built from the delete request's address (which
-- differs when the install is reached under another name). The caller keeps exact suffix matches only.
-- Params: pattern, person id, three times (grants, grant_packages, tokens).
SELECT client_id FROM grants WHERE client_id LIKE ? ESCAPE '\' AND subject_id = ?
UNION
SELECT client_id FROM grant_packages WHERE client_id LIKE ? ESCAPE '\' AND subject_id = ?
UNION
SELECT client_id FROM tokens WHERE client_id LIKE ? ESCAPE '\' AND subject_id = ?
