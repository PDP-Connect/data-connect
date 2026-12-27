-- @terminator: many
-- @bounded_by: small_enumeration_table
-- @table: records
-- @max_rows: 256
-- Per-stream live-record aggregate for one concrete connector connection: the
-- kept counts (server/record-live-counts.ts) and one index entry per stream.
-- Only a connection whose counts are not trusted yet, as right after an
-- update, is counted from its records; otherwise that half reads nothing.
WITH asked AS (
  SELECT c.id, s.connector_instance_id IS NOT NULL AS seeded
  FROM (SELECT ? AS id) c
  LEFT JOIN record_live_count_seeds s ON s.connector_instance_id = c.id
)
SELECT
  c.stream AS stream,
  c.live_count AS record_count,
  (
    SELECT MAX(r.emitted_at) FROM records r
    WHERE r.connector_instance_id = c.connector_instance_id AND r.deleted = 0 AND r.stream = c.stream
  ) AS last_updated
FROM asked CROSS JOIN record_live_counts c
WHERE asked.seeded AND c.connector_instance_id = asked.id AND c.live_count <> 0
UNION ALL
SELECT r.stream, COUNT(*), MAX(r.emitted_at)
FROM asked CROSS JOIN records r
WHERE NOT asked.seeded AND r.connector_instance_id = asked.id AND r.deleted = 0
GROUP BY r.stream
ORDER BY stream ASC
