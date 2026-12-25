-- @terminator: exec
-- Erase one connection's Collection Profile cursor rows as part of the
-- connection-delete cascade, in the same transaction as the row removal, so
-- nothing can resume the deleted source's cursor.
DELETE FROM connector_state WHERE connector_instance_id = ?
