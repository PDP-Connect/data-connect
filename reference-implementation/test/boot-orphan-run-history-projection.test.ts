// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Boot-time orphan reconciliation must terminalise the `run_history`
 * projection, not only the spine.
 *
 * A run whose controller died leaves `run_history.status = 'running'`
 * forever unless the abandon is projected. That stale row is not
 * cosmetic: `getActiveRun` reads it, so a new run on the same connection
 * is refused with 409 `active_run_exists`, and the stream's coverage
 * checkpoint never leaves not_staged/not_committed.
 *
 * Design contract: docs/run-reconciliation-design-brief.md §3.4 / Stage 6.
 */

import assert from "node:assert/strict";
import test from "node:test";
import Database from "./helpers/sqlite-driver.ts";
import {
  emitControllerBootedAndStashEpoch,
  reconcileOrphanedRunsAtBoot,
  recordControllerClosing,
} from "../lib/controller-boot.ts";
import { clearCurrentBootEpoch, emitSpineEvent } from "../lib/spine.ts";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const CONNECTOR_ID = "acme";
const INSTANCE_ID = "cin_0123456789abcdef01234567";

/**
 * Seed the pair a live run actually writes: the `run.started` spine event
 * (carrying its connection identity, as `emitSpineEvent` requires) and the
 * `run_history` row that event's projection creates. `records_emitted` is
 * seeded non-zero so the retention assertion has something to lose.
 */
function seedRunningRun(
  dbPath: string,
  { event_id, run_id, records_emitted = 0 }: { event_id: string; records_emitted?: number; run_id: string }
) {
  const raw = new Database(dbPath);
  try {
    const ts = "2026-05-10T12:00:00.000Z";
    raw
      .prepare(
        `
      INSERT INTO spine_events
        (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id,
         actor_type, actor_id, object_type, object_id, status, run_id,
         source_kind, source_id, connector_instance_id, data_json, version)
      VALUES (?, 'run.started', ?, ?, 'default', 'trc_seed', 'runtime', ?, 'run', ?, 'started', ?,
              'connector', ?, ?, ?, 'v1')
      `
      )
      .run(
        event_id,
        ts,
        ts,
        CONNECTOR_ID,
        run_id,
        run_id,
        CONNECTOR_ID,
        INSTANCE_ID,
        JSON.stringify({ connection_id: INSTANCE_ID, connector_instance_id: INSTANCE_ID })
      );
    raw
      .prepare(
        `
      INSERT INTO run_history
        (run_id, connector_instance_id, connector_id, trigger_kind, source_json,
         status, known_gaps_json, started_at, records_emitted, attempt)
      VALUES (?, ?, ?, 'manual', '{}', 'running', '[]', ?, ?, 1)
      `
      )
      .run(run_id, INSTANCE_ID, CONNECTOR_ID, ts, records_emitted);
  } finally {
    raw.close();
  }
}

function readRunHistory(dbPath: string, runId: string) {
  const raw = new Database(dbPath);
  try {
    return raw
      .prepare(
        "SELECT status, terminal_reason, completed_at, records_emitted, facts_json FROM run_history WHERE run_id = ?"
      )
      .get(runId) as
      | {
          completed_at: string | null;
          facts_json: string | null;
          records_emitted: number;
          status: string;
          terminal_reason: string | null;
        }
      | undefined;
  } finally {
    raw.close();
  }
}

test("boot reconciliation terminalises an orphaned run_history row with a typed reason", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  try {
    seedRunningRun(dbPath, { event_id: "evt_orphan_proj_1", run_id: "run_orphan_proj_1" });

    const epoch = await emitControllerBootedAndStashEpoch({
      bootEpoch: "boot-epoch-proj-1",
      controllerId: "host-test",
    });
    await reconcileOrphanedRunsAtBoot(epoch);

    const row = readRunHistory(dbPath, "run_orphan_proj_1");
    assert.ok(row, "seeded run_history row should still exist");
    assert.equal(row.status, "abandoned", "an orphaned run must not stay 'running' after boot reconciliation");
    // Honest and typed — never silently deleted, never left running.
    assert.equal(row.terminal_reason, "controller_terminated_before_run_finished");
    assert.ok(row.completed_at, "a terminalised run must carry a completion timestamp");
  } finally {
    closeDb();
    clearCurrentBootEpoch();
  }
});

