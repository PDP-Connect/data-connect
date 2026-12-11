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
import {
  listDirtySearchIndexScopes,
  markSearchIndexDirtyPostgres,
  markSearchIndexDirtySqlite,
  recordSearchIndexDirtyEvidence,
  recordSearchIndexDirtyFailure,
} from "../server/stores/search-index-dirty-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set";
const MARKED_AT = "2026-08-23T00:00:00.000Z";

interface Seed {
  readonly attempts: number;
  readonly dirty: 0 | 1;
  readonly instance: string;
  readonly next: string | null;
  readonly parked: 0 | 1 | null;
}

const SEEDS: readonly Seed[] = [
  { attempts: 43_011, dirty: 1, instance: "cin_null_far_future", next: "2099-01-01T00:00:00.000Z", parked: null },
  { attempts: 7, dirty: 1, instance: "cin_null_past", next: "2026-09-01T00:00:00.000Z", parked: null },
  { attempts: 3, dirty: 1, instance: "cin_really_parked", next: "2099-01-01T00:00:00.000Z", parked: 1 },
  { attempts: 0, dirty: 1, instance: "cin_never_failed", next: null, parked: 0 },
  // Already clean, but the column holds NULL: the flag must still become 0 so the column can forbid NULL.
  { attempts: 0, dirty: 0, instance: "cin_clean_null", next: null, parked: null },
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
  assert.equal(Number(byInstance.get("cin_clean_null")?.parked), 0, "a clean row with a NULL flag is classified too");
  assert.deepEqual([...eligible].sort(), ["cin_never_failed", "cin_null_far_future", "cin_null_past"]);
}

