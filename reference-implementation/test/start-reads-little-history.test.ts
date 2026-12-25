// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a start reads from history before the server answers: the next boot number and the runs that the last one left
 * open; and what saving one event reads. All must come from an index, because the history can hold millions of events.
 *
 * Every scenario runs against real SQLite and, when configured, real PostgreSQL.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, mock } from "node:test";
import { Client } from "pg";

import { emitControllerBootedAndStashEpoch, reconcileOrphanedRunsAtBoot } from "../lib/controller-boot.ts";
import { clearCurrentBootEpoch, emitSpineEvent } from "../lib/spine.ts";
import { getDb } from "../server/db.ts";
import {
  BOOTED_EVENT_INDEXES,
  closePostgresStorage,
  postgresQuery,
  RUN_STARTED_INDEXES,
  runPostgresRunHistoryIndexMaintenance,
} from "../server/postgres-storage.ts";
import { rows, type StorageSpec } from "./helpers/auth-kill-fixture.ts";
import { createScenario } from "./helpers/auth-kill-scenarios.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const scenario = createScenario({
  postgres: POSTGRES_URL
    ? (databaseName, run) =>
        withTemporaryPostgresDatabase(
          { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName },
          run,
        )
    : null,
});

afterEach(clearCurrentBootEpoch);

/**
 * Enough other events that PostgreSQL has a reason to prefer an index. Their rows are not stored in event order, as
 * after an update that rewrote the history: that makes a read in event order look expensive to its planner.
 */
async function addOtherEvents(spec: StorageSpec): Promise<void> {
  const columns = `event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id, object_type, object_id,
    status, data_json, version`;
  const values = `'query.received', '2026-05-10T12:00:00.000Z', '2026-05-10T12:00:00.000Z', 'default', 'trc_other', 'client',
    'app', 'query', 'qry', 'succeeded', '{"note":"${"other ".repeat(50)}"}', 'v1'`;
  if (spec.backend === "postgres") {
    await postgresQuery(
      `INSERT INTO spine_events (event_id, ${columns}) SELECT 'evt_other_' || n, ${values} FROM generate_series(1, 5000) AS n`,
    );
    for (const part of [0, 1, 2, 3]) {
      // biome-ignore lint/performance/noAwaitInLoops: each part is stored after the one before it.
      await postgresQuery(`UPDATE spine_events SET version = version WHERE abs(hashtext(event_id)) % 4 = ${part}`);
    }
    await postgresQuery("ANALYZE spine_events");
    return;
  }
  getDb().exec(
    `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 5000)
     INSERT INTO spine_events (event_id, event_seq, ${columns})
     SELECT 'evt_other_' || n, n + (SELECT COALESCE(MAX(event_seq), 0) FROM spine_events), ${values} FROM numbers`,
  );
  getDb().exec("ANALYZE");
}

/** The plan of the statement that contains `text`, as `run` sends it. */
async function planOf(spec: StorageSpec, text: string, run: () => Promise<unknown>): Promise<string> {
  if (spec.backend === "postgres") {
    const plans: Promise<{ rows: { "QUERY PLAN": string }[] }>[] = [];
    const original = Client.prototype.query as (...args: unknown[]) => unknown;
    const spy = mock.method(Client.prototype, "query", function capture(this: Client, ...args: unknown[]) {
      if (typeof args[0] === "string" && args[0].includes(text)) {
        // Asked on the same connection just before the statement, so the settings of its transaction count.
        const params = Array.isArray(args[1]) ? args[1] : [];
        plans.push(original.call(this, `EXPLAIN ${args[0]}`, params) as (typeof plans)[number]);
      }
      return original.apply(this, args);
    } as never);
    await run();
    spy.mock.restore();
    assert.ok(plans[0], `a statement with ${text}`);
    return (await plans[0]).rows.map((row) => row["QUERY PLAN"]).join("\n");
  }
  const sent: string[] = [];
  const prototype = Object.getPrototypeOf(getDb()) as { prepare: (sql: string) => unknown };
  const original = prototype.prepare;
  const spy = mock.method(prototype, "prepare", function capture(this: unknown, sql: string) {
    sent.push(sql);
    return original.call(this, sql);
  });
  await run();
  spy.mock.restore();
  const statement = sent.find((sql) => sql.includes(text));
  assert.ok(statement, `a statement with ${text}`);
  const marks = (statement.match(/\?/g) ?? []).map(() => "x");
  return getDb()
    .prepare(`EXPLAIN QUERY PLAN ${statement}`)
    .all<{ detail: string }>(...marks)
    .map((row) => row.detail)
    .join("\n");
}

const boot = (controllerId: string) => emitControllerBootedAndStashEpoch({ controllerId });

scenario("each server counts its own starts", async () => {
  assert.equal((await boot("server-a")).seq, 1, "a server that never started here begins at 1");
  assert.equal((await boot("server-a")).seq, 2);
  assert.equal((await boot("server-b")).seq, 1);
  await emitSpineEvent({
    actor_id: "controller",
    actor_type: "runtime",
    data: { controller_id: "server-a" },
    event_type: "controller.booted",
  });
  assert.equal((await boot("server-a")).seq, 3, "an event without a number does not start the count again");
  assert.equal((await boot("server-b")).seq, 2);
});

