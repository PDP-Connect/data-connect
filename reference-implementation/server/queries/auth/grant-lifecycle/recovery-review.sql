-- @terminator: one
SELECT json_group_array(json_object(
  'grantId', grant_id, 'issuedAt', issued_at,
  'source', json_extract(doc, '$.source.id'), 'purposeCode', json_extract(doc, '$.purpose_code'),
  'purposeDescription', json_extract(doc, '$.purpose_description'),
  'storedId', json_extract(doc, '$.grant_id'), 'storedOwner', json_extract(doc, '$.subject.id'),
  'storedClient', json_extract(doc, '$.client.client_id'), 'storedIssuedAt', json_extract(doc, '$.issued_at')
)) AS rows_json
FROM (
  SELECT grant_id, issued_at, CASE WHEN json_valid(grant_json) THEN grant_json END AS doc
  FROM grants
  WHERE subject_id = ? AND client_id = ? AND grant_id IN (SELECT value FROM json_each(?))
)
