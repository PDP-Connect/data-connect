// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Search work that was delayed before the operator-park flag existed carries a
 * NULL flag, and every eligibility query treated NULL as "parked", so those
 * scopes were never retried. Before that flag existed nothing could park a
 * scope on purpose, so every such delay was an automatic failure backoff. A
 * boot reclassifies them as ordinary retry state; a scope the operator really
 * parked stays parked; a second boot changes nothing.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  bootstrapPostgresSchema,
  closePostgresStorage,
  getPostgresPool,
  initPostgresStorage,
} from "../server/postgres-storage.ts";
import { listDirtySearchIndexScopes, recordSearchIndexDirtyFailure } from "../server/stores/search-index-dirty-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(process.env.PDPP_TEST_POSTGRES_URL);
const POSTGRES_SKIP = TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set";
const MARKED_AT = "2026-08-23T00:00:00.000Z";

interface Seed {
  readonly attempts: number;
  readonly instance: string;
  readonly next: string | null;
  readonly parked: 0 | 1 | null;
}

const SEEDS: readonly Seed[] = [
  { attempts: 43_011, instance: "cin_null_far_future", next: "2099-01-01T00:00:00.000Z", parked: null },
  { attempts: 7, instance: "cin_null_past", next: "2026-09-01T00:00:00.000Z", parked: null },
  { attempts: 3, instance: "cin_really_parked", next: "2099-01-01T00:00:00.000Z", parked: 1 },
  { attempts: 0, instance: "cin_never_failed", next: null, parked: 0 },
];

type Row = { attempts: number; instance: string; next: string | null; parked: number | null; revision: number };

/** A failing attempt on a former NULL row is ordinary retry state: first rung of the ladder (5 s), not NULL and not far in the future. */
async function assertFailureUsesTheLadder(read: () => Promise<Row[]> | Row[]): Promise<void> {
  const before = Date.now();
  const key = { connectorInstanceId: "cin_null_far_future", stream: "messages" };
  assert.equal(await recordSearchIndexDirtyFailure(key, 2, "embedding failed"), true);
  const row = (await read()).find((candidate) => candidate.instance === key.connectorInstanceId);
  assert.equal(Number(row?.parked), 0);
  assert.equal(Number(row?.attempts), 1);
  const delayMs = Date.parse(String(row?.next)) - before;
  assert.ok(delayMs >= 4_000 && delayMs <= 7_000, `first failure waits one ladder step (about 5 s), waited ${String(delayMs)} ms`);
}

function assertReclassified(rows: readonly Row[], eligible: readonly string[]): void {
  const byInstance = new Map(rows.map((row) => [row.instance, row]));
  for (const instance of ["cin_null_far_future", "cin_null_past"]) {
    const row = byInstance.get(instance);
    assert.equal(Number(row?.parked), 0, `${instance} is ordinary retry state`);
    assert.equal(Number(row?.attempts), 0, `${instance} starts its retries again`);
    assert.equal(row?.next, null, `${instance} has no delay`);
    assert.equal(Number(row?.revision), 2, `${instance} advanced its generation so stale in-flight results lose`);
  }
  const parked = byInstance.get("cin_really_parked");
  assert.equal(Number(parked?.parked), 1, "an operator park survives");
  assert.equal(Number(parked?.attempts), 3);
  assert.equal(parked?.next, "2099-01-01T00:00:00.000Z");
  assert.equal(Number(parked?.revision), 1);
  assert.equal(Number(byInstance.get("cin_never_failed")?.revision), 1, "untouched row keeps its generation");
  assert.deepEqual([...eligible].sort(), ["cin_never_failed", "cin_null_far_future", "cin_null_past"]);
}

test("a boot reclassifies NULL-parked search work, keeps real parks, and is idempotent (SQLite)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-null-parked-"));
  const path = join(dir, "reference.sqlite");
  try {
    initDb(path);
    const insert = getDb().prepare(
      `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision, attempts, next_attempt_at, operator_parked)
       VALUES (?, 'slack', 'messages', 1, ?, 1, ?, ?, ?)`
    );
    for (const seed of SEEDS) insert.run(seed.instance, MARKED_AT, seed.attempts, seed.next, seed.parked);
    closeDb();

    const read = (): Row[] =>
      (
        getDb()
          .prepare(
            "SELECT connector_instance_id AS instance, attempts, next_attempt_at AS next, operator_parked AS parked, revision FROM search_index_dirty ORDER BY connector_instance_id"
          )
          .all() as Row[]
      ).map((row) => ({ ...row }));

    initDb(path);
    const afterFirstBoot = read();
    assertReclassified(afterFirstBoot, (await listDirtySearchIndexScopes(100)).map((scope) => scope.connectorInstanceId));
    closeDb();

    initDb(path);
    assert.deepEqual(read(), afterFirstBoot, "a second boot changes nothing");
    await assertFailureUsesTheLadder(read);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test(
  "a boot reclassifies NULL-parked search work, keeps real parks, and is idempotent (PostgreSQL)",
  { skip: POSTGRES_SKIP },
  async () => {
    assert.ok(TEST_POSTGRES_URL);
    const databaseName = `pdpp_test_null_parked_${randomBytes(4).toString("hex")}_1`;
    await withTemporaryPostgresDatabase(
      { closeConnections: closePostgresStorage, connectionString: TEST_POSTGRES_URL, databaseName },
      async (databaseUrl) => {
        initDb(":memory:");
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          const pool = getPostgresPool();
          // An instance that already ran the old migration: the column exists and holds NULLs.
          await pool.query("ALTER TABLE search_index_dirty ALTER COLUMN operator_parked DROP NOT NULL");
          for (const seed of SEEDS) {
            await pool.query(
              `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision, attempts, next_attempt_at, operator_parked)
               VALUES ($1, 'slack', 'messages', 1, $2, 1, $3, $4, $5)`,
              [seed.instance, MARKED_AT, seed.attempts, seed.next, seed.parked]
            );
          }
          const read = async (): Promise<Row[]> =>
            (
              await pool.query<Row>(
                "SELECT connector_instance_id AS instance, attempts, next_attempt_at AS next, operator_parked AS parked, revision FROM search_index_dirty ORDER BY connector_instance_id"
              )
            ).rows;

          await bootstrapPostgresSchema();
          const afterFirstBoot = await read();
          assertReclassified(afterFirstBoot, (await listDirtySearchIndexScopes(100)).map((scope) => scope.connectorInstanceId));

          await bootstrapPostgresSchema();
          assert.deepEqual(await read(), afterFirstBoot, "a second boot changes nothing");
          await assertFailureUsesTheLadder(read);
          await assert.rejects(
            pool.query("UPDATE search_index_dirty SET operator_parked = NULL WHERE connector_instance_id = 'cin_never_failed'"),
            /null value|not-null/i,
            "the column can no longer hold NULL"
          );
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);
