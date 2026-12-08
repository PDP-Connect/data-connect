// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The two run_history read indexes are built CONCURRENTLY after start-up, never in
 * schema setup, so an upgrade over a large run_history never blocks sync writes.
 */

import assert from "node:assert/strict";
import test from "node:test";

// biome-ignore lint/correctness/noUnresolvedImports: the test runner resolves this runtime fixture import outside Biome static resolution.
import pg from "pg";
import {
  closePostgresStorage,
  initPostgresStorage,
  __setRunHistoryIndexCancelHookForTest,
  getPostgresLockPool,
  RUN_HISTORY_INSTANCE_INDEXES,
  runPostgresRunHistoryIndexMaintenance,
  stopRunHistoryIndexBuilds,
} from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const { Pool } = pg;
const INDEX_NAMES = RUN_HISTORY_INSTANCE_INDEXES.map((index) => index.name);
const INSERT_RUN = `INSERT INTO run_history (run_id, connector_instance_id, connector_id, source_json, status, started_at)
  VALUES ($1, $2, 'connector-x', '{}'::jsonb, 'succeeded', '2026-12-01T00:00:00Z')`;
let databaseCounter = 0;

async function withTempDatabase(fn: (url: string) => Promise<void>): Promise<void> {
  if (!POSTGRES_URL) {
    throw new Error("withTempDatabase requires PDPP_TEST_POSTGRES_URL");
  }
  databaseCounter += 1;
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_rh_index_${process.pid}_${databaseCounter}`,
    },
    fn
  );
}

async function indexStates(pool: InstanceType<typeof Pool>): Promise<Record<string, boolean | null>> {
  const result = await pool.query<{ relname: string; indisvalid: boolean }>(
    `SELECT c.relname, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ANY($1::text[])`,
    [INDEX_NAMES]
  );
  const byName = new Map(result.rows.map((row) => [row.relname, row.indisvalid]));
  return Object.fromEntries(INDEX_NAMES.map((name) => [name, byName.get(name) ?? null]));
}

/** Start a build that waits behind an open writer transaction; resolves once it is waiting. */
async function startWaitingBuild(pool: InstanceType<typeof Pool>) {
  for (const name of INDEX_NAMES) {
    await pool.query(`DROP INDEX IF EXISTS ${name}`);
  }
  const holder = await pool.connect();
  let build: Promise<unknown> | null = null;
  try {
    await holder.query("BEGIN");
    await holder.query(INSERT_RUN, ["held-1", "cin_a"]);
    build = runPostgresRunHistoryIndexMaintenance();
    await waitForBuildBehindWriter(pool);
    return { build, holder };
  } catch (error) {
    // The caller never receives the holder, so end the writer here: left open,
    // it would keep the build, and pool.end(), waiting forever. A connection
    // that cannot roll back is destroyed. The build is not awaited: the
    // caller's closePostgresStorage() cancels it within its bounded close.
    const rolledBack = await holder.query("ROLLBACK").then(
      () => true,
      () => false
    );
    holder.release(!rolledBack);
    build?.catch(() => undefined);
    throw error;
  }
}

/**
 * Resolves once the first index's build has committed its invalid catalog row
 * and is blocked on a lock (the open writer). A transient I/O or LWLock wait
 * earlier in the build does not count: cancelling then leaves no index at all.
 */
async function waitForBuildBehindWriter(pool: InstanceType<typeof Pool>): Promise<void> {
  const deadline = Date.now() + 15_000;
  let waiting = false;
  while (!waiting && Date.now() < deadline) {
    // biome-ignore lint/performance/noAwaitInLoops: polling for the build to reach its wait.
    const activity = await pool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND query ILIKE 'CREATE INDEX%run_history%' AND wait_event_type = 'Lock'
          AND EXISTS (
            SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
             WHERE c.relname = $1 AND NOT i.indisvalid
          )`,
      [INDEX_NAMES[0]]
    );
    waiting = (activity.rowCount ?? 0) > 0;
    if (!waiting) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  assert.equal(waiting, true, "the build is waiting behind the open writer transaction");
}