// Investigation 2026-08-22 (run_1787406305278): the terminal reason alone
// is an unverifiable claim from run_history — confirming a real controller
// restart happened required correlating raw spine events against container
// logs across a deploy. The boot-abandon event already carries the epoch
// transition as evidence (original_boot_epoch !== reconciled_by_boot_epoch);
// this asserts it survives the projection into facts_json so a reader can
// confirm the claim from the row alone.
test("boot reconciliation projects boot-epoch provenance into facts_json", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  try {
    seedRunningRun(dbPath, { event_id: "evt_orphan_provenance_1", run_id: "run_orphan_provenance_1" });

    const epoch = await emitControllerBootedAndStashEpoch({
      bootEpoch: "boot-epoch-provenance-new",
      controllerId: "host-test",
    });
    await reconcileOrphanedRunsAtBoot(epoch);

    const row = readRunHistory(dbPath, "run_orphan_provenance_1");
    assert.ok(row, "seeded run_history row should still exist");
    assert.ok(row.facts_json, "an abandoned run must carry facts_json with its provenance");
    const facts = JSON.parse(row.facts_json ?? "{}");
    // seedRunningRun's run.started carries no boot_epoch (legacy shape), so
    // the orphan's original epoch is honestly null — the reconciling boot's
    // epoch is what proves a real transition happened.
    assert.equal(facts.original_boot_epoch, null);
    assert.equal(
      facts.reconciled_by_boot_epoch,
      "boot-epoch-provenance-new",
      "must record which boot adjudicated this orphan, so the claim is verifiable from the row alone"
    );
    assert.equal(facts.source, "recovery_worker");
  } finally {
    closeDb();
    clearCurrentBootEpoch();
  }
});

test("boot reconciliation retains records already committed by the orphaned run", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  try {
    seedRunningRun(dbPath, { event_id: "evt_orphan_proj_2", records_emitted: 42, run_id: "run_orphan_proj_2" });

    const epoch = await emitControllerBootedAndStashEpoch({
      bootEpoch: "boot-epoch-proj-2",
      controllerId: "host-test",
    });
    await reconcileOrphanedRunsAtBoot(epoch);

    const row = readRunHistory(dbPath, "run_orphan_proj_2");
    assert.ok(row, "seeded run_history row should still exist");
    assert.equal(row.status, "abandoned");
    // Per the RI-owner ruling, valid collected records always stay committed:
    // terminalising the run must not revise its yield down to the
    // reconciler's own zero.
    assert.equal(row.records_emitted, 42, "records already committed by the run must survive reconciliation");
  } finally {
    closeDb();
    clearCurrentBootEpoch();
  }
});

test("boot reconciliation retains durable batches recorded before a SIGKILL", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  try {
    const runId = "run_orphan_durable_batch_1";
    seedRunningRun(dbPath, { event_id: "evt_orphan_batch_1", run_id: runId });

    // This is the production ordering: the resource server has durably
    // accepted a batch and the runtime has recorded its cumulative emitted
    // count, but SIGKILL arrives before the connector can emit a terminal
    // event. The boot reconciler is the next writer to touch the run.
    await emitSpineEvent({
      actor_id: CONNECTOR_ID,
      actor_type: "runtime",
      data: {
        batch_size: 3,
        connector_instance_id: INSTANCE_ID,
        records_accepted: 3,
        records_emitted: 3,
        records_flushed: 3,
        source: { id: CONNECTOR_ID, kind: "connector" },
        total_records_flushed: 3,
      },
      event_type: "run.batch_ingested",
      object_id: runId,
      object_type: "run",
      run_id: runId,
      status: "succeeded",
      stream_id: "items",
    });

    const epoch = await emitControllerBootedAndStashEpoch({
      bootEpoch: "boot-epoch-orphan-batch-1",
      controllerId: "host-test",
    });
    await reconcileOrphanedRunsAtBoot(epoch);

    const row = readRunHistory(dbPath, runId);
    assert.ok(row, "seeded run_history row should still exist");
    assert.equal(row.status, "abandoned");
    assert.equal(
      row.records_emitted,
      3,
      "a durable batch written before SIGKILL must not be replaced by the schema default"
    );
    assert.equal(JSON.parse(row.facts_json ?? "{}").records_emitted, 3);
  } finally {
    closeDb();
    clearCurrentBootEpoch();
  }
});

