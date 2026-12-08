// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Removing an app's access and rotating the app's refresh token touch the same grant and package rows. Postgres
 * ends a lock cycle by aborting one side, so a removal that locks in the wrong order makes either the owner's
 * removal or the app's refresh fail. The lock order is written above `lockAccessRows` in `server/auth.ts` and
 * modelled in `docs/formal/access-lock-order/AccessLockOrder.tla`.
 *
 * Rotation takes its grant's or package's advisory key, then its refresh row, then the one grant or package it
 * spends. The real rotation cannot be paused between those steps, so the "rotation" here is a transaction that takes
 * the same row locks in the same order with plain statements, without the key: it checks the row order alone, and
 * `test/access-grant-key.test.ts` checks the keys. The removal is the real `endAppAccess`. Each test parks one
 * side behind a lock the other side needs, in both start orders, and `NOWAIT` makes a wait that would have been a
 * cycle fail the test at once instead of hanging.
 *
 * Requires PDPP_TEST_POSTGRES_URL. The package-status tests also run on SQLite.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
// biome-ignore lint/correctness/noUnresolvedImports: localized test assertion preserves its explicit contract.
import pg from "pg";

import { endAppAccess } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const { Pool } = pg;
const ISSUED = "2026-12-01T00:00:00.000Z";
const OWNER = "owner_lock_order";

type Write = (sql: string, values: unknown[]) => Promise<unknown> | unknown;

/** One app with a package of two grants (each with a token), a package refresh row and a standalone grant with its own. */
async function seed(write: Write): Promise<void> {
  for (const id of ["lock_g1", "lock_g2", "lock_solo"]) {
    await write(
      `INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at)
       VALUES (?, ?, 'lock_app', '{}', 'continuous', ?)`,
      [id, OWNER, ISSUED],
    );
    await write(
      `INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind, created_at)
       VALUES (?, ?, ?, 'lock_app', 'client', ?)`,
      [`token_${id}`, id, OWNER, ISSUED],
    );
  }
  await write(
    `INSERT INTO grant_packages(package_id, subject_id, client_id, package_json, created_at, approved_at)
     VALUES ('lock_pkg', ?, 'lock_app', '{}', ?, ?)`,
    [OWNER, ISSUED, ISSUED],
  );
  for (const id of ["lock_g1", "lock_g2"]) {
    await write(
      `INSERT INTO grant_package_members(package_id, grant_id, token_id, source_json, added_at)
       VALUES ('lock_pkg', ?, ?, '{}', ?)`,
      [id, `token_${id}`, ISSUED],
    );
  }
  for (const [hash, grantId, packageId] of [
    ["refresh_solo", "lock_solo", null],
    ["refresh_pkg", null, "lock_pkg"],
  ]) {
    await write(
      `INSERT INTO oauth_refresh_tokens(refresh_token_hash, family_id, generation, client_id, grant_id, package_id, subject_id, status, created_at)
       VALUES (?, ?, 0, 'lock_app', ?, ?, ?, 'active', ?)`,
      [hash, `family_${hash}`, grantId, packageId, OWNER, ISSUED],
    );
  }
}

async function withPostgres(run: (url: string) => Promise<void>): Promise<void> {
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: configuredPostgresTestUrl as string,
      databaseName: `dc_lock_${randomUUID().replaceAll("-", "")}`,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      let index = 0;
      await seed(async (sql, values) => {
        index = 0;
        return postgresQuery(sql.replaceAll("?", () => `$${++index}`), values);
      });
      await run(databaseUrl);
    },
  );
}

