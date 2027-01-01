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
import { runRecordLiveCountSeedRound } from "../server/record-live-count-seeding.ts";
import type { RecordLiveCountsPostgresPool, RecordLiveCountsSqliteSeeder } from "../server/record-live-counts.ts";
import {
  countPostgresLiveRecords,
  countSqliteLiveRecords,
  installPostgresRecordLiveCounts,
  installSqliteRecordLiveCounts,
  readPostgresRecordLiveCounts,
  readPostgresRecordLiveCountsBatch,
  readSqliteRecordLiveCounts,
  readSqliteRecordLiveCountsBatch,
  seedPostgresRecordLiveCounts,
  seedSqliteRecordLiveCounts,
} from "../server/record-live-counts.ts";
import { listAllStreams } from "../server/records.ts";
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

let emitted = 0;
/** Different for each record, and not in the order of the writes: the newest one is not always the last one written. */
function nextEmittedAt(): string {
  emitted += 1;
  return new Date(Date.parse(NOW) + ((emitted * 7) % 23) * 1000).toISOString();
}

/** The streams of one connection as a person's app sees them. */
async function listedStreams(id: string) {
  const rows = await listAllStreams({ connector_id: "probe", connector_instance_id: id });
  return rows.map(({ last_updated, name, record_count }) => ({ last_updated, name, record_count }));
}

