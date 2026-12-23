-- @terminator: exec
-- Clears one stream while the connection stays. The rows of records the owner deleted stay (ID, version, times and
-- kept date fields only), so a later sync cannot bring them back: OWNER_HELD_ROW_SQL in server/record-erasure.ts.
DELETE FROM records
WHERE connector_instance_id = ? AND stream = ? AND NOT (deleted AND owner_erased_kept_fields IS NOT NULL)
