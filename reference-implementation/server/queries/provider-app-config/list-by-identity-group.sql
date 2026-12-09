-- @terminator: many
-- @bounded_by: small_enumeration_table
-- @table: provider_app_config
-- @max_rows: 64
-- Every saved row of one identity group in one statement, so a reader sees
-- one save of the group, never part of two. Bounded like
-- list-configured-keys-by-identity-group.sql: one group holds only its
-- manifest-declared deployment_config entries.
SELECT
  identity_group,
  logical_key,
  sealed_value,
  updated_at
FROM provider_app_config
WHERE identity_group = ?
ORDER BY logical_key ASC