test("boot reconciliation leaves a run from the CURRENT incarnation running", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  try {
    const epoch = await emitControllerBootedAndStashEpoch({
      bootEpoch: "boot-epoch-proj-3",
      controllerId: "host-test",
    });
    // Stamped with THIS boot's epoch — the counterweight. A genuinely
    // active run must survive reconciliation untouched; over-correcting
    // here would kill live runs.
    const raw = new Database(dbPath);
    try {
      const ts = "2026-05-10T12:00:00.000Z";
      raw
        .prepare(
          `
        INSERT INTO spine_events
          (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id,
           actor_type, actor_id, object_type, object_id, status, run_id,
           source_kind, source_id, connector_instance_id, data_json, version)
        VALUES (?, 'run.started', ?, ?, 'default', 'trc_live', 'runtime', ?, 'run', ?, 'started', ?,
                'connector', ?, ?, ?, 'v1')
        `
        )
        .run(
          "evt_live_proj_3",
          ts,
          ts,
          CONNECTOR_ID,
          "run_live_proj_3",
          "run_live_proj_3",
          CONNECTOR_ID,
          INSTANCE_ID,
          JSON.stringify({
            boot_epoch: epoch.boot_epoch,
            connection_id: INSTANCE_ID,
            connector_instance_id: INSTANCE_ID,
            controller_id: epoch.controller_id,
            seq: epoch.seq,
          })
        );
      raw
        .prepare(
          `
        INSERT INTO run_history
          (run_id, connector_instance_id, connector_id, trigger_kind, source_json,
           status, known_gaps_json, started_at, records_emitted, attempt)
        VALUES (?, ?, ?, 'manual', '{}', 'running', '[]', ?, 0, 1)
        `
        )
        .run("run_live_proj_3", INSTANCE_ID, CONNECTOR_ID, ts);
    } finally {
      raw.close();
    }

    await reconcileOrphanedRunsAtBoot(epoch);

    const row = readRunHistory(dbPath, "run_live_proj_3");
    assert.ok(row, "the live run's row should still exist");
    assert.equal(row.status, "running", "a run owned by the current incarnation must NOT be terminalised");
    assert.equal(row.terminal_reason, null);
  } finally {
    closeDb();
    clearCurrentBootEpoch();
  }
});

test("boot reconciliation repairs a run_history row left running against an already-terminal spine", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  try {
    // The live shape: a prior raw-INSERT abandon terminalised the spine but
    // never projected, so the row still claims `running`. The orphan SELECT
    // skips this run precisely BECAUSE it already has a terminal event, so
    // only the drift repair can heal it.
    seedRunningRun(dbPath, { event_id: "evt_drift_1", records_emitted: 7, run_id: "run_drift_1" });
    const raw = new Database(dbPath);
    try {
      const ts = "2026-05-10T13:00:00.000Z";
      raw
        .prepare(
          `
        INSERT INTO spine_events
          (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id,
           actor_type, actor_id, object_type, object_id, status, run_id, connector_instance_id, data_json, version)
        VALUES (?, 'run.abandoned', ?, ?, 'default', 'trc_seed', 'runtime', ?, 'run', ?, 'abandoned', ?, ?, ?, 'v1')
        `
        )
        .run(
          "evt_drift_1_abandon",
          ts,
          ts,
          CONNECTOR_ID,
          "run_drift_1",
          "run_drift_1",
          INSTANCE_ID,
          JSON.stringify({ reason: "controller_terminated_before_run_finished" })
        );
    } finally {
      raw.close();
    }

    const epoch = await emitControllerBootedAndStashEpoch({
      bootEpoch: "boot-epoch-drift-1",
      controllerId: "host-test",
    });
    const result = await reconcileOrphanedRunsAtBoot(epoch);

    assert.equal(result.selected, 0, "an already-terminal run is not an orphan the SELECT can see");
    assert.equal(result.repaired, 1, "drift repair must be what heals it");

    const row = readRunHistory(dbPath, "run_drift_1");
    assert.ok(row, "the drifted row should still exist");
    assert.equal(row.status, "abandoned", "the projection must adopt the spine's terminal status");
    assert.equal(row.terminal_reason, "controller_terminated_before_run_finished");
    assert.equal(row.completed_at, "2026-05-10T13:00:00.000Z", "completion is when the run actually ended");
    assert.equal(row.records_emitted, 7, "repair must not revise a committed yield down to zero");
  } finally {
    closeDb();
    clearCurrentBootEpoch();
  }
});

