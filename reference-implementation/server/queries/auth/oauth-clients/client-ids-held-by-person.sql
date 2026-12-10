-- @terminator: many
-- @bounded_by: small_enumeration_table
-- @table: grants
-- @max_rows: 1024
-- Every https client id that the acting person's own grants, grant packages and tokens name. Used by
-- `DELETE /_ref/cimd-client-documents/{id}`: the code, not this query, decides which of these ids resolve to the
-- document being deleted (`cimdDocumentIdOfClientId`), so a client id the resolver reads as that document is never
-- missed because its text differs. Params: person id, three times (grants, grant_packages, tokens).
SELECT client_id FROM grants WHERE subject_id = ? AND client_id LIKE 'https:%'
UNION
SELECT client_id FROM grant_packages WHERE subject_id = ? AND client_id LIKE 'https:%'
UNION
SELECT client_id FROM tokens WHERE subject_id = ? AND client_id LIKE 'https:%'
