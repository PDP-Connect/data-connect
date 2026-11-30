-- @terminator: many
-- @bounded_by: small_enumeration_table
-- @table: search_index_dirty
-- @max_rows: 1024
-- Distinct connectors that have at least one dirty scope the sweep is not
-- going to pick up soon: parked by the operator, or failing for the caller's
-- `blocked after` count of attempts in a row. Feeds the search
-- status ("Search is missing recent records from ...").
SELECT DISTINCT connector_id
FROM search_index_dirty
WHERE dirty <> 0
  AND (operator_parked <> 0 OR attempts >= ?)
ORDER BY connector_id ASC
LIMIT 1024