test("boot reconciliation repairs BOTH connections when two share one run_id", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  try {
    // run_id is NOT unique across connections (stores/run-history-writer.ts),
    // and the live instance carried exactly this shape: two connections
    // sharing one run_id, each with its own run_history row. Repair is
    // per-row, so BOTH must be terminalised — a reader that treated run_id
    // as the identity would leave one connection stuck running forever.
    // Duplicate terminal events sharing one occurred_at are seeded too, so
    // the earliest-terminal choice cannot depend on an unstable tie-break.
    const SECOND_INSTANCE_ID = "cin_fedcba9876543210fedcba98";
    const runId = "run_shared_1";
    seedRunningRun(dbPath, { event_id: "evt_shared_1", run_id: runId });
    const raw = new Database(dbPath);
    try {
      const ts = "2026-05-10T12:00:00.000Z";
      raw
        .prepare(
          `
        INSERT INTO run_history
          (run_id, connector_instance_id, connector_id, trigger_kind, source_json,
           status, known_gaps_json, started_at, records_emitted, attempt)
        VALUES (?, ?, ?, 'manual', '{}', 'running', '[]', ?, 0, 1)
        `
        )
        .run(runId, SECOND_INSTANCE_ID, CONNECTOR_ID, ts);
      // Two terminal events sharing one occurred_at — also live-observed, and
      // what makes an unordered tie-break non-deterministic.
      const terminalTs = "2026-05-10T13:00:00.000Z";
      const terminalPairs = [
        ["evt_shared_1_abandon_a", INSTANCE_ID],
        ["evt_shared_1_abandon_b", SECOND_INSTANCE_ID],
        ["evt_shared_1_abandon_tie", INSTANCE_ID],
      ] as const;
      for (const [eventId, connectionId] of terminalPairs) {
        raw
          .prepare(
            `
          INSERT INTO spine_events
            (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id,
             actor_type, actor_id, object_type, object_id, status, run_id, connector_instance_id, data_json, version)
          VALUES (?, 'run.abandoned', ?, ?, 'default', 'trc_seed', 'runtime', ?, 'run', ?, 'abandoned', ?, ?, ?, 'v1')
          `
          )
          .run(
            eventId,
            terminalTs,
            terminalTs,
            CONNECTOR_ID,
            runId,
            runId,
            connectionId,
            JSON.stringify({ reason: "controller_terminated_before_run_finished" })
          );
      }
    } finally {
      raw.close();
    }

    const epoch = await emitControllerBootedAndStashEpoch({
      bootEpoch: "boot-epoch-shared-1",
      controllerId: "host-test",
    });
    const result = await reconcileOrphanedRunsAtBoot(epoch);
    assert.equal(result.repaired, 2, "both connections' rows must be repaired, not just one");

    const rows = readRunHistoryRows(dbPath, runId);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.status, "abandoned");
      // The regression: one row kept a null reason when the query grouped.
      assert.equal(
        row.terminal_reason,
        "controller_terminated_before_run_finished",
        `connection ${row.connector_instance_id} must carry the terminal reason`
      );
      assert.equal(row.completed_at, "2026-05-10T13:00:00.000Z");
    }
  } finally {
    closeDb();
    clearCurrentBootEpoch();
  }
});

