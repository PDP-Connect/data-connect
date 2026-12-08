// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-source live counts must match a grouped count of live records after any
 * write, on both engines, whoever writes. The writes here are raw SQL on
 * purpose: repairs and scripts write that way, and the database triggers are
 * what keep their counts exact. The PostgreSQL cases also race a seed against
 * a writer in both orders.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import pg from "pg";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import type { RecordLiveCountsSqliteSeeder } from "../server/record-live-counts.ts";
import {
  countPostgresLiveRecords,
  countSqliteLiveRecords,
  installPostgresRecordLiveCounts,
  installSqliteRecordLiveCounts,
  readPostgresRecordLiveCounts,
  readSqliteRecordLiveCounts,
  seedPostgresRecordLiveCounts,
  seedSqliteRecordLiveCounts,
} from "../server/record-live-counts.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-07T12:00:00.000Z";
const SCOPE = systemScope("record live count tests");
const SOURCE = "conn-a";
const OTHER = "conn-b";
const PG_SKIP = configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset";

// One write of each kind, each paired with the change it makes to SOURCE's
// live count per stream. Statements use ? placeholders; PostgreSQL rewrites them.
const TRANSITIONS: Array<{ name: string; sql: string; params: unknown[] }> = [
  {
    name: "new live record",
    sql: "INSERT_LIVE",
    params: [SOURCE, "messages", "m1"],
  },
  {
    name: "second live record",
    sql: "INSERT_LIVE",
    params: [SOURCE, "messages", "m2"],
  },
  {
    name: "record in another connection",
    sql: "INSERT_LIVE",
    params: [OTHER, "messages", "o1"],
  },
  {
    name: "new tombstone",
    sql: "INSERT_TOMBSTONE",
    params: [SOURCE, "messages", "gone"],
  },
  {
    name: "payload edit of a live record",
    sql: "UPDATE records SET record_json = ? WHERE connector_instance_id = ? AND record_key = ?",
    params: ['{"v":2}', SOURCE, "m1"],
  },
  {
    name: "live record tombstoned",
    sql: "UPDATE records SET deleted = TRUE WHERE connector_instance_id = ? AND record_key = ?",
    params: [SOURCE, "m2"],
  },
  {
    name: "tombstone tombstoned again",
    sql: "UPDATE records SET deleted = TRUE WHERE connector_instance_id = ? AND record_key = ?",
    params: [SOURCE, "m2"],
  },
  {
    name: "tombstone revived",
    sql: "UPDATE records SET deleted = FALSE WHERE connector_instance_id = ? AND record_key = ?",
    params: [SOURCE, "gone"],
  },
  {
    name: "live record moved to another stream",
    sql: "UPDATE records SET stream = ? WHERE connector_instance_id = ? AND record_key = ?",
    params: ["threads", SOURCE, "gone"],
  },
  {
    name: "live record moved to another connection",
    sql: "UPDATE records SET connector_instance_id = ? WHERE connector_instance_id = ? AND record_key = ?",
    params: [OTHER, SOURCE, "m1"],
  },
  {
    name: "tombstone hard-deleted",
    sql: "DELETE FROM records WHERE connector_instance_id = ? AND record_key = ?",
    params: [SOURCE, "m2"],
  },
  {
    name: "live record hard-deleted",
    sql: "DELETE FROM records WHERE connector_instance_id = ? AND record_key = ?",
    params: [OTHER, "m1"],
  },
  {
    name: "second tombstone",
    sql: "INSERT_TOMBSTONE",
    params: [OTHER, "messages", "o2"],
  },
  {
    name: "tombstone revived by the ingest upsert",
    sql: "UPSERT_LIVE",
    params: [OTHER, "messages", "o2"],
  },
  {
    name: "live record re-ingested by the ingest upsert",
    sql: "UPSERT_LIVE",
    params: [OTHER, "messages", "o1"],
  },
  {
    name: "every record of a connection deleted at once",
    sql: "DELETE FROM records WHERE connector_instance_id = ?",
    params: [OTHER],
  },
];