test("a boot reclassifies NULL-parked search work, keeps real parks, and is idempotent (SQLite)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-null-parked-"));
  const path = join(dir, "reference.sqlite");
  try {
    initDb(path);
    // A database last booted by an older build has neither trigger.
    getDb().exec("DROP TRIGGER search_index_dirty_operator_parked_not_null_insert");
    getDb().exec("DROP TRIGGER search_index_dirty_operator_parked_not_null_update");
    const insert = getDb().prepare(
      `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision, attempts, next_attempt_at, operator_parked)
       VALUES (?, 'slack', 'messages', ?, ?, 1, ?, ?, ?)`
    );
    for (const seed of SEEDS) insert.run(seed.instance, seed.dirty, MARKED_AT, seed.attempts, seed.next, seed.parked);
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
               VALUES ($1, 'slack', 'messages', $6, $2, 1, $3, $4, $5)`,
              [seed.instance, MARKED_AT, seed.attempts, seed.next, seed.parked, seed.dirty]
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

const MARKED_NEW = "2026-11-29T00:00:00.000Z";
const PARKED_KEY = { connectorId: "slack", connectorInstanceId: "cin_parked_keeps_state", stream: "messages" };
const PARKED_STATE = {
  attempts: 3,
  dirty: 1,
  last_error: "embedding failed three times",
  marked_at: MARKED_AT,
  next_attempt_at: "2099-01-01T00:00:00.000Z",
  operator_parked: 1,
  revision: 5,
};

/**
 * A scope the operator parked keeps its park, attempts and delay while
 * ingest marks it dirty again (the new work is still recorded), and a write path's failure note does not rewrite it: the park
 * is the operator's decision, and only rearm may change it. A scope that is
 * not dirty or not parked takes the failure note.
 */
async function assertParkedScopeIsLeftAlone(backend: {
  read: (instance: string) => Promise<Record<string, unknown>>;
  mark: (instance: string) => Promise<void>;
  seed: (instance: string, state: Record<string, unknown>) => Promise<void>;
}): Promise<void> {
  await backend.seed(PARKED_KEY.connectorInstanceId, PARKED_STATE);
  await backend.mark(PARKED_KEY.connectorInstanceId);
  const parkedNow = { ...PARKED_STATE, marked_at: MARKED_NEW, revision: PARKED_STATE.revision + 1 };
  assert.deepEqual(
    await backend.read(PARKED_KEY.connectorInstanceId),
    parkedNow,
    "mark-dirty keeps the park, attempts and delay, and still records the new work (dirty, marked_at, revision)"
  );
  await recordSearchIndexDirtyEvidence(PARKED_KEY, "a later write-path failure");
  assert.deepEqual(await backend.read(PARKED_KEY.connectorInstanceId), parkedNow, "a failure note does not rewrite a parked scope");

  const clean = { ...PARKED_STATE, attempts: 0, dirty: 0, last_error: null, next_attempt_at: null, operator_parked: 0 };
  await backend.seed("cin_clean_keeps_state", clean);
  await recordSearchIndexDirtyEvidence({ ...PARKED_KEY, connectorInstanceId: "cin_clean_keeps_state" }, "stray failure");
  assert.deepEqual(await backend.read("cin_clean_keeps_state"), clean, "a failure note does not touch a scope with nothing dirty");

  const live = { ...clean, dirty: 1 };
  await backend.seed("cin_live_takes_note", live);
  await recordSearchIndexDirtyEvidence({ ...PARKED_KEY, connectorInstanceId: "cin_live_takes_note" }, "real failure");
  assert.deepEqual(await backend.read("cin_live_takes_note"), { ...live, last_error: "real failure" });
}

const ROW_COLUMNS = "attempts, dirty, last_error, marked_at, next_attempt_at, operator_parked, revision";

test("a boot leaves SQLite unable to hold a NULL park flag, and parked scopes keep their state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-null-parked-"));
  try {
    initDb(join(dir, "reference.sqlite"));
    const db = getDb();
    const insertSql = `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, ${ROW_COLUMNS})
                       VALUES (?, 'slack', 'messages', ?, ?, ?, ?, ?, ?, ?)`;
    const params = (instance: string, s: Record<string, unknown>) => [
      instance, s.attempts, s.dirty, s.last_error, s.marked_at, s.next_attempt_at, s.operator_parked, s.revision,
    ];
    assert.throws(
      () => db.prepare(insertSql).run(...params("cin_null_insert", { ...PARKED_STATE, operator_parked: null })),
      /operator_parked/,
      "an insert with a NULL flag is refused"
    );
    db.prepare(insertSql).run(...params("cin_update_target", PARKED_STATE));
    assert.throws(
      () => db.prepare("UPDATE search_index_dirty SET operator_parked = NULL WHERE connector_instance_id = 'cin_update_target'").run(),
      /operator_parked/,
      "an update to NULL is refused"
    );
    db.prepare("DELETE FROM search_index_dirty WHERE connector_instance_id = 'cin_update_target'").run();

    await assertParkedScopeIsLeftAlone({
      mark: async (instance) => markSearchIndexDirtySqlite({ ...PARKED_KEY, connectorInstanceId: instance }, MARKED_NEW),
      read: async (instance) =>
        ({ ...(db.prepare(`SELECT ${ROW_COLUMNS} FROM search_index_dirty WHERE connector_instance_id = ?`).get(instance) as object) }),
      seed: async (instance, state) => {
        db.prepare(insertSql).run(...params(instance, state));
      },
    });
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test(
  "a PostgreSQL boot forbids a NULL park flag and parked scopes keep their state",
  { skip: POSTGRES_SKIP },
  async () => {
    assert.ok(TEST_POSTGRES_URL);
    const databaseName = `pdpp_test_null_parked_${randomBytes(4).toString("hex")}_2`;
    await withTemporaryPostgresDatabase(
      { closeConnections: closePostgresStorage, connectionString: TEST_POSTGRES_URL, databaseName },
      async (databaseUrl) => {
        initDb(":memory:");
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          const pool = getPostgresPool();
          await assertParkedScopeIsLeftAlone({
            mark: async (instance) =>
              markSearchIndexDirtyPostgres(pool, { ...PARKED_KEY, connectorInstanceId: instance }, MARKED_NEW),
            read: async (instance) => {
              const row = (
                await pool.query(`SELECT ${ROW_COLUMNS.replace("revision", "revision::int AS revision")} FROM search_index_dirty WHERE connector_instance_id = $1`, [instance])
              ).rows[0];
              return { ...row };
            },
            seed: async (instance, state) => {
              await pool.query(
                `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, ${ROW_COLUMNS})
                 VALUES ($1, 'slack', 'messages', $2, $3, $4, $5, $6, $7, $8)`,
                [instance, state.attempts, state.dirty, state.last_error, state.marked_at, state.next_attempt_at, state.operator_parked, state.revision]
              );
            },
          });
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);

test(
  "a PostgreSQL boot on a database from before the flag classifies old delays without rewriting every row",
  { skip: POSTGRES_SKIP },
  async () => {
    assert.ok(TEST_POSTGRES_URL);
    const databaseName = `pdpp_test_null_parked_${randomBytes(4).toString("hex")}_3`;
    await withTemporaryPostgresDatabase(
      { closeConnections: closePostgresStorage, connectionString: TEST_POSTGRES_URL, databaseName },
      async (databaseUrl) => {
        initDb(":memory:");
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          const pool = getPostgresPool();
          await pool.query("ALTER TABLE search_index_dirty DROP COLUMN operator_parked");
          for (const seed of SEEDS.filter((candidate) => candidate.parked !== 1)) {
            await pool.query(
              `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision, attempts, next_attempt_at)
               VALUES ($1, 'slack', 'messages', $2, $3, 1, $4, $5)`,
              [seed.instance, seed.dirty, MARKED_AT, seed.attempts, seed.next]
            );
          }
          const read = async () =>
            (
              await pool.query<{ instance: string; next: string | null; parked: number; revision: number; xmin: string }>(
                `SELECT connector_instance_id AS instance, next_attempt_at AS next, operator_parked AS parked,
                        revision::int AS revision, xmin::text AS xmin
                 FROM search_index_dirty ORDER BY connector_instance_id`
              )
            ).rows;
          const nullable = async () =>
            (
              await pool.query<{ is_nullable: string }>(
                "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'search_index_dirty' AND column_name = 'operator_parked'"
              )
            ).rows[0]?.is_nullable;
          const xminBefore = new Map((await pool.query<{ i: string; x: string }>("SELECT connector_instance_id AS i, xmin::text AS x FROM search_index_dirty")).rows.map((r) => [r.i, r.x]));

          await bootstrapPostgresSchema();
          const afterFirstBoot = await read();
          const byInstance = new Map(afterFirstBoot.map((row) => [row.instance, row]));
          for (const instance of ["cin_null_far_future", "cin_null_past"]) {
            assert.equal(byInstance.get(instance)?.parked, 0);
            assert.equal(byInstance.get(instance)?.next, null, `${instance}: an old delay is cleared`);
            assert.equal(byInstance.get(instance)?.revision, 2);
          }
          for (const instance of ["cin_never_failed", "cin_clean_null"]) {
            assert.equal(byInstance.get(instance)?.parked, 0);
            assert.equal(byInstance.get(instance)?.revision, 1, `${instance}: never delayed, so not rewritten`);
            assert.equal(byInstance.get(instance)?.xmin, xminBefore.get(instance), `${instance}: the boot did not rewrite the row`);
          }
          assert.equal(await nullable(), "NO");

          await bootstrapPostgresSchema();
          assert.deepEqual(await read(), afterFirstBoot, "a second boot rewrites nothing");
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);

test("an insert that omits the park flag on an upgraded SQLite table gets 0 and is not refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-null-parked-"));
  const path = join(dir, "reference.sqlite");
  try {
    initDb(path);
    // A database from before the flag: the older migration adds the column (nullable, DEFAULT 0), no triggers.
    getDb().exec("DROP TRIGGER search_index_dirty_operator_parked_not_null_insert");
    getDb().exec("DROP TRIGGER search_index_dirty_operator_parked_not_null_update");
    getDb().exec("ALTER TABLE search_index_dirty DROP COLUMN operator_parked");
    closeDb();

    initDb(path);
    getDb()
      .prepare(
        "INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision) VALUES ('cin_omits_flag', 'slack', 'messages', 1, ?, 1)"
      )
      .run(MARKED_AT);
    markSearchIndexDirtySqlite({ connectorId: "slack", connectorInstanceId: "cin_marked", stream: "messages" }, MARKED_AT);
    const flags = getDb()
      .prepare("SELECT connector_instance_id AS id, operator_parked AS parked FROM search_index_dirty ORDER BY id")
      .all() as Array<{ id: string; parked: number | null }>;
    assert.deepEqual(flags.map((row) => ({ ...row })), [
      { id: "cin_marked", parked: 0 },
      { id: "cin_omits_flag", parked: 0 },
    ]);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a database whose search queue table predates the generation and park-flag columns boots, reclassifies, and refuses NULL", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-null-parked-"));
  const path = join(dir, "reference.sqlite");
  try {
    initDb(path);
    // The table as an old build left it: a retry time, but no `revision` and no `operator_parked`.
    getDb().exec("DROP TRIGGER search_index_dirty_operator_parked_not_null_insert");
    getDb().exec("DROP TRIGGER search_index_dirty_operator_parked_not_null_update");
    getDb().exec("ALTER TABLE search_index_dirty DROP COLUMN operator_parked");
    getDb().exec("ALTER TABLE search_index_dirty DROP COLUMN revision");
    getDb()
      .prepare(
        "INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, attempts, next_attempt_at) VALUES ('cin_old_delay', 'slack', 'messages', 1, ?, 2, '2099-01-01T00:00:00.000Z')"
      )
      .run(MARKED_AT);
    closeDb();

    initDb(path);
    const row = getDb()
      .prepare(
        "SELECT attempts, next_attempt_at AS next, operator_parked AS parked, revision FROM search_index_dirty WHERE connector_instance_id = 'cin_old_delay'"
      )
      .get() as { attempts: number; next: string | null; parked: number | null; revision: number };
    assert.deepEqual({ ...row }, { attempts: 0, next: null, parked: 0, revision: 1 }, "the old delay is ordinary retry state");
    assert.throws(
      () =>
        getDb()
          .prepare("UPDATE search_index_dirty SET operator_parked = NULL WHERE connector_instance_id = 'cin_old_delay'")
          .run(),
      /operator_parked must not be NULL/
    );
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