function readRunHistoryRows(dbPath: string, runId: string) {
  const raw = new Database(dbPath);
  try {
    return raw
      .prepare(
        "SELECT connector_instance_id, status, terminal_reason, completed_at FROM run_history WHERE run_id = ? ORDER BY connector_instance_id"
      )
      .all(runId) as {
      completed_at: string | null;
      connector_instance_id: string;
      status: string;
      terminal_reason: string | null;
    }[];
  } finally {
    raw.close();
  }
}

function tempDbPath() {
  return makeTemporaryDbPath("pdpp-boot-recon-proj-");
}

// The durable projection must tell the same story as the spine event for a
// run that died while the owner was still being asked for input. Without
// this, the console would read `controller_terminated_before_run_finished`
// for a run whose owner had already been sent a real, now-useless OTP.
test("boot reconciliation projects the awaiting-owner-interaction reason into run_history", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  try {
    seedRunningRun(dbPath, { event_id: "evt_proj_otp", records_emitted: 3, run_id: "run_proj_awaiting_otp" });
    // The connector asked the owner for a code; no terminal interaction event
    // ever followed, so the owner was still being waited on.
    const raw = new Database(dbPath);
    try {
      const ts = "2026-05-10T12:00:05.000Z";
      raw
        .prepare(
          `
        INSERT INTO spine_events
          (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id,
           actor_type, actor_id, object_type, object_id, status, run_id,
           interaction_id, data_json, version)
        VALUES (?, 'run.interaction_required', ?, ?, 'default', 'trc_seed', 'runtime', ?, 'run', ?, 'started', ?, ?, '{}', 'v1')
        `
        )
        .run("evt_proj_int_req", ts, ts, CONNECTOR_ID, "run_proj_awaiting_otp", "run_proj_awaiting_otp", "int_proj_1");
    } finally {
      raw.close();
    }

    const epoch = await emitControllerBootedAndStashEpoch({
      bootEpoch: "boot-proj-otp",
      controllerId: "host-test",
    });
    await reconcileOrphanedRunsAtBoot(epoch);

    const row = readRunHistory(dbPath, "run_proj_awaiting_otp");
    assert.ok(row, "run_history row must survive reconciliation");
    assert.equal(row.status, "abandoned");
    assert.equal(
      row.terminal_reason,
      "controller_terminated_while_awaiting_owner_interaction",
      "run_history must carry the same reason as the spine event"
    );
    assert.equal(row.records_emitted, 3, "reconciliation must not discard collected work");
  } finally {
    clearCurrentBootEpoch();
    closeDb();
  }
});

type DriftFixtureQuery = (sql: string, params: readonly (string | null)[]) => Promise<unknown[]>;

