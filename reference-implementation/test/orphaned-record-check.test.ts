// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Record-attribution consistency check, run after each start.
 *
 * The condition under test is the one that stranded 172,781 of the owner's
 * records: `records` has no foreign key to `connector_instances`, so deleting
 * a connection leaves its rows behind, attributable to nothing. Every owner
 * surface enumerates connections from `connector_instances`, so those rows
 * become invisible everywhere (standing principle P1).
 *
 * These tests pin the three properties that make the check worth having:
 * it FINDS a strand, it stays SILENT-but-positive on a clean database, and it
 * does not mistake a record whose connection still exists for a strand.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { systemScope } from "../server/person-scope.ts";
import { checkOrphanedRecords, findOrphanedRecords } from "../lib/orphaned-record-check.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

// The owner-facing consequence the strand message must state — not merely a
// count, which would leave a reader unaware the data is unreachable.
const OWNER_CONSEQUENCE_REGEX = /not visible on any owner surface/;

interface CapturedLog {
  readonly level: "error" | "info";
  readonly msg: string;
  readonly obj: Record<string, unknown>;
}

function capturingLogger() {
  const entries: CapturedLog[] = [];
  return {
    entries,
    error: (obj: Record<string, unknown>, msg: string) => entries.push({ level: "error", msg, obj }),
    info: (obj: Record<string, unknown>, msg: string) => entries.push({ level: "info", msg, obj }),
  };
}

// `connector_instances.connector_id` is FK-constrained to `connectors`, so a
// connector row must exist first. Notably `records` carries NO such
// constraint back to `connector_instances` — which is exactly the schema gap
// that lets a connection delete strand its records.
function insertConnector(connectorId: string) {
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO connectors (connector_id, manifest, created_at) VALUES (?, '{}', '2026-08-01T00:00:00.000Z')`
    )
    .run(connectorId);
}

function insertConnection(connectorInstanceId: string, connectorId: string) {
  insertConnector(connectorId);
  getDb()
    .prepare(
      `INSERT INTO connector_instances
         (connector_instance_id, owner_subject_id, connector_id, display_name, status,
          source_kind, source_binding_key, source_binding_json, created_at, updated_at)
       VALUES (?, 'owner_test', ?, ?, 'active', 'account', ?, '{"kind":"account"}',
               '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`
    )
    .run(connectorInstanceId, connectorId, connectorId, `account:${connectorInstanceId}`);
}

function insertRecord(
  connectorInstanceId: string,
  connectorId: string,
  stream: string,
  recordKey: string,
  { deleted = false }: { deleted?: boolean } = {}
) {
  getDb()
    .prepare(
      `INSERT INTO records
         (connector_id, connector_instance_id, stream, record_key, record_json,
          emitted_at, semantic_time, version, deleted)
       VALUES (?, ?, ?, ?, '{}', '2026-08-01T00:00:00.000Z', '', 1, ?)`
    )
    .run(connectorId, connectorInstanceId, stream, recordKey, deleted ? 1 : 0);
}

async function withDb(fn: () => Promise<void> | void) {
  const dbPath = makeTemporaryDbPath("pdpp-orphan-check-");
  await initDb(dbPath);
  try {
    await fn();
  } finally {
    closeDb();
  }
}

test("a live record whose connection row is gone is reported as orphaned", async () => {
  await withDb(async () => {
    // A connection that still exists, and one that has been deleted out from
    // under its records — exactly the shape a connection delete leaves behind.
    insertConnection("cin_live", "gmail");
    insertRecord("cin_live", "gmail", "messages", "k1");
    insertRecord("cin_gone", "amazon", "orders", "k1");
    insertRecord("cin_gone", "amazon", "orders", "k2");
    insertRecord("cin_gone", "amazon", "order_items", "k3");

    const result = await findOrphanedRecords(systemScope("test"));

    assert.equal(result.orphanedInstanceCount, 1, "only the connection-less instance counts");
    assert.equal(result.orphanedRecordCount, 3, "every live record under it counts");
    assert.deepEqual(
      result.groups.map((g) => g.connectorInstanceId),
      ["cin_gone"],
      "the live connection's records must never be reported as stranded"
    );
    assert.equal(result.groups[0]?.streams, 2, "distinct streams are counted, not rows");
  });
});

