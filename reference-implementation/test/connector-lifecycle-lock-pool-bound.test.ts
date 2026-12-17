// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { withConnectorLifecycleLock } from "../server/connector-lifecycle-lock.ts";
import {
  closePostgresStorage, initPostgresStorage, postgresQuery, POSTGRES_INTERACTIVE_POOL_MAX,
} from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

function barrier() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

test("Postgres lifecycle admission keeps query headroom and nested locks share a transaction",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 15_000 },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase({
      connectionString: configuredPostgresTestUrl,
      databaseName: "lifecycle_pool_bound",
      closeConnections: closePostgresStorage,
    }, async databaseUrl => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const cap = Math.floor((POSTGRES_INTERACTIVE_POOL_MAX - 1) / 2);
      const entered = Array.from({ length: cap }, barrier);
      const release = barrier();
      const operations = entered.map((ready, i) => withConnectorLifecycleLock(".", `fixture-root-${i}`, async () => {
        ready.open();
        await release.wait;
        await postgresQuery("SELECT 1");
      }));
      const controller = new AbortController();
      let extra: Promise<unknown> | undefined;
      try {
        await Promise.race([
          Promise.all(entered.map(ready => ready.wait)),
          Promise.race(operations).then(() => assert.fail("a root exited before release")),
        ]);
        const reason = new Error("fixture cancelled admission");
        extra = withConnectorLifecycleLock(".", "fixture-queued", async () => assert.fail("aborted operation must not start"),
          { signal: controller.signal });
        const rejected = assert.rejects(extra, error => error === reason);
        controller.abort(reason);
        await rejected;
        const probe = await postgresQuery<{ ok: number }>("SELECT 1 AS ok");
        assert.equal(probe.rows[0]?.ok, 1);
      } finally {
        controller.abort();
        release.open();
        await Promise.allSettled([...operations, ...(extra ? [extra] : [])]);
      }
      await Promise.all(operations);

      await withConnectorLifecycleLock(".", "fixture-outer", async () => {
        await withConnectorLifecycleLock(".", "fixture-inner", async () => {
          const rows = await postgresQuery<{ holders: number; locks: number }>(`
            SELECT count(DISTINCT pid)::int AS holders, count(*)::int AS locks
            FROM pg_locks
            WHERE locktype = 'advisory' AND granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          `);
          assert.deepEqual(rows.rows[0], { holders: 1, locks: 2 });
        });
      });
    });
  });