async function exerciseTerminalDriftIsolation(query: DriftFixtureQuery, postgres: boolean): Promise<void> {
  const runId = `run_scope_fixture_${Date.now()}_${Math.round(Math.random() * 1e8)}`;
  const first = `${runId}_a`;
  const second = `${runId}_b`;
  const started = "2026-05-10T12:00:00.000Z";
  const terminalA = "2026-05-10T13:01:00.000Z";
  const terminalB = "2026-05-10T13:02:00.000Z";
  const sql = (source: string) => postgres ? source : source.replace(/::jsonb/gu, "");
  const addRow = (connectionId: string) => query(sql(`
    INSERT INTO run_history
      (run_id, connector_instance_id, connector_id, trigger_kind, source_json,
       status, known_gaps_json, started_at, records_emitted, attempt)
    VALUES ($1, $2, 'shared_fixture', 'manual', '{}', 'running', '[]', $3, 3, 1)
  `), [runId, connectionId, started]);
  await addRow(first);
  await addRow(second);
  const addTerminal = (connectionId: string | null, at: string, reason: string) =>
    query(sql(`
      INSERT INTO spine_events
        (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
         object_type, object_id, status, run_id, connector_instance_id, data_json, version)
      VALUES ($1, 'run.abandoned', $2, $2, 'default', 'fixture-trace', 'controller', 'fixture-controller',
        'run', $3, 'abandoned', $3, $4, $5::jsonb, 'v1')
    `), [`${runId}:${connectionId ?? "unattributed"}`, at, runId, connectionId, JSON.stringify({ reason })]);
  await addTerminal(null, "2026-05-10T13:00:00.000Z", "unattributed");
  await addTerminal(first, terminalA, "fixture-a");
  // No started spine events: isolate the drift repair, not orphan selection.
  const epoch = await emitControllerBootedAndStashEpoch({ bootEpoch: `${runId}_boot`, controllerId: "fixture-controller" });
  const readRows = () => query(sql(`
    SELECT connector_instance_id, status, terminal_reason
    FROM run_history WHERE run_id = $1 ORDER BY connector_instance_id
  `), [runId]);
  assert.equal((await reconcileOrphanedRunsAtBoot(epoch)).repaired, 1);
  assert.deepEqual((await readRows()).map((row) => ({ ...(row as object) })), [
    { connector_instance_id: first, status: "abandoned", terminal_reason: "fixture-a" },
    { connector_instance_id: second, status: "running", terminal_reason: null },
  ]);
  await addTerminal(second, terminalB, "fixture-b");
  assert.equal((await reconcileOrphanedRunsAtBoot(epoch)).repaired, 1);
  assert.deepEqual((await readRows()).map((row) => ({ ...(row as object) })), [
    { connector_instance_id: first, status: "abandoned", terminal_reason: "fixture-a" },
    { connector_instance_id: second, status: "abandoned", terminal_reason: "fixture-b" },
  ]);
}

function sqliteFixtureQuery(raw: InstanceType<typeof Database>): DriftFixtureQuery {
  return (sql, params) => {
    // Expand repeated placeholders to positional bindings for the SQLite fixture.
    const values: (string | null)[] = [];
    const statement = sql.replace(/\$([1-9][0-9]*)/gu, (_match, index: string) => {
      values.push(params[Number(index) - 1] ?? null);
      return "?";
    });
    const stmt = raw.prepare(statement);
    if (statement.trimStart().startsWith("SELECT")) {
      return Promise.resolve(stmt.all(...values));
    }
    stmt.run(...values);
    return Promise.resolve([]);
  };
}

test("SQLite boot drift repair requires a terminal event from the same exact connection", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  const raw = new Database(dbPath);
  try {
    await exerciseTerminalDriftIsolation(sqliteFixtureQuery(raw), false);
  } finally {
    raw.close();
    closeDb();
    clearCurrentBootEpoch();
  }
});

interface EndedCase {
  /** What the run was asking when its process ended. */
  readonly asks?: { readonly answered?: boolean; readonly ownerAction: string };
  /** The server that ran it wrote down that it was closing. */
  readonly closed?: boolean;
  readonly endedBy: "close" | "crash" | null;
  /** It ran on a version from before closes were written down. */
  readonly oldVersion?: boolean;
  readonly previousExit?: "other" | "self";
}

const HOW_RUNS_END: Record<string, EndedCase> = {
  "the desktop app stopped the server": { endedBy: "close", previousExit: "other" },
  "the process went away without a word": { endedBy: "crash" },
  "the server closed": { closed: true, endedBy: "close" },
  "the server closed, and the desktop app saw it end": { closed: true, endedBy: "close", previousExit: "self" },
  "the server ended by itself under the desktop app": { endedBy: "crash", previousExit: "self" },
  "the version could not say how it ended": { endedBy: "close", oldVersion: true, previousExit: "self" },
  "waiting for a browser sign-in": { asks: { ownerAction: "act_elsewhere" }, endedBy: null },
  "waiting for a browser sign-in, then answered": {
    asks: { answered: true, ownerAction: "act_elsewhere" },
    endedBy: "crash",
  },
  "waiting for a browser sign-in while the server closed": {
    asks: { ownerAction: "act_elsewhere" },
    closed: true,
    endedBy: null,
  },
  "waiting for something no person does": { asks: { ownerAction: "none" }, endedBy: "crash" },
};

