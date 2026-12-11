-- @terminator: one
SELECT fields_fingerprint, indexed_through_version
FROM lexical_search_meta
WHERE connector_instance_id = ? AND stream = ?