test("a deleted (tombstoned) record under a missing connection is not counted as live", async () => {
  await withDb(async () => {
    insertRecord("cin_gone", "amazon", "orders", "k1", { deleted: true });

    const result = await findOrphanedRecords(systemScope("test"));

    assert.equal(result.orphanedRecordCount, 0, "soft-deleted rows are already invisible by intent");
    assert.equal(result.orphanedInstanceCount, 0);
  });
});

test("the check logs at error level and names the stranded instance", async () => {
  await withDb(async () => {
    insertRecord("cin_gone", "amazon", "orders", "k1");
    const logger = capturingLogger();

    await checkOrphanedRecords(systemScope("test"), logger);

    const errors = logger.entries.filter((e) => e.level === "error");
    assert.equal(errors.length, 1, "a strand must be reported exactly once, at error level");
    assert.equal(errors[0]?.obj.orphaned_records, 1);
    assert.equal(errors[0]?.obj.orphaned_instances, 1);
    assert.match(
      String(errors[0]?.msg),
      OWNER_CONSEQUENCE_REGEX,
      "the message must state the owner-visible consequence, not just the count"
    );
  });
});

test("a clean database reports positively rather than silently", async () => {
  await withDb(async () => {
    insertConnection("cin_live", "gmail");
    insertRecord("cin_live", "gmail", "messages", "k1");
    const logger = capturingLogger();

    const result = await checkOrphanedRecords(systemScope("test"), logger);

    assert.equal(result?.orphanedRecordCount, 0);
    assert.equal(logger.entries.filter((e) => e.level === "error").length, 0, "no strand, no error");
    assert.equal(
      logger.entries.filter((e) => e.level === "info").length,
      1,
      "silence is indistinguishable from a check that never ran"
    );
  });
});

test("a stranded group names the connector it belongs to, not just an opaque id", async () => {
  await withDb(async () => {
    insertRecord("cin_gone", "amazon", "orders", "k1");
    insertRecord("cin_gone", "amazon", "order_items", "k2");

    const result = await findOrphanedRecords(systemScope("test"));

    // The whole point of the field: "which of my sources is this?" must be
    // answerable from the report alone. `cin_gone` names nothing to a reader.
    assert.equal(result.groups[0]?.connectorId, "amazon");
  });
});

test("a group whose rows disagree on connector reports mixed rather than picking one", async () => {
  await withDb(async () => {
    // Not expected in practice, but silently reporting whichever id sorted
    // first would turn a data-integrity finding into a confident wrong answer.
    insertRecord("cin_gone", "amazon", "orders", "k1");
    insertRecord("cin_gone", "gmail", "messages", "k2");

    const result = await findOrphanedRecords(systemScope("test"));

    assert.equal(result.groups[0]?.connectorId, "mixed");
  });
});

test("the log lists the affected connectors, deduped, alongside the capped group list", async () => {
  await withDb(async () => {
    insertRecord("cin_gone_a", "amazon", "orders", "k1");
    insertRecord("cin_gone_b", "amazon", "orders", "k2");
    insertRecord("cin_gone_c", "gmail", "messages", "k3");
    const logger = capturingLogger();

    await checkOrphanedRecords(systemScope("test"), logger);

    const [entry] = logger.entries.filter((e) => e.level === "error");
    assert.deepEqual(
      entry?.obj.orphaned_connectors,
      ["amazon", "gmail"],
      "two amazon strands are one affected source, and the list must be stable to read"
    );
    assert.equal(
      (entry?.obj.groups as { connector_id: string }[])[0]?.connector_id !== undefined,
      true,
      "each itemised group carries its connector too"
    );
  });
});

