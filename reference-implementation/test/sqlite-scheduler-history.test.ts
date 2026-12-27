// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readLatestProductHistory, readScheduledFailureStreaks } from "../server/stores/sqlite-scheduler-history.ts";

const schemaSource = readFileSync(new URL("../server/db.ts", import.meta.url), "utf8");
const schema = schemaSource.match(/^CREATE TABLE IF NOT EXISTS run_history \([\s\S]*?^\);/m)?.[0];
const indexes = [...schemaSource.matchAll(/^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (idx_run_history_[a-z_]+|uniq_run_history_run_id_instance)\n {2}ON run_history\([\s\S]*?;/gm)]
  .map((match) => match[0]);
assert.ok(schema);
assert.ok(indexes.some((sql) => sql.includes("idx_run_history_instance_latest")));
assert.ok(indexes.some((sql) => sql.includes("idx_run_history_scheduled_status_completed")));

const columns = "id, connector_instance_id, connector_id, source_json, status, records_emitted, reported_records_emitted, checkpoint_summary_json, known_gaps_json, connector_error_json, run_id, trace_id, failure_reason, terminal_reason, started_at, completed_at, error, attempt, scheduler_managed, facts_json, actor_type";
const ids = ["zone", "empty", "none", "tie", "null", "overlap", "manual", "recover", "other", "fixture-é", "fixture-e\u0301"];
const binds = ids.map(() => "?").join(", ");
const rows: ReadonlyArray<readonly [string, string, string, string, string | null, number, string]> = [
  ["none", "n1", "failed", "2026-01-01", "2026-01-02", 1, "{}"],
  ["none", "n2", "failed", "2026-01-03", "2026-01-04", 1, "{}"],
  ["tie", "t1", "failed", "2026-01-01", "2026-01-03", 1, "{}"],
  ["tie", "t2", "succeeded", "2026-01-02", "2026-01-03", 1, "{}"],
  ["tie", "t3", "failed", "2026-01-02", "2026-01-03", 1, "{}"],
  ["null", "x1", "failed", "2026-01-01", "2026-01-02", 1, "{}"],
  ["null", "x2", "failed", "2026-01-02", null, 1, "{}"],
  ["null", "x3", "succeeded", "2026-01-03", null, 1, "{}"],
  ["null", "x4", "failed", "2026-01-04", null, 1, "{}"],
  ["overlap", "o1", "succeeded", "2026-01-02", "2026-01-03", 1, "{}"],
  ["overlap", "o2", "failed", "2026-01-01", "2026-01-04", 1, "{}"],
  ["overlap", "o3", "failed", "2025-01-01", "2026-01-05", 1, "{}"],
  ["zone", "z1", "succeeded", "2026-01-01T01:00:00-05:00", "2026-01-01T03:00:00-05:00", 1, "{}"],
  ["zone", "z2", "failed", "2026-01-01T02:00:00+02:00", "2026-01-01T04:00:00+02:00", 1, "{}"],
  ["manual", "m1", "succeeded", "2026-01-01", "2026-01-02", 1, "{}"],
  ["manual", "m2", "failed", "2026-01-03", "2026-01-04", 1, "{}"],
  ["manual", "m3", "succeeded", "2026-01-05", "2026-01-06", 0, "{}"],
  ["recover", "r1", "failed", "2026-01-01", "2026-01-02", 1, "{}"],
  ["recover", "r2", "succeeded", "2026-01-03", "2026-01-04", 1, '{"recovery_only":true}'],
  ["recover", "r3", "failed", "2026-01-05", "2026-01-06", 1, '{"recovery_only":true}'],
  ["other", "a1", "failed", "2026-01-01", "2026-01-02", 1, "{}"],
  ["other", "a2", "abandoned", "2026-01-03", "2026-01-04", 1, "{}"],
  ["other", "a3", "running", "2026-01-05", null, 1, "{}"],
  ["fixture-é", "u1", "failed", "2026-01-01", "2026-01-02", 1, "{}"],
  ["fixture-e\u0301", "u2", "failed", "2026-01-01", "2026-01-02", 1, "{}"],
  // With a dated success the dated and undated newer ranges both contribute.
  ["tie", "t4", "failed", "2026-01-04", null, 1, "{}"],
];

test("SQLite product heads and scheduled streaks equal the previous rank over ordinary history", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(schema);
    for (const index of indexes) db.exec(index);
    const insert = db.prepare(`INSERT INTO run_history
      (connector_instance_id, run_id, status, started_at, completed_at, scheduler_managed, facts_json, connector_id, source_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'fixture', '{}')`);
    for (const row of rows) insert.run(...row);
    const read = <Row>(sql: string, params: readonly (string | number | null)[]): Row[] =>
      db.prepare(sql).all(...params) as unknown as Row[];
    type HistoryRow = Record<string, unknown> & { connector_id: string; connector_instance_id: string };
    const plainRows = (values: readonly HistoryRow[]) => values.map((row) => ({ ...row }));
    for (const [status, settled] of [[null, false], ["succeeded", false], [null, true]] as const) {
      const predicate = settled ? "AND status <> 'running'" : "AND (? IS NULL OR status = ?)";
      const old = read<HistoryRow>(`SELECT ${columns} FROM (
        SELECT ${columns}, ROW_NUMBER() OVER (PARTITION BY connector_instance_id
          ORDER BY COALESCE(completed_at, started_at) DESC, id DESC) AS row_rank
        FROM run_history WHERE connector_instance_id IN (${binds}) ${predicate}
      ) ranked WHERE row_rank = 1 ORDER BY connector_id ASC, connector_instance_id ASC`,
      settled ? ids : [...ids, status, status]);
      assert.deepEqual(plainRows(readLatestProductHistory<HistoryRow>(read, ids, columns, status, settled)), plainRows(old));
    }
    const oldStreak = read<{ connector_instance_id: string; failures: number; since: string | null; latest_run_id: string | null }>(`WITH ranked AS (
      SELECT connector_instance_id, status, started_at, run_id,
        ROW_NUMBER() OVER (PARTITION BY connector_instance_id ORDER BY completed_at DESC NULLS FIRST, id DESC) AS position,
        SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) OVER (PARTITION BY connector_instance_id ORDER BY completed_at DESC NULLS FIRST, id DESC ROWS UNBOUNDED PRECEDING) AS successes
      FROM run_history WHERE connector_instance_id IN (${binds}) AND scheduler_managed AND status <> 'running'
        AND json_extract(facts_json, '$.recovery_only') IS NOT 1
    ), streak AS (SELECT * FROM ranked WHERE successes = 0 AND status = 'failed'),
    summary AS (
      SELECT connector_instance_id, COUNT(*) AS failures,
        (SELECT oldest.started_at FROM streak AS oldest WHERE oldest.connector_instance_id = streak.connector_instance_id ORDER BY oldest.position DESC LIMIT 1) AS first_started_at,
        (SELECT success.completed_at FROM run_history AS success WHERE success.connector_instance_id = streak.connector_instance_id AND success.scheduler_managed AND success.status = 'succeeded' AND json_extract(success.facts_json, '$.recovery_only') IS NOT 1 ORDER BY success.completed_at DESC NULLS FIRST, success.id DESC LIMIT 1) AS success_completed_at,
        (SELECT newest.run_id FROM streak AS newest WHERE newest.connector_instance_id = streak.connector_instance_id ORDER BY newest.position LIMIT 1) AS latest_run_id
      FROM streak GROUP BY connector_instance_id
    )
    SELECT connector_instance_id, failures,
      CASE WHEN success_completed_at IS NOT NULL AND first_started_at < success_completed_at THEN success_completed_at ELSE first_started_at END AS since,
      latest_run_id FROM summary`, ids).map((row) => ({
      connectionId: row.connector_instance_id, failures: row.failures, since: row.since, latestRunId: row.latest_run_id,
    }));
    const actual = readScheduledFailureStreaks(read, ids);
    assert.deepEqual(actual, oldStreak);
    assert.deepEqual(actual.find((r) => r.connectionId === "tie"), { connectionId: "tie", failures: 2, since: "2026-01-03", latestRunId: "t4" });
    assert.deepEqual(actual.find((r) => r.connectionId === "null"), { connectionId: "null", failures: 1, since: "2026-01-04", latestRunId: "x4" });
    assert.equal(actual.some((r) => r.connectionId === "empty"), false);
  } finally {
    db.close();
  }
});