const GROUPED_SUMMARIES = `SELECT MAX(emitted_at) AS last_updated, stream AS name, COUNT(*) AS record_count
  FROM records WHERE connector_instance_id = ? AND deleted = FALSE GROUP BY stream ORDER BY stream`;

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
            VALUES ('probe', ?, ?, ?, '{}', '${nextEmittedAt()}', ${deleted}${pkValue})`;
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

async function assertSqliteExact(label: string, ids = [SOURCE, OTHER]): Promise<void> {
  for (const id of ids) {
    assert.deepEqual(
      readSqliteRecordLiveCounts(SCOPE, sqlite(), id),
      countSqliteLiveRecords(SCOPE, sqlite(), id),
      `${label}: ${id}`
    );
    assert.deepEqual(
      await listedStreams(id),
      sqlite().prepare(engineSql("sqlite", GROUPED_SUMMARIES)).all(id),
      `${label}: streams of ${id}`
    );
  }
}

test("SQLite: every kind of write keeps seeded counts exact; a rolled-back write changes nothing", async () => {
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
      // biome-ignore lint/performance/noAwaitInLoops: each write is checked before the next.
      await assertSqliteExact(step.name);
    }
    const db = getDb();
    assert.throws(() =>
      db.transaction(() => {
        sqliteRun("INSERT_LIVE", [SOURCE, "messages", "rolled-back"]);
        throw new Error("abort");
      })()
    );
    await assertSqliteExact("rolled-back insert");
    assert.deepEqual(readSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE), [{ liveCount: 1, stream: "threads" }]);
  } finally {
    closeDb();
  }
});

test("SQLite: writes made while the triggers were missing or changed drop every seed until reseeded", async () => {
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
    assert.equal((await listedStreams(SOURCE))[0]?.record_count, 1, "without a trusted count the records are counted");

    seedSqlite(SOURCE);
    sqlite().exec(`DROP TRIGGER pdpp_record_live_counts_delete;
      CREATE TRIGGER pdpp_record_live_counts_delete AFTER DELETE ON records BEGIN SELECT 1; END;`);
    sqliteRun("DELETE FROM records WHERE connector_instance_id = ? AND record_key = ?", [SOURCE, "unseen"]);
    installSqliteRecordLiveCounts(SCOPE, sqlite());
    assert.equal(readSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE), null, "a changed trigger drops seeds");

    sqliteRun("INSERT_LIVE", [SOURCE, "messages", "seen"]);
    seedSqlite(SOURCE);
    await assertSqliteExact("reseeded", [SOURCE]);
    assert.deepEqual(readSqliteRecordLiveCounts(SCOPE, sqlite(), SOURCE), [{ liveCount: 1, stream: "messages" }]);
  } finally {
    closeDb();
  }
});

/** A connector and connection row with only the columns the schema requires. */
const INSERT_CONNECTOR = "INSERT INTO connectors (connector_id, manifest) VALUES ('probe', '{}')";
const INSERT_CONNECTION = `INSERT INTO connector_instances
  (connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
  VALUES (?, 'owner', 'probe', 'Probe', 'account', ?, '${NOW}', '${NOW}')`;

test("SQLite: a batch read matches the single reads, including unseeded and empty connections", () => {
  initDb(":memory:");
  try {
    sqliteRun("INSERT_LIVE", [SOURCE, "messages", "m1"]);
    sqliteRun("INSERT_LIVE", [SOURCE, "photos", "p1"]);
    seedSqlite(SOURCE);
    seedSqlite("empty");
    const ids = [SOURCE, OTHER, "empty"];
    const batch = readSqliteRecordLiveCountsBatch(SCOPE, sqlite(), ids);
    assert.deepEqual(
      [...batch],
      ids.map((id) => [id, readSqliteRecordLiveCounts(SCOPE, sqlite(), id)])
    );
    assert.deepEqual(batch.get("empty"), []);
    assert.equal(batch.get(OTHER), null);
  } finally {
    closeDb();
  }
});

test("SQLite: the maintenance round seeds every connection without a trusted count, within its limit", async () => {
  initDb(":memory:");
  try {
    sqliteRun(INSERT_CONNECTOR, []);
    sqliteRun(INSERT_CONNECTION, [SOURCE, SOURCE]);
    sqliteRun(INSERT_CONNECTION, [OTHER, OTHER]);
    sqliteRun("INSERT_LIVE", [SOURCE, "messages", "m1"]);
    sqliteRun("INSERT_LIVE", [OTHER, "messages", "o1"]);
    sqliteRun("INSERT_LIVE", ["orphan", "messages", "x1"]);

    assert.deepEqual(await runRecordLiveCountSeedRound({ limit: 1 }), { incomplete: true, raced: 0, seeded: 1 });
    assert.deepEqual(await runRecordLiveCountSeedRound(), { incomplete: false, raced: 0, seeded: 1 });
    await assertSqliteExact("after seeding rounds");
    assert.equal(
      readSqliteRecordLiveCounts(SCOPE, sqlite(), "orphan"),
      null,
      "records with no connection stay unseeded"
    );
    assert.deepEqual(await runRecordLiveCountSeedRound(), { incomplete: false, raced: 0, seeded: 0 });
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

/** A one-connection pool over `client`, so the seed's transactions run on it. */
function poolOf(client: pg.Client): RecordLiveCountsPostgresPool {
  return {
    connect: async () => Object.assign(client, { release: () => undefined }),
  } as unknown as RecordLiveCountsPostgresPool;
}

async function seedPg(client: pg.Client, id: string, afterSnapshot?: () => Promise<void>): Promise<"seeded" | "raced"> {
  return await seedPostgresRecordLiveCounts(SCOPE, poolOf(client), id, NOW, afterSnapshot ? { afterSnapshot } : {});
}

async function assertPostgresExact(client: pg.Client, label: string, ids = [SOURCE, OTHER]): Promise<void> {
  for (const id of ids) {
    assert.deepEqual(
      await readPostgresRecordLiveCounts(SCOPE, client, id),
      await countPostgresLiveRecords(SCOPE, client, id),
      `${label}: ${id}`
    );
    const grouped = await client.query(engineSql("postgres", GROUPED_SUMMARIES), [id]);
    assert.deepEqual(
      await listedStreams(id),
      grouped.rows.map((row) => ({ ...row, record_count: Number(row.record_count) })),
      `${label}: streams of ${id}`
    );
  }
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

test("PostgreSQL: one statement over many records gives each source and stream its own sum", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 1, async ([client]) => {
      assert.ok(client);
      await seedPg(client, SOURCE);
      await seedPg(client, OTHER);
      const insert = (rows: string) => `INSERT INTO records
        (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, version, deleted)
        SELECT 'probe', source, stream, key, key, '{}'::jsonb, '${NOW}', 1, deleted FROM (VALUES ${rows}) AS r(source, stream, key, deleted)`;
      const statements: Array<[string, string]> = [
        [
          "several sources, streams and a tombstone",
          insert(`('${SOURCE}','a','1',FALSE), ('${SOURCE}','a','2',FALSE), ('${SOURCE}','b','1',FALSE),
                  ('${OTHER}','a','1',FALSE), ('${OTHER}','a','2',TRUE)`),
        ],
        [
          "an upsert that inserts, updates and revives",
          `${insert(`('${SOURCE}','a','2',FALSE), ('${SOURCE}','a','3',FALSE), ('${OTHER}','a','2',FALSE)`)}
           ON CONFLICT (connector_instance_id, stream, record_key) DO UPDATE SET deleted = EXCLUDED.deleted`,
        ],
        [
          "moves in both directions",
          `UPDATE records SET connector_instance_id = CASE connector_instance_id WHEN '${SOURCE}' THEN '${OTHER}' ELSE '${SOURCE}' END,
             stream = stream || '-moved' WHERE stream = 'a'`,
        ],
        ["a tombstone beside a move", "UPDATE records SET deleted = (record_key = '1'), stream = 'c' WHERE stream LIKE 'a%'"],
        [
          "one record deleted and another revived, with the same sum",
          "UPDATE records SET deleted = NOT deleted WHERE record_key IN ('1', '2') AND stream = 'c'",
        ],
        ["a statement that matches nothing", "UPDATE records SET deleted = TRUE WHERE stream = 'absent'"],
        ["a delete of live records and tombstones", "DELETE FROM records WHERE record_key IN ('1', '2')"],
      ];
      for (const [name, sql] of statements) {
        // biome-ignore lint/performance/noAwaitInLoops: each write is checked before the next.
        await client.query(sql);
        await assertPostgresExact(client, name);
      }
      const before = await readPostgresRecordLiveCounts(SCOPE, client, SOURCE);
      await client.query("BEGIN");
      await client.query(insert(`('${SOURCE}','a','8',FALSE), ('${SOURCE}','a','9',FALSE)`));
      await client.query("DELETE FROM records");
      await client.query("ROLLBACK");
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, client, SOURCE), before);
      await assertPostgresExact(client, "a rolled-back transaction");

      // The comparison above sees a write that a missing trigger does not count.
      await client.query("BEGIN");
      await client.query("ALTER TABLE records DISABLE TRIGGER pdpp_record_live_counts_insert");
      await client.query(insert(`('${SOURCE}','a','8',FALSE)`));
      assert.notDeepEqual(
        await readPostgresRecordLiveCounts(SCOPE, client, SOURCE),
        await countPostgresLiveRecords(SCOPE, client, SOURCE)
      );
      await client.query("ROLLBACK");
    });
  });
});

test("PostgreSQL: a seed never waits for a writer in flight, and counts its write once", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 2, async ([writer, seeder]) => {
      assert.ok(writer && seeder);
      // Records written before any seed, and a stream whose count row does not exist yet.
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "messages", "old"]);
      await writer.query("BEGIN");
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "new-stream", "in-flight"]);
      assert.equal(await seedPg(seeder, SOURCE), "seeded", "the seed finishes while the writer is still open");
      await writer.query("COMMIT");
      await assertPostgresExact(seeder, "writer committed after the seed", [SOURCE]);
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, seeder, SOURCE), [
        { liveCount: 1, stream: "messages" },
        { liveCount: 1, stream: "new-stream" },
      ]);
    });
  });
});

test("PostgreSQL: writes that commit between a seed's snapshot and its finish are counted once", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 2, async ([writer, seeder]) => {
      assert.ok(writer && seeder);
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "messages", "old"]);
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "messages", "doomed"]);
      const outcome = await seedPg(seeder, SOURCE, async () => {
        await pgRun(writer, "INSERT_LIVE", [SOURCE, "new-stream", "after-snapshot"]);
        await pgRun(writer, "UPDATE records SET deleted = TRUE WHERE connector_instance_id = ? AND record_key = ?", [
          SOURCE,
          "doomed",
        ]);
      });
      assert.equal(outcome, "seeded");
      await assertPostgresExact(seeder, "writes between snapshot and finish", [SOURCE]);
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, seeder, SOURCE), [
        { liveCount: 1, stream: "messages" },
        { liveCount: 1, stream: "new-stream" },
      ]);
    });
  });
});

test("PostgreSQL: a seed overtaken by another seed or a TRUNCATE writes nothing", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 2, async ([first, second]) => {
      assert.ok(first && second);
      await pgRun(first, "INSERT_LIVE", [SOURCE, "messages", "m1"]);
      const overtaken = await seedPg(first, SOURCE, async () => {
        assert.equal(await seedPg(second, SOURCE), "seeded");
      });
      assert.equal(overtaken, "raced", "a later claim wins");
      await assertPostgresExact(second, "after a second seed", [SOURCE]);
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, second, SOURCE), [
        { liveCount: 1, stream: "messages" },
      ]);

      const truncated = await seedPg(first, SOURCE, async () => {
        await second.query("TRUNCATE records");
      });
      assert.equal(truncated, "raced", "a TRUNCATE removes the claim");
      assert.equal(await readPostgresRecordLiveCounts(SCOPE, second, SOURCE), null);
      assert.equal(await seedPg(first, SOURCE), "seeded");
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, first, SOURCE), []);
    });
  });
});

/** Zeroes a connection's maintained counts, as if the triggers had missed its writes. */
async function loseCounts(client: pg.Client, id: string): Promise<void> {
  await client.query("UPDATE record_live_counts SET live_count = 0 WHERE connector_instance_id = $1", [id]);
}

test("PostgreSQL: a seed whose claim was reset and claimed again writes nothing", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 2, async ([first, second]) => {
      assert.ok(first && second);
      await pgRun(first, "INSERT_LIVE", [SOURCE, "messages", "m1"]);
      await loseCounts(first, SOURCE);
      const outcome = await seedPg(first, SOURCE, async () => {
        await second.query("TRUNCATE records");
        await pgRun(second, "INSERT_LIVE", [SOURCE, "messages", "m2"]);
        assert.equal(await seedPg(second, SOURCE), "seeded");
      });
      assert.equal(outcome, "raced", "the recreated seed row has a new generation");
      await assertPostgresExact(second, "after a reset and a new seed", [SOURCE]);
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, second, SOURCE), [
        { liveCount: 1, stream: "messages" },
      ]);
    });
  });
});

test("PostgreSQL: a seed never locks the counts a writer holds, so they cannot deadlock", {
  skip: PG_SKIP,
  timeout: 30_000,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 2, async ([writer, seeder]) => {
      assert.ok(writer && seeder);
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "a", "a1"]);
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "b", "b1"]);
      await loseCounts(writer, SOURCE);
      // The writer holds stream b's count, then needs stream a's while the
      // seed corrects both: a lock cycle if the seed locked count rows.
      await writer.query("BEGIN");
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "b", "b2"]);
      const seeding = seedPg(seeder, SOURCE);
      await pgRun(writer, "INSERT_LIVE", [SOURCE, "a", "a2"]);
      assert.equal(await seeding, "seeded", "the seed finishes while the writer is open");
      await writer.query("COMMIT");
      await assertPostgresExact(seeder, "writer committed after the seed", [SOURCE]);
      assert.deepEqual(await readPostgresRecordLiveCounts(SCOPE, seeder, SOURCE), [
        { liveCount: 2, stream: "a" },
        { liveCount: 2, stream: "b" },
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

      await client.query("DROP TRIGGER pdpp_record_live_counts_insert ON records");
      await pgRun(client, "INSERT_LIVE", [SOURCE, "messages", "unseen"]);
      await installPostgresRecordLiveCounts(SCOPE, client);
      assert.equal(
        await readPostgresRecordLiveCounts(SCOPE, client, SOURCE),
        null,
        "a trigger gap leaves no trusted count"
      );

      await seedPg(client, SOURCE);
      await client.query("ALTER TABLE records DISABLE TRIGGER pdpp_record_live_counts_insert");
      await pgRun(client, "INSERT_LIVE", [SOURCE, "messages", "unseen-disabled"]);
      await installPostgresRecordLiveCounts(SCOPE, client);
      assert.equal(await readPostgresRecordLiveCounts(SCOPE, client, SOURCE), null, "a disabled trigger drops seeds");
      // The old catalog predicate accepted this trigger because name,
      // enablement and referenced function all match the current install.
      await seedPg(client, SOURCE);
      await client.query(`DROP TRIGGER pdpp_record_live_counts_update ON records;
        CREATE TRIGGER pdpp_record_live_counts_update AFTER DELETE ON records
        REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION pdpp_record_live_count_row()`);
      await installPostgresRecordLiveCounts(SCOPE, client);
      assert.equal(
        await readPostgresRecordLiveCounts(SCOPE, client, SOURCE), null,
        "a stale trigger that does not run on UPDATE is repaired and invalidates the seed"
      );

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

test("PostgreSQL: the maintenance round seeds every connection without a trusted count", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 1, async ([client]) => {
      assert.ok(client);
      await pgRun(client, INSERT_CONNECTOR, []);
      await pgRun(client, INSERT_CONNECTION, [SOURCE, SOURCE]);
      await pgRun(client, INSERT_CONNECTION, [OTHER, OTHER]);
      await pgRun(client, "INSERT_LIVE", [SOURCE, "messages", "m1"]);
      await pgRun(client, "INSERT_LIVE", ["orphan", "messages", "x1"]);
      assert.deepEqual(await runRecordLiveCountSeedRound(), { incomplete: false, raced: 0, seeded: 2 });
      await assertPostgresExact(client, "after a seeding round");
      assert.deepEqual(
        await readPostgresRecordLiveCounts(SCOPE, client, OTHER),
        [],
        "a connection with no records counts zero"
      );
      assert.equal(await readPostgresRecordLiveCounts(SCOPE, client, "orphan"), null);
    });
  });
});

test("PostgreSQL: a batch read matches the single reads, including offsets, unseeded and empty connections", {
  skip: PG_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    await withClients(databaseUrl, 1, async ([client]) => {
      assert.ok(client);
      await pgRun(client, "INSERT_LIVE", [SOURCE, "messages", "m1"]);
      await pgRun(client, "INSERT_LIVE", [SOURCE, "photos", "p1"]);
      await loseCounts(client, SOURCE);
      assert.equal(await seedPg(client, SOURCE), "seeded");
      assert.equal(await seedPg(client, "empty"), "seeded");
      const ids = [SOURCE, OTHER, "empty"];
      const batch = await readPostgresRecordLiveCountsBatch(SCOPE, client, ids);
      const singles = await Promise.all(ids.map(async (id) => [id, await readPostgresRecordLiveCounts(SCOPE, client, id)]));
      assert.deepEqual([...batch], singles);
      assert.deepEqual(batch.get(SOURCE), [
        { liveCount: 1, stream: "messages" },
        { liveCount: 1, stream: "photos" },
      ]);
      assert.deepEqual(batch.get("empty"), []);
      assert.equal(batch.get(OTHER), null);
    });
  });
});