test("the count is the same however small the pages are, and stops when the server does", async () => {
  await withDb(async () => {
    insertConnection("cin_live", "gmail");
    insertRecord("cin_live", "gmail", "messages", "k1");
    insertRecord("cin_gone_small", "gmail", "messages", "k1");
    for (const [stream, key] of [["orders", "k1"], ["orders", "k2"], ["items", "k1"], ["items", "k2"], ["items", "k3"]] as const) {
      insertRecord("cin_gone_large", "amazon", stream, key);
    }
    insertRecord("cin_gone_large", "amazon", "refunds", "k1", { deleted: true });
    const expected = {
      groups: [
        { connectorId: "amazon", connectorInstanceId: "cin_gone_large", liveRecords: 5, streams: 2 },
        { connectorId: "gmail", connectorInstanceId: "cin_gone_small", liveRecords: 1, streams: 1 },
      ],
      orphanedInstanceCount: 2,
      orphanedRecordCount: 6,
      truncated: false,
    };
    for (const pageRows of [1, 2, 3, 2000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one size after the other, on one database.
      assert.deepEqual(await findOrphanedRecords(systemScope("test"), 20, { pageRows, pause: async () => {} }), expected);
    }

    const stop = new AbortController();
    const logger = capturingLogger();
    let statements = 0;
    // An hour-long pause, as after a slow statement: the stop ends it.
    const pause = (_milliseconds: number, value?: undefined, options?: { signal?: AbortSignal | undefined }) => {
      statements += 1;
      queueMicrotask(() => stop.abort());
      return delay(3_600_000, value, options);
    };
    assert.equal(await checkOrphanedRecords(systemScope("test"), logger, { pause, signal: stop.signal }), null);
    assert.equal(statements, 1, "no statement after the stop");
    assert.deepEqual(logger.entries, [], "a stop is not a finding");
  });
});

test("a check that cannot read the database says so and does not throw", async () => {
  await withDb(async () => {
    const logger = capturingLogger();
    getDb().exec("ALTER TABLE records RENAME TO records_away");
    assert.equal(await checkOrphanedRecords(systemScope("test"), logger), null);
    assert.deepEqual(logger.entries.map(({ level }) => level), ["error"]);
    assert.match(logger.entries[0]?.msg ?? "", /did not finish/);
  });
});

test("PostgreSQL reports the same, and nothing for a source whose records are all deleted", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName: `pdpp_test_orphans_${process.pid}` },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const empty = await findOrphanedRecords(systemScope("test"));
      assert.deepEqual(empty, { groups: [], orphanedInstanceCount: 0, orphanedRecordCount: 0, truncated: false });

      await postgresQuery(
        "INSERT INTO connectors (connector_id, manifest, created_at) VALUES ('gmail', '{}', '2026-08-01T00:00:00.000Z')"
      );
      await postgresQuery(
        `INSERT INTO connector_instances
           (connector_instance_id, owner_subject_id, connector_id, display_name, status,
            source_kind, source_binding_key, source_binding_json, created_at, updated_at)
         VALUES ('cin_live', 'owner_test', 'gmail', 'gmail', 'active', 'account', 'account:cin_live',
                 '{"kind":"account"}', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`
      );
      const records: [string, string, string, string, boolean][] = [
        ["cin_a_deleted", "gmail", "messages", "k1", true],
        ["cin_gone", "amazon", "orders", "k1", false],
        ["cin_gone", "amazon", "orders", "k2", false],
        ["cin_gone", "amazon", "order_items", "k3", false],
        ["cin_gone", "amazon", "orders", "k4", true],
        ["cin_live", "gmail", "messages", "k1", false],
        ["cin_mixed", "amazon", "orders", "k1", false],
        ["cin_mixed", "gmail", "messages", "k2", false],
        ["cin_z_deleted", "gmail", "messages", "k1", true],
      ];
      for (const [instance, connector, stream, key, deleted] of records) {
        await postgresQuery(
          `INSERT INTO records
             (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, semantic_time, version, deleted)
           VALUES ($1, $2, $3, $4, $4, '{}', '2026-08-01T00:00:00.000Z', '', 1, $5)`,
          [connector, instance, stream, key, deleted]
        );
      }
      assert.deepEqual(await findOrphanedRecords(systemScope("test")), {
        groups: [
          { connectorId: "amazon", connectorInstanceId: "cin_gone", liveRecords: 3, streams: 2 },
          { connectorId: "mixed", connectorInstanceId: "cin_mixed", liveRecords: 2, streams: 2 },
        ],
        orphanedInstanceCount: 2,
        orphanedRecordCount: 5,
        truncated: false,
      });
      assert.equal((await findOrphanedRecords(systemScope("test"), 1)).truncated, true);
      const paged = await findOrphanedRecords(systemScope("test"), 20, { pageRows: 1, pause: async () => {} });
      assert.equal(paged.orphanedRecordCount, 5, "the same count in pages of one record");
    }
  );
});