/**
 * Resolves INSERT_LIVE / INSERT_TOMBSTONE / UPSERT_LIVE and the boolean
 * literals for one engine. UPSERT_LIVE has the conflict shape of the ingest
 * upsert: a re-ingested record is made live again.
 */
function engineSql(engine: "sqlite" | "postgres", sql: string): string {
  const yes = engine === "sqlite" ? "1" : "TRUE";
  const no = engine === "sqlite" ? "0" : "FALSE";
  let text = sql.replaceAll("TRUE", yes).replaceAll("FALSE", no);
  if (sql === "INSERT_LIVE" || sql === "INSERT_TOMBSTONE" || sql === "UPSERT_LIVE") {
    const deleted = sql === "INSERT_TOMBSTONE" ? yes : no;
    const pkColumn = engine === "postgres" ? ", primary_key_text" : "";
    const pkValue = engine === "postgres" ? ", 'pk'" : "";
    text = `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, deleted${pkColumn})
            VALUES ('probe', ?, ?, ?, '{}', '${NOW}', ${deleted}${pkValue})`;
    if (sql === "UPSERT_LIVE") {
      text += ` ON CONFLICT (connector_instance_id, stream, record_key)
                  DO UPDATE SET record_json = excluded.record_json, deleted = ${no}`;
    }
  }
  if (engine === "postgres") {
    let index = 0;
    text = text.replaceAll("?", () => `$${++index}`);
  }
  return text;
}

function sqlite(): RecordLiveCountsSqliteSeeder {
  return getDb() as unknown as RecordLiveCountsSqliteSeeder;
}

function seedSqlite(id: string): void {
  getDb()
    .transaction(() => seedSqliteRecordLiveCounts(SCOPE, sqlite(), id, NOW))
    .immediate();
}

function sqliteRun(sql: string, params: unknown[]): void {
  sqlite()
    .prepare(engineSql("sqlite", sql))
    .run(...params);
}

function assertSqliteExact(label: string, ids = [SOURCE, OTHER]): void {
  for (const id of ids) {
    assert.deepEqual(
      readSqliteRecordLiveCounts(SCOPE, sqlite(), id),
      countSqliteLiveRecords(SCOPE, sqlite(), id),
      `${label}: ${id}`
    );
  }
}

test("SQLite: every kind of write keeps seeded counts exact; a rolled-back write changes nothing", () => {
  initDb(":memory:");
  try {
    assert.equal(
      readSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE),
      null,
      "an unseeded connection has no trusted count"
    );
    seedSqlite(SOURCE);
    seedSqlite(OTHER);
    for (const step of TRANSITIONS) {
      sqliteRun(step.sql, step.params);
      assertSqliteExact(step.name);
    }
    const db = getDb();
    assert.throws(() =>
      db.transaction(() => {
        sqliteRun("INSERT_LIVE", [SOURCE, "messages", "rolled-back"]);
        throw new Error("abort");
      })()
    );
    assertSqliteExact("rolled-back insert");
    assert.deepEqual(readSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE), [{ liveCount: 1, stream: "threads" }]);
  } finally {
    closeDb();
  }
});

test("SQLite: writes made while the triggers were missing or changed drop every seed until reseeded", () => {
  initDb(":memory:");
  try {
    assert.throws(
      () => seedSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE, NOW),
      /inside a write transaction/,
      "a seed outside a transaction could interleave with a writer"
    );
    seedSqlite(SOURCE);
    installSqliteRecordLiveCounts(SCOPE, sqlite());
    assert.notEqual(readSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE), null, "an unchanged install keeps seeds");

    sqlite().exec("DROP TRIGGER pdpp_record_live_counts_insert");
    sqliteRun("INSERT_LIVE", [SOURCE, "messages", "unseen"]);
    installSqliteRecordLiveCounts(SCOPE, sqlite());
    assert.equal(readSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE), null, "a missing trigger drops seeds");

    seedSqlite(SOURCE);
    sqlite().exec(`DROP TRIGGER pdpp_record_live_counts_delete;
      CREATE TRIGGER pdpp_record_live_counts_delete AFTER DELETE ON records BEGIN SELECT 1; END;`);
    sqliteRun("DELETE FROM records WHERE connector_instance_id = ? AND record_key = ?", [SOURCE, "unseen"]);
    installSqliteRecordLiveCounts(SCOPE, sqlite());
    assert.equal(readSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE), null, "a changed trigger drops seeds");

    sqliteRun("INSERT_LIVE", [SOURCE, "messages", "seen"]);
    seedSqlite(SOURCE);
    assertSqliteExact("reseeded", [SOURCE]);
    assert.deepEqual(readSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE), [{ liveCount: 1, stream: "messages" }]);
  } finally {
    closeDb();
  }
});