if (POSTGRES_URL) {
  test("schema setup leaves the run_history read indexes to the background build and never blocks writes", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = new Pool({ connectionString: url, max: 6 });
      const logs: string[] = [];
      try {
        // An upgraded database: the indexes are absent and run_history already has rows.
        for (const name of INDEX_NAMES) {
          await pool.query(`DROP INDEX IF EXISTS ${name}`);
        }
        await pool.query(INSERT_RUN, ["seed-1", "cin_a"]);
        await closePostgresStorage();
        await initPostgresStorage({ backend: "postgres", databaseUrl: url });
        assert.deepEqual(
          await indexStates(pool),
          { [INDEX_NAMES[0]!]: null, [INDEX_NAMES[1]!]: null },
          "schema setup does not build the indexes"
        );

        // An open write transaction on run_history: the build has to wait for it, so it is in flight, and
        // observable, until this transaction ends. A plain CREATE INDEX queues a ShareLock that blocks every
        // later write behind it; a CONCURRENTLY build takes a lock that writes do not conflict with.
        const holder = await pool.connect();
        await holder.query("BEGIN");
        await holder.query(INSERT_RUN, ["held-1", "cin_a"]);
        const build = runPostgresRunHistoryIndexMaintenance({ log: (message) => logs.push(message) });
        try {
          const deadline = Date.now() + 15_000;
          let waiting = false;
          while (!waiting && Date.now() < deadline) {
            // biome-ignore lint/performance/noAwaitInLoops: polling for the build to reach its wait.
            const activity = await pool.query(
              `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'CREATE INDEX%run_history%' AND wait_event_type IS NOT NULL`
            );
            waiting = (activity.rowCount ?? 0) > 0;
            if (!waiting) {
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          }
          assert.equal(waiting, true, "the index build is in flight, waiting on the open transaction");

          const writer = await pool.connect();
          try {
            await writer.query("SET statement_timeout = 3000");
            await writer.query(INSERT_RUN, ["during-build", "cin_b"]);
          } finally {
            writer.release();
          }
        } finally {
          await holder.query("COMMIT");
          holder.release();
        }
        await build;

        assert.deepEqual(
          await indexStates(pool),
          { [INDEX_NAMES[0]!]: true, [INDEX_NAMES[1]!]: true },
          `both indexes are valid after the build (log: ${logs.join(" | ")})`
        );
        const runs = await pool.query("SELECT count(*)::int AS n FROM run_history");
        assert.equal(runs.rows[0]?.n, 3, "writes made before and during the build all landed");
      } finally {
        await pool.end();
        await closePostgresStorage();
      }
    });
  });

  test("an invalid run_history index left by an interrupted build is dropped and rebuilt", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = new Pool({ connectionString: url, max: 4 });
      const logs: string[] = [];
      try {
        for (const name of INDEX_NAMES) {
          await pool.query(`DROP INDEX IF EXISTS ${name}`);
        }
        // A CONCURRENTLY build that fails part-way leaves an INVALID index under the target name. A unique
        // build over duplicate keys fails the same way.
        await pool.query(INSERT_RUN, ["dup-1", "cin_dup"]);
        await pool.query(INSERT_RUN, ["dup-2", "cin_dup"]);
        await assert.rejects(
          pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${INDEX_NAMES[0]} ON run_history(connector_instance_id)`),
          /could not create unique index|duplicate key/
        );
        assert.equal((await indexStates(pool))[INDEX_NAMES[0]!], false, "the failed build left an invalid index");

        await runPostgresRunHistoryIndexMaintenance({ log: (message) => logs.push(message) });

        assert.deepEqual(await indexStates(pool), { [INDEX_NAMES[0]!]: true, [INDEX_NAMES[1]!]: true });
        assert.ok(
          logs.some((line) => line.includes(`dropping invalid index ${INDEX_NAMES[0]}`)),
          "the invalid index was detected and dropped"
        );
        const definition = await pool.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE indexname = $1", [
          INDEX_NAMES[0],
        ]);
        assert.match(definition.rows[0]?.indexdef ?? "", /COALESCE\(completed_at, started_at\)/, "rebuilt with the intended definition");
        assert.doesNotMatch(definition.rows[0]?.indexdef ?? "", /UNIQUE/);
      } finally {
        await pool.end();
        await closePostgresStorage();
      }
    });
  });

  test("a graceful close cancels a build waiting behind an old writer and the next start repairs the index", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = new Pool({ connectionString: url, max: 4 });
      const holder = await pool.connect();
      let holderOpen = true;
      try {
        for (const name of INDEX_NAMES) {
          await pool.query(`DROP INDEX IF EXISTS ${name}`);
        }
        // An older writer transaction that stays open: the build must wait behind it, with no timeout.
        await holder.query("BEGIN");
        await holder.query(INSERT_RUN, ["held-1", "cin_a"]);
        const build = runPostgresRunHistoryIndexMaintenance();
        await waitForBuildBehindWriter(pool);

        const closeStartedAt = Date.now();
        await closePostgresStorage();
        const closeMs = Date.now() - closeStartedAt;
        assert.ok(closeMs < 4000, `close finished in ${closeMs} ms instead of waiting on the build`);
        await build;
        assert.equal((await indexStates(pool))[INDEX_NAMES[0]!], false, "the cancelled build left an invalid index");

        await holder.query("COMMIT");
        holderOpen = false;
        await initPostgresStorage({ backend: "postgres", databaseUrl: url });
        await runPostgresRunHistoryIndexMaintenance();
        assert.deepEqual(await indexStates(pool), { [INDEX_NAMES[0]!]: true, [INDEX_NAMES[1]!]: true });
      } finally {
        if (holderOpen) {
          await holder.query("ROLLBACK").catch(() => undefined);
        }
        holder.release();
        await pool.end();
        await closePostgresStorage();
      }
    });
  });

  test("a delayed cancel after the build finished cannot hit another session, and the build never holds the lock pool", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = new Pool({ connectionString: url, max: 4 });
      let releaseCancel = () => undefined as void;
      const gate = new Promise<void>((resolve) => {
        releaseCancel = resolve;
      });
      __setRunHistoryIndexCancelHookForTest(async (cancel) => {
        await gate;
        await cancel();
      });
      let holder: Awaited<ReturnType<typeof startWaitingBuild>>["holder"] | null = null;
      try {
        const started = await startWaitingBuild(pool);
        holder = started.holder;
        // The build waits for an hour if need be; it must not occupy the single lock-pool slot.
        const lockPid = await getPostgresLockPool().query("SELECT pg_backend_pid() AS pid");
        assert.ok(lockPid.rows[0]?.pid, "a lock-pool statement runs while the build waits");

        const stopping = stopRunHistoryIndexBuilds();
        await holder.query("COMMIT");
        holder.release();
        holder = null;
        await started.build; // the build has finished and its session is gone
        // A lock-pool statement now runs while the delayed cancel is still queued.
        const other = getPostgresLockPool().query("SELECT pg_sleep(1.2), 'finished' AS state");
        releaseCancel();
        await stopping;
        const result = await other;
        assert.equal(result.rows[0]?.state, "finished", "the unrelated lock-pool statement was not cancelled");
      } finally {
        __setRunHistoryIndexCancelHookForTest(null);
        releaseCancel();
        if (holder) {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
        }
        await pool.end();
        await closePostgresStorage();
      }
    });
  });

  test("a stalled cancel still lets close finish within its bound", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = new Pool({ connectionString: url, max: 4 });
      __setRunHistoryIndexCancelHookForTest(() => new Promise<void>(() => undefined));
      let holder: Awaited<ReturnType<typeof startWaitingBuild>>["holder"] | null = null;
      try {
        const started = await startWaitingBuild(pool);
        holder = started.holder;
        const closeStartedAt = Date.now();
        await closePostgresStorage();
        const closeMs = Date.now() - closeStartedAt;
        assert.ok(closeMs < 8000, `close finished in ${closeMs} ms with the cancel stalled`);
        await started.build;
      } finally {
        __setRunHistoryIndexCancelHookForTest(null);
        if (holder) {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
        }
        await pool.end();
        await closePostgresStorage();
      }
    });
  });
}
