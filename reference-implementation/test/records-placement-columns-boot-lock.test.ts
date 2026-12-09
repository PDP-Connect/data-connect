// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Boot adds `records.first_copied_at` (and `semantic_time`) only when the column is missing, and then under a bounded
// lock wait. `ADD COLUMN IF NOT EXISTS` asks for ACCESS EXCLUSIVE on `records` even when the column exists, and that
// request queues every later read and write on the table, so on a busy `records` an unbounded wait kept the service
// from starting. (Other boot steps still lock `records`, e.g. the live-count triggers; they are not changed here.)
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const { Pool } = pg;
const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

async function hasFirstCopiedAt(): Promise<boolean> {
  const result = await postgresQuery(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'records' AND column_name = 'first_copied_at'"
  );
  return (result.rowCount ?? 0) > 0;
}

test("PostgreSQL: a missing records column waits only a bounded time for its lock, then the next boot adds it", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
  timeout: 120_000,
}, async () => {
  assert.ok(POSTGRES_URL, "Postgres URL is configured when this test runs");
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName: `pdpp_records_cols_lock_${process.pid}` },
    async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      // A database that predates the column.
      await postgresQuery("ALTER TABLE records DROP COLUMN first_copied_at CASCADE");
      await closePostgresStorage();

      const blockerPool = new Pool({ connectionString: url });
      const blocker = await blockerPool.connect();
      let blockerHeld = false;
      const releaseBlocker = async () => {
        if (blockerHeld) {
          blockerHeld = false;
          await blocker.query("ROLLBACK");
        }
      };
      try {
        // A long transaction that has read `records`: it conflicts with the ACCESS EXCLUSIVE the ALTER asks for.
        await blocker.query("BEGIN");
        blockerHeld = true;
        await blocker.query("SELECT 1 FROM records LIMIT 1");

        // The column is missing: boot waits a bounded time for the lock, then stops with a clear, resumable error.
        const started = Date.now();
        await assert.rejects(
          initPostgresStorage({ backend: "postgres", databaseUrl: url }),
          /records first_copied_at column timed out after 3 attempts.*inspect pg_stat_activity\/pg_locks/is
        );
        assert.ok(Date.now() - started < 60_000, "the wait is bounded");
        await closePostgresStorage();

        // Once the transaction ends, the next boot adds the column and the service is ready.
        await releaseBlocker();
        await initPostgresStorage({ backend: "postgres", databaseUrl: url });
        assert.equal(await hasFirstCopiedAt(), true);
        await closePostgresStorage();

        // The column exists: boot adds nothing and waits for nothing.
        await initPostgresStorage({ backend: "postgres", databaseUrl: url });
        assert.equal(await hasFirstCopiedAt(), true);
      } finally {
        await releaseBlocker().catch(() => undefined);
        blocker.release();
        await blockerPool.end();
        await closePostgresStorage();
      }
    }
  );
});