async function withPostgres(callback: (databaseUrl: string) => Promise<void>): Promise<void> {
  assert.ok(configuredPostgresTestUrl, "PDPP_TEST_POSTGRES_URL is required for this test");
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: configuredPostgresTestUrl,
      databaseName: `pdpp_live_counts_${randomUUID().replaceAll("-", "")}`,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await callback(databaseUrl);
    }
  );
}

async function withClients(databaseUrl: string, count: number, callback: (clients: pg.Client[]) => Promise<void>) {
  const clients = Array.from({ length: count }, () => new pg.Client({ connectionString: databaseUrl }));
  await Promise.all(clients.map((client) => client.connect()));
  try {
    await callback(clients);
  } finally {
    await Promise.all(clients.map((client) => client.end()));
  }
}

async function pgRun(client: pg.Client, sql: string, params: unknown[]): Promise<void> {
  await client.query(engineSql("postgres", sql), params);
}

async function seedPg(client: pg.Client, id: string): Promise<void> {
  await client.query("BEGIN");
  await seedPostgresRecordLiveCounts(SCOPE, client, id, NOW);
  await client.query("COMMIT");
}

async function assertPostgresExact(client: pg.Client, label: string, ids = [SOURCE, OTHER]): Promise<void> {
  for (const id of ids) {
    assert.deepEqual(
      await readPostgresRecordLiveCounts(SCOPE, client, id),
      await countPostgresLiveRecords(SCOPE, client, id),
      `${label}: ${id}`
    );
  }
}

/**
 * Waits until the backend `pid` is blocked on a lock. Read the pid before that
 * client starts the blocking query: pg.Client runs one query at a time.
 */
async function waitUntilBlocked(observer: pg.Client, pid: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const row = await observer.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [pid]);
    if (row.rows[0]?.wait_event_type === "Lock") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`backend ${pid} never waited on a lock`);
}

async function backendPid(client: pg.Client): Promise<number> {
  return (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid ?? 0;
}

test("PostgreSQL: every kind of write keeps seeded counts exact; a rolled-back write changes nothing", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 1, async ([client]) => {
      assert.ok(client);
      assert.equal(await readPostgresRecordLiveCounts(SCOPE, client, SOURCE), null);
      await seedPg(client, SOURCE);
      await seedPg(client, OTHER);
      for (const step of TRANSITIONS) {
        // biome-ignore lint/performance/noAwaitInLoops: each write is checked before the next.
        await pgRun(client, step.sql, step.params);
        await assertPostgresExact(client, step.name);
      }
      await client.query("BEGIN");
      await pgRun(client, "INSERT_LIVE", [SOURCE, "messages", "rolled-back"]);
      await client.query("ROLLBACK");
      await assertPostgresExact(client, "rolled-back insert");
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, client, SOURCE), [
        { liveCount: 1, stream: "threads" },
      ]);
    });
  });
});

test("PostgreSQL: a seed waits for a writer already in flight and counts its write once", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 3, async ([writer, seeder, observer]) => {
      assert.ok(writer && seeder && observer);
      // Records written before any seed, and a stream whose count row does not exist yet.
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "messages", "old"]);
      await writer.query("BEGIN");
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "new-stream", "in-flight"]);
      const seederPid = await backendPid(seeder);
      const seed = seedPg(seeder, SOURCE);
      await waitUntilBlocked(observer, seederPid);
      await writer.query("COMMIT");
      await seed;
      await assertPostgresExact(observer, "seed after in-flight writer", [SOURCE]);
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, observer, SOURCE), [
        { liveCount: 1, stream: "messages" },
        { liveCount: 1, stream: "new-stream" },
      ]);
    });
  });
});