/** Wait until some backend other than this one is blocked on a lock. */
async function waitForBlockedBackend(pool: InstanceType<typeof Pool>, deadlineMs = 10_000): Promise<void> {
  const until = Date.now() + deadlineMs;
  for (;;) {
    const blocked = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database() AND pid <> pg_backend_pid()",
    );
    if (blocked.rowCount) return;
    assert.ok(Date.now() < until, "no backend ever blocked on a lock");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const lockRow = (client: pg.PoolClient, table: string, key: string, id: string, suffix = "") =>
  client.query(`SELECT 1 FROM ${table} WHERE ${key} = $1 FOR UPDATE ${suffix}`, [id]);

const POSTGRES = { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" };

// Rotation first: it holds its refresh row, then reaches for the grant while the removal is already running.
// A removal that took the grant (or package) before the refresh row would hold what rotation needs and wait for
// what rotation holds. The removal must wait at the refresh row, holding nothing rotation needs.
for (const [label, refreshHash, key, table, id] of [
  ["a grant's refresh token", "refresh_solo", "grant_id", "grants", "lock_solo"],
  ["a package's refresh token", "refresh_pkg", "package_id", "grant_packages", "lock_pkg"],
] as const) {
  test(`removal and rotation of ${label} do not deadlock when rotation holds its refresh row first`, POSTGRES, async () => {
    await withPostgres(async (url) => {
      const pool = new Pool({ connectionString: url, max: 4 });
      const rotation = await pool.connect();
      try {
        await rotation.query("BEGIN");
        await lockRow(rotation, "oauth_refresh_tokens", "refresh_token_hash", refreshHash);
        const removal = endAppAccess(scopeFor(OWNER), {
          grantIds: id === "lock_solo" ? ["lock_solo"] : [],
          packageIds: id === "lock_pkg" ? ["lock_pkg"] : [],
        });
        removal.catch(() => undefined);
        await waitForBlockedBackend(pool);
        // Rotation's next step. NOWAIT: if the removal already holds this row, this fails the test.
        await lockRow(rotation, table, key, id, "NOWAIT");
        await rotation.query("COMMIT");
        const ended = await removal;
        assert.ok(ended.ended_grant_ids.length >= 1 || ended.ended_package_ids.length >= 1);
      } finally {
        await rotation.query("ROLLBACK").catch(() => undefined);
        rotation.release();
        await pool.end();
      }
    });
  });

  // Removal first: it is parked at the last lock of its order, holding the earlier ones. Rotation starts then, and
  // may wait for the removal, but it holds nothing the removal needs, so both finish.
  test(`removal and rotation of ${label} do not deadlock when the removal is running first`, POSTGRES, async () => {
    await withPostgres(async (url) => {
      const pool = new Pool({ connectionString: url, max: 4 });
      const holder = await pool.connect();
      const rotation = await pool.connect();
      try {
        // The grants are the last lock in the order. Park the removal behind them.
        await holder.query("BEGIN");
        const lastTable = id === "lock_solo" ? "grants" : "grants";
        const lastId = id === "lock_solo" ? "lock_solo" : "lock_g1";
        await lockRow(holder, lastTable, "grant_id", lastId);
        const removal = endAppAccess(scopeFor(OWNER), {
          grantIds: id === "lock_solo" ? ["lock_solo"] : [],
          packageIds: id === "lock_pkg" ? ["lock_pkg"] : [],
        });
        removal.catch(() => undefined);
        await waitForBlockedBackend(pool);
        // Rotation now takes its refresh row. It must have to wait for the removal (it holds the row), not hold it.
        await rotation.query("BEGIN");
        await assert.rejects(
          lockRow(rotation, "oauth_refresh_tokens", "refresh_token_hash", refreshHash, "NOWAIT"),
          /could not obtain lock/,
          "the removal took the refresh row before it waited for the grant",
        );
        await rotation.query("ROLLBACK");
        await rotation.query("BEGIN");
        const rotating = lockRow(rotation, "oauth_refresh_tokens", "refresh_token_hash", refreshHash);
        await holder.query("COMMIT");
        await rotating;
        await lockRow(rotation, table, key, id);
        await rotation.query("COMMIT");
        const ended = await removal;
        assert.ok(ended.ended_grant_ids.length >= 1 || ended.ended_package_ids.length >= 1);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await rotation.query("ROLLBACK").catch(() => undefined);
        holder.release();
        rotation.release();
        await pool.end();
      }
    });
  });
}

test("two removals of the same package overlap without a deadlock, and only one ends it", POSTGRES, async () => {
  await withPostgres(async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => endAppAccess(scopeFor(OWNER), { grantIds: [], packageIds: ["lock_pkg"] })),
    );
    assert.equal(results.filter((result) => result.ended_package_ids.includes("lock_pkg")).length, 1);
    assert.deepEqual(
      results.flatMap((result) => result.ended_grant_ids).sort(),
      ["lock_g1", "lock_g2"],
      "each grant is reported ended by exactly one removal",
    );
  });
});

for (const backend of ["SQLite", "Postgres"] as const) {
  test(`${backend}: a second removal of an already removed package ends nothing and announces nothing`, {
    skip: backend === "Postgres" && !configuredPostgresTestUrl ? "PDPP_TEST_POSTGRES_URL unset" : false,
  }, async () => {
    const run = async () => {
      const first = await endAppAccess(scopeFor(OWNER), { grantIds: [], packageIds: ["lock_pkg"] });
      assert.deepEqual(first.ended_package_ids, ["lock_pkg"]);
      assert.deepEqual([...first.ended_grant_ids].sort(), ["lock_g1", "lock_g2"]);
      const second = await endAppAccess(scopeFor(OWNER), { grantIds: [], packageIds: ["lock_pkg"] });
      assert.deepEqual(second.ended_package_ids, []);
      assert.deepEqual(second.ended_grant_ids, []);
    };
    if (backend === "Postgres") {
      await withPostgres(run);
      return;
    }
    initDb();
    try {
      await seed((sql, values) => getDb().prepare(sql).run(...(values as never[])));
      await run();
    } finally {
      closeDb();
    }
  });
}
