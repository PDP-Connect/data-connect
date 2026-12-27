// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Reads only the already selected connection ids. SQL fragments below are fixed
 * history predicates; all ids, statuses and time boundaries are bound. */
type ReadRows = <Row>(sql: string, params: readonly (string | number | null)[]) => Iterable<Row>;

const compareSqliteText = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function readLatestProductHistory<Row extends { connector_id: string; connector_instance_id: string }>(
  read: ReadRows,
  ids: readonly string[],
  columns: string,
  status: string | null,
  settled: boolean,
): Row[] {
  if (!ids.length) return [];
  // One statement for the page: for each id, its newest row by the ordering of
  // idx_run_history_instance_latest, not a rank of every historical row. The
  // supplied column projection is a trusted store constant.
  const filter = settled ? "AND h.status <> 'running'" : status === null ? "" : "AND h.status = ?";
  const input = ids.map(() => "(?)").join(", ");
  const rows = [...read<Row>(`WITH input(page_connection_id) AS (VALUES ${input})
    SELECT ${columns} FROM input JOIN run_history ON run_history.id = (
      SELECT h.id FROM run_history AS h WHERE h.connector_instance_id = input.page_connection_id ${filter}
      ORDER BY COALESCE(h.completed_at, h.started_at) DESC, h.id DESC LIMIT 1)`,
    !settled && status !== null ? [...ids, status] : ids)];
  // Retain the old SQL's binary ordering before the store's stable locale
  // sort, including distinct strings that compare equally in that locale.
  return rows.sort((a, b) =>
    compareSqliteText(a.connector_id, b.connector_id) ||
    compareSqliteText(a.connector_instance_id, b.connector_instance_id));
}

interface StreakRow {
  connectionId: string;
  failures: number;
  since: string | null;
  latestRunId: string | null;
}

export function readScheduledFailureStreaks(read: ReadRows, ids: readonly string[]): StreakRow[] {
  if (!ids.length) return [];
  // The former ranked result grouped by connection. Read the same already
  // selected ids, find the last success by index, and count only the disjoint
  // failure ranges after it. NULL completion sorts first in descending order.
  const input = ids.map(() => "(?)").join(", ");
  const matching = `FROM run_history AS h WHERE h.connector_instance_id = f.connection_id
    AND h.scheduler_managed AND h.status = 'failed'
    AND json_extract(h.facts_json, '$.recovery_only') IS NOT 1`;
  const all = matching;
  const dated = `${matching} AND (h.completed_at, h.id) > (f.success_completed_at, f.success_id)`;
  const undated = `${matching} AND h.completed_at IS NULL`;
  const undatedNewer = `${undated} AND h.id > f.success_id`;
  const count = (from: string) => `(SELECT COUNT(*) ${from})`;
  const oldest = (from: string) => `(SELECT h.started_at ${from} ORDER BY h.completed_at ASC NULLS LAST, h.id ASC LIMIT 1)`;
  const newest = (from: string) => `(SELECT h.run_id ${from} ORDER BY h.completed_at DESC NULLS FIRST, h.id DESC LIMIT 1)`;
  return [...read<StreakRow>(`WITH input(connection_id) AS (VALUES ${input}),
    successes AS MATERIALIZED (
      SELECT input.connection_id, (SELECT h.id FROM run_history AS h
        WHERE h.connector_instance_id = input.connection_id AND h.scheduler_managed AND h.status = 'succeeded'
          AND json_extract(h.facts_json, '$.recovery_only') IS NOT 1
        ORDER BY h.completed_at DESC NULLS FIRST, h.id DESC LIMIT 1) AS success_id
      FROM input
    ), frontier AS MATERIALIZED (
      SELECT successes.connection_id, successes.success_id, h.completed_at AS success_completed_at
      FROM successes LEFT JOIN run_history AS h ON h.id = successes.success_id
    ), counted AS MATERIALIZED (
      SELECT f.*,
        CASE WHEN f.success_id IS NULL THEN ${count(all)}
          WHEN f.success_completed_at IS NULL THEN 0 ELSE ${count(dated)} END AS dated_count,
        CASE WHEN f.success_id IS NULL THEN 0
          WHEN f.success_completed_at IS NULL THEN ${count(undatedNewer)} ELSE ${count(undated)} END AS undated_count
      FROM frontier AS f
    ), endpoints AS (
      SELECT f.*,
        CASE WHEN f.success_id IS NULL THEN ${oldest(all)}
          WHEN f.success_completed_at IS NULL THEN ${oldest(undatedNewer)}
          WHEN f.dated_count > 0 THEN ${oldest(dated)} ELSE ${oldest(undated)} END AS first_started_at,
        CASE WHEN f.success_id IS NULL THEN ${newest(all)}
          WHEN f.success_completed_at IS NULL THEN ${newest(undatedNewer)}
          WHEN f.undated_count > 0 THEN ${newest(undated)} ELSE ${newest(dated)} END AS latest_run_id
      FROM counted AS f WHERE f.dated_count + f.undated_count > 0
    )
    SELECT connection_id AS connectionId, dated_count + undated_count AS failures,
      CASE WHEN success_completed_at IS NOT NULL AND first_started_at < success_completed_at
        THEN success_completed_at ELSE first_started_at END AS since,
      latest_run_id AS latestRunId
    FROM endpoints ORDER BY connection_id ASC`, ids)].map(row => ({ ...row }));
}