test("PostgreSQL: a writer that starts during a seed waits and is counted once", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 3, async ([writer, seeder, observer]) => {
      assert.ok(writer && seeder && observer);
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "messages", "old"]);
      await seeder.query("BEGIN");
      await seedPostgresRecordLiveCounts(SCOPE, seeder, SOURCE, NOW);
      const writerPid = await backendPid(writer);
      const write = pgRun(writer, "INSERT_LIVE", [SOURCE, "new-stream", "during-seed"]);
      await waitUntilBlocked(observer, writerPid);
      await seeder.query("COMMIT");
      await write;
      await assertPostgresExact(observer, "writer during seed", [SOURCE]);
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, observer, SOURCE), [
        { liveCount: 1, stream: "messages" },
        { liveCount: 1, stream: "new-stream" },
      ]);
    });
  });
});

test("PostgreSQL: TRUNCATE or missing, disabled or changed triggers drop every seed until reseeded", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 1, async ([client]) => {
      assert.ok(client);
      await pgRun(client, "INSERT_LIVE", [SOURCE, "messages", "m1"]);
      await seedPg(client, SOURCE);
      await client.query("TRUNCATE records");
      assert.equal(await readPostgresRecordLiveCounts(SCOPE, client, SOURCE), null, "TRUNCATE leaves no trusted count");

      await seedPg(client, SOURCE);
      await installPostgresRecordLiveCounts(SCOPE, client);
      assert.notEqual(
        await readPostgresRecordLiveCounts(SCOPE, client, SOURCE),
        null,
        "an unchanged install keeps seeds"
      );

      await client.query("DROP TRIGGER pdpp_record_live_counts ON records");
      await pgRun(client, "INSERT_LIVE", [SOURCE, "messages", "unseen"]);
      await installPostgresRecordLiveCounts(SCOPE, client);
      assert.equal(
        await readPostgresRecordLiveCounts(SCOPE, client, SOURCE),
        null,
        "a trigger gap leaves no trusted count"
      );

      await seedPg(client, SOURCE);
      await client.query("ALTER TABLE records DISABLE TRIGGER pdpp_record_live_counts");
      await pgRun(client, "INSERT_LIVE", [SOURCE, "messages", "unseen-disabled"]);
      await installPostgresRecordLiveCounts(SCOPE, client);
      assert.equal(await readPostgresRecordLiveCounts(SCOPE, client, SOURCE), null, "a disabled trigger drops seeds");

      await seedPg(client, SOURCE);
      await client.query(`CREATE OR REPLACE FUNCTION pdpp_record_live_count_apply(instance_id TEXT, stream_name TEXT, delta BIGINT)
        RETURNS VOID LANGUAGE sql AS $function$ SELECT NULL::void $function$`);
      await pgRun(client, "INSERT_LIVE", [SOURCE, "messages", "unseen-replaced"]);
      await installPostgresRecordLiveCounts(SCOPE, client);
      assert.equal(await readPostgresRecordLiveCounts(SCOPE, client, SOURCE), null, "a replaced function drops seeds");

      await seedPg(client, SOURCE);
      await assertPostgresExact(client, "reseeded", [SOURCE]);
    });
  });
});

test("PostgreSQL: a seed outside a READ COMMITTED transaction is rejected", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 1, async ([client]) => {
      assert.ok(client);
      await assert.rejects(seedPostgresRecordLiveCounts(SCOPE, client, SOURCE, NOW), /transaction blocks/);
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await assert.rejects(seedPostgresRecordLiveCounts(SCOPE, client, SOURCE, NOW), /READ COMMITTED/);
      await client.query("ROLLBACK");
      assert.equal(await readPostgresRecordLiveCounts(SCOPE, client, SOURCE), null);

      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '7s'");
      await seedPostgresRecordLiveCounts(SCOPE, client, SOURCE, NOW);
      const timeout = await client.query<{ value: string }>("SELECT current_setting('lock_timeout') AS value");
      assert.equal(timeout.rows[0]?.value, "7s", "the seed restores the caller's lock timeout");
      await client.query("COMMIT");
    });
  });
});