scenario("a start finds its number and the open runs without reading the whole history", async (spec) => {
  await addOtherEvents(spec);
  const assertBootReads = async (controllerId: string, index: string) => {
    const plan = await planOf(spec, "next_seq", () => boot(controllerId));
    assert.ok(plan.includes(index), plan);
    assert.doesNotMatch(plan, /Seq Scan|Sort|TEMP B-TREE/, plan);
  };
  const walk = spec.backend === "postgres" ? "Index Scan Backward using spine_events_event_seq_key" : "INDEX idx_spine_events_seq";
  await assertBootReads("server-a", walk);
  if (spec.backend === "postgres") {
    // The first start after an update has walked; the index is built while the server runs.
    await runPostgresRunHistoryIndexMaintenance();
    await assertBootReads("server-a", BOOTED_EVENT_INDEXES[0].name);
    await assertBootReads("never-started-here", BOOTED_EVENT_INDEXES[0].name);
  }
  const epoch = await boot("server-a");
  const runsPlan = await planOf(spec, "AS awaiting_interaction", () => reconcileOrphanedRunsAtBoot(epoch));
  const index = spec.backend === "postgres" ? RUN_STARTED_INDEXES[0].name : "idx_spine_events_run_started";
  assert.ok(runsPlan.includes(index), runsPlan);
  assert.doesNotMatch(runsPlan, /Seq Scan on spine_events s\b|SCAN s$/m, runsPlan);
});

scenario("saving an event takes its number from an index, not from the whole history", async (spec) => {
  if (spec.backend === "postgres") return; // PostgreSQL numbers events with a sequence.
  await addOtherEvents(spec);
  const insert = readFileSync(new URL("../server/queries/spine/insert-event.sql", import.meta.url), "utf8");
  const values = Object.fromEntries([...insert.matchAll(/@(\w+)/gu)].map(([, name]) => [name, null]));
  const plan = getDb().prepare(`EXPLAIN QUERY PLAN ${insert}`).all<{ detail: string }>(values).map((row) => row.detail);
  assert.deepEqual(plan.filter((step) => step.includes("spine_events")), [
    "SEARCH spine_events USING COVERING INDEX idx_spine_events_seq (event_seq>?)",
  ]);
});

scenario("a run that ended keeps the first of its endings, and other runs keep their state", async (spec) => {
  const addRun = (runId: string, connection: string, status: string) =>
    rows(
      spec,
      `INSERT INTO run_history (run_id, connector_instance_id, connector_id, trigger_kind, source_json, status,
         known_gaps_json, started_at, records_emitted, attempt)
       VALUES (?, ?, 'acme', 'manual', '{}', ?, '[]', '2026-05-10T12:00:00.000Z', 3, 1) RETURNING run_id`,
      [runId, connection, status],
    );
  const addEnd = (eventId: string, runId: string, connection: string, type: string, at: string) =>
    rows(
      spec,
      `INSERT INTO spine_events (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type,
         actor_id, object_type, object_id, status, run_id, connector_instance_id, data_json, version)
       VALUES (?, ?, ?, ?, 'default', 'trc_end', 'runtime', 'acme', 'run', ?, '', ?, ?, ?, 'v1') RETURNING event_id`,
      [eventId, type, at, at, runId, runId, connection, JSON.stringify({ reason: eventId })],
    );
  await addRun("run_1", "cin_a", "running");
  await addRun("run_1", "cin_b", "running");
  await addRun("run_2", "cin_a", "succeeded");
  await addRun("run_3", "cin_a", "running");
  await addEnd("evt_late", "run_1", "cin_a", "run.failed", "2026-05-10T14:00:00.000Z");
  await addEnd("evt_tie_b", "run_1", "cin_a", "run.cancelled", "2026-05-10T13:00:00.000Z");
  await addEnd("evt_tie_a", "run_1", "cin_a", "run.completed", "2026-05-10T13:00:00.000Z");
  await addEnd("evt_other", "run_1", "cin_b", "run.browser_surface_failed", "2026-05-10T15:00:00.000Z");
  await addEnd("evt_done", "run_2", "cin_a", "run.failed", "2026-05-10T13:00:00.000Z");

  const epoch = await boot("server-a");
  assert.equal((await reconcileOrphanedRunsAtBoot(epoch)).repaired, 2);
  assert.deepEqual(
    (
      await rows<Record<string, unknown>>(
        spec,
        `SELECT run_id, connector_instance_id, status, terminal_reason, completed_at FROM run_history
          ORDER BY run_id, connector_instance_id`,
      )
    ).map((row) => Object.values(row)),
    [
      ["run_1", "cin_a", "succeeded", "evt_tie_a", "2026-05-10T13:00:00.000Z"],
      ["run_1", "cin_b", "surface_failed", "evt_other", "2026-05-10T15:00:00.000Z"],
      ["run_2", "cin_a", "succeeded", null, null],
      ["run_3", "cin_a", "running", null, null],
    ],
  );
  assert.equal((await reconcileOrphanedRunsAtBoot(epoch)).repaired, 0, "a second pass finds nothing");
});
