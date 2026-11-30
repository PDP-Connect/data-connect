-- @terminator: many
-- @bounded_by: small_enumeration_table
-- @table: search_index_dirty
-- @max_rows: 1024
-- One row per connector that has dirty scopes: how many wait, how many
-- failed repeatedly (`attempts >= ?`) and how many the operator parked, plus
-- the stored message and retry time of the most recently retried FAILED
-- scope (never a parked one). Ties break on instance id, then stream, so both
-- subqueries pick the same scope. Feeds the search status on the deployment
-- page; the message is mapped to a fixed category before anyone sees it.
SELECT d.connector_id AS connector_id,
       COUNT(*) AS dirty_groups,
       SUM(CASE WHEN d.operator_parked <> 0 THEN 1 ELSE 0 END) AS parked_groups,
       SUM(CASE WHEN d.operator_parked = 0 AND d.attempts >= ? THEN 1 ELSE 0 END) AS failed_groups,
       (SELECT e.last_error FROM search_index_dirty e
         WHERE e.connector_id = d.connector_id AND e.dirty <> 0
           AND e.operator_parked = 0 AND e.attempts >= ? AND e.last_error IS NOT NULL
         ORDER BY e.next_attempt_at DESC NULLS LAST, e.connector_instance_id ASC, e.stream ASC LIMIT 1) AS last_error,
       (SELECT e.next_attempt_at FROM search_index_dirty e
         WHERE e.connector_id = d.connector_id AND e.dirty <> 0
           AND e.operator_parked = 0 AND e.attempts >= ? AND e.last_error IS NOT NULL
         ORDER BY e.next_attempt_at DESC NULLS LAST, e.connector_instance_id ASC, e.stream ASC LIMIT 1) AS last_error_at
FROM search_index_dirty d
WHERE d.dirty <> 0
GROUP BY d.connector_id
ORDER BY d.connector_id ASC
LIMIT 1024