/** Each case is one server that runs a sync, ends its way, and the next server that says how it ended. */
async function exerciseHowRunsEnded(query: DriftFixtureQuery): Promise<void> {
  const suffix = `${Date.now()}_${Math.round(Math.random() * 1e8)}`;
  const controllerId = `ended_${suffix}`;
  const boot = (name: string) =>
    emitControllerBootedAndStashEpoch({ bootEpoch: `${name}_${suffix}`, controllerId });
  for (const [index, [name, ended]] of Object.entries(HOW_RUNS_END).entries()) {
    const runId = `run_ended_${index}_${suffix}`;
    const event = (type: string, data: Record<string, unknown>) =>
      emitSpineEvent({
        actor_id: CONNECTOR_ID,
        actor_type: "runtime",
        data: { connection_id: INSTANCE_ID, connector_instance_id: INSTANCE_ID, ...data },
        event_type: type,
        object_id: runId,
        object_type: "run",
        run_id: runId,
        status: "started",
      });
    // biome-ignore lint/performance/noAwaitInLoops: one server after the other.
    const epoch = await boot(`runs_${index}`);
    await event("run.started", { ...epoch, ...(ended.oldVersion ? {} : { closes_are_recorded: true }) });
    if (ended.asks) {
      const request = { assistance_request_id: `asst_${runId}`, owner_action: ended.asks.ownerAction };
      await event("run.assistance_requested", request);
      if (ended.asks.answered) {
        await event("run.assistance_resolved", request);
      }
    }
    if (ended.closed) {
      await recordControllerClosing();
    }
    clearCurrentBootEpoch();
    const next = await boot(`next_${index}`);
    const { crashed } = await reconcileOrphanedRunsAtBoot(next, { previousExit: ended.previousExit });
    const [row] = (await query(
      "SELECT terminal_reason, facts_json, (SELECT data_json FROM spine_events WHERE run_id = $1 AND event_type = 'run.abandoned') AS event_json FROM run_history WHERE run_id = $2",
      [runId, runId]
    )) as { event_json: unknown; facts_json: unknown; terminal_reason: string }[];
    const read = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value) as { ended_by?: string };
    assert.equal(read(row?.facts_json).ended_by ?? null, ended.endedBy, name);
    assert.equal(read(row?.event_json).ended_by ?? null, ended.endedBy, `${name}: the event says the same`);
    assert.equal(
      row?.terminal_reason,
      ended.endedBy === null
        ? "controller_terminated_while_awaiting_owner_interaction"
        : "controller_terminated_before_run_finished",
      name
    );
    assert.deepEqual(crashed, ended.endedBy === "crash" ? [{ connectorInstanceId: INSTANCE_ID, runId }] : [], name);
  }
}

test("SQLite: the next start says whether DataConnect closed or crashed under a sync", async () => {
  const dbPath = tempDbPath();
  initDb(dbPath);
  const raw = new Database(dbPath);
  try {
    await exerciseHowRunsEnded(sqliteFixtureQuery(raw));
  } finally {
    raw.close();
    closeDb();
    clearCurrentBootEpoch();
  }
});

if (configuredPostgresTestUrl) {
  const databaseUrl = configuredPostgresTestUrl;
  test("PostgreSQL boot drift repair requires a terminal event from the same exact connection", async () => {
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    try {
      await exerciseTerminalDriftIsolation(async (sql, params) => (await postgresQuery(sql, [...params])).rows, true);
    } finally {
      await closePostgresStorage();
      closeDb();
      clearCurrentBootEpoch();
    }
  });

  test("PostgreSQL: the next start says whether DataConnect closed or crashed under a sync", async () => {
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    try {
      await exerciseHowRunsEnded(async (sql, params) => (await postgresQuery(sql, [...params])).rows);
    } finally {
      await closePostgresStorage();
      closeDb();
      clearCurrentBootEpoch();
    }
  });
}
