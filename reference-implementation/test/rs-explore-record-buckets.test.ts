// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  type ExploreRecordBucketsDependencies,
  type ExploreRecordBucketsOutput,
  executeExploreRecordBuckets,
} from "../operations/rs-explore-record-buckets/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  buildPostgresExploreRecordBucketsDeps,
  buildSqliteExploreRecordBucketsDeps,
} from "../server/explore-timeline-substrate.ts";
import { closePostgresStorage, initPostgresStorage, isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-session-constants.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import { __setFirstCopyClockForTest } from "../server/storage-utils.ts";

// These fixtures place records by the dates they pass as emitted_at, so each is first copied at its emitted_at.
__setFirstCopyClockForTest((emittedAt) => emittedAt);

// The install's one owner: what the explore reads see on an install with one person.
const INSTALL_OWNER = personScopeFromOwnerToken({});
// The visibility cases below register their connections to the subject "owner".
const FIXTURE_OWNER = personScopeFromOwnerToken({ tokenInfo: { subject_id: "owner" } });

const POSTGRES_URL = configuredPostgresTestUrl;
const SUFFIX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

const PARTITION_A = {
  connectorId: `bucket_connector_a_${SUFFIX}`,
  connectorInstanceId: `bucket_instance_a_${SUFFIX}`,
};
const PARTITION_B = {
  connectorId: `bucket_connector_b_${SUFFIX}`,
  connectorInstanceId: `bucket_instance_b_${SUFFIX}`,
};

const RECORDS = [
  { emitted_at: "2024-01-15T12:00:00.000Z", key: "a-jan", partition: PARTITION_A, stream: "alpha" },
  { emitted_at: "2024-03-20T12:00:00.000Z", key: "a-mar", partition: PARTITION_A, stream: "alpha" },
  { emitted_at: "2025-07-04T12:00:00.000Z", key: "b-jul", partition: PARTITION_B, stream: "beta" },
  { emitted_at: "2026-05-10T12:00:00.000Z", key: "a-may", partition: PARTITION_A, stream: "gamma" },
  { emitted_at: "2027-01-01T12:00:00.000Z", key: "b-future", partition: PARTITION_B, stream: "beta" },
];

async function seedRecords() {
  // A record is read only through a connection its reader owns: register both partitions to the install's owner.
  const now = new Date().toISOString();
  for (const partition of [PARTITION_A, PARTITION_B]) {
    const manifest = JSON.stringify({ connector_id: partition.connectorId, streams: [] });
    if (isPostgresStorageBackend()) {
      // biome-ignore lint/performance/noAwaitInLoops: two ordered setup writes.
      await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT DO NOTHING", [partition.connectorId, manifest, now]);
    } else {
      getDb().prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(partition.connectorId, manifest, now);
    }
    await createRequestConnectorInstanceStore().upsert({
      connectorId: partition.connectorId,
      connectorInstanceId: partition.connectorInstanceId,
      createdAt: now,
      displayName: "test",
      ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
      sourceBinding: { kind: "test_account", label: partition.connectorInstanceId },
      sourceBindingKey: partition.connectorInstanceId,
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });
  }
  for (const record of RECORDS) {
    // biome-ignore lint/performance/noAwaitInLoops: ordered setup is intentionally sequential because each iteration advances shared test state.
    await ingestRecord(
      {
        connectorId: record.partition.connectorId,
        connectorInstanceId: record.partition.connectorInstanceId,
      },
      {
        data: { id: record.key, stream: record.stream },
        emitted_at: record.emitted_at,
        key: record.key,
        stream: record.stream,
      }
    );
  }
}

function bucketMap(result: ExploreRecordBucketsOutput) {
  return new Map(result.buckets.map((bucket) => [bucket.start, bucket.count]));
}

async function assertBucketBehavior(label: string, deps: ExploreRecordBucketsDependencies) {
  await seedRecords();

  const result = await executeExploreRecordBuckets(
    {
      now: "2026-06-24T00:00:00.000Z",
    },
    deps
  );

  assert.equal(result.object, "explore_record_buckets", label);
  assert.equal(result.time_zone, "UTC", label);
  assert.equal(result.granularity, "month", `${label}: multi-year extent auto-snaps to month`);
  assert.deepEqual(result.extent, {
    count: 4,
    end: "2026-05-10T12:00:00.000Z",
    start: "2024-01-15T12:00:00.000Z",
  });
  assert.equal(result.buckets.length, 29, `${label}: returns dense Jan 2024 through May 2026 months`);

  const counts = bucketMap(result);
  assert.equal(counts.get("2024-01-01T00:00:00.000Z"), 1, `${label}: January populated`);
  assert.equal(counts.get("2024-02-01T00:00:00.000Z"), 0, `${label}: February zero-filled`);
  assert.equal(counts.get("2024-03-01T00:00:00.000Z"), 1, `${label}: March populated`);
  assert.equal(counts.get("2025-07-01T00:00:00.000Z"), 1, `${label}: cross-partition record counted`);
  assert.equal(counts.get("2026-05-01T00:00:00.000Z"), 1, `${label}: final populated month counted`);
  assert.equal(counts.has("2027-01-01T00:00:00.000Z"), false, `${label}: future records above now are excluded`);

  const scoped = await executeExploreRecordBuckets(
    {
      connectionIds: [PARTITION_A.connectorInstanceId],
      granularity: "month",
      now: "2026-06-24T00:00:00.000Z",
      streams: ["alpha"],
    },
    deps
  );
  assert.equal(scoped.extent.count, 2, `${label}: scoped count excludes other streams and connections`);
  assert.equal(scoped.buckets.length, 3, `${label}: scoped dense extent stays populated-window bound`);
  assert.deepEqual(
    scoped.buckets.map((bucket) => bucket.count),
    [1, 0, 1]
  );
}

test("rs.explore.record_buckets: SQLite returns dense extent-aware exact buckets", async () => {
  initDb(":memory:");
  try {
    await assertBucketBehavior("sqlite", buildSqliteExploreRecordBucketsDeps(INSTALL_OWNER));
  } finally {
    closeDb();
  }
});

test("bucket visibility matches the original predicate for every source case", async () => {
  initDb(":memory:");
  try {
    const db = getDb();
    db.pragma("foreign_keys = OFF");
    db.prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)")
      .run("registered", JSON.stringify({ streams: [{ name: "declared" }] }), "2026-01-01");
    const insertInstance = db.prepare(`INSERT INTO connector_instances
      (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key, source_binding_json, created_at, updated_at)
      VALUES (?, 'owner', ?, 'test', 'active', ?, ?, '{}', '2026-01-01', '2026-01-01')`);
    insertInstance.run("device", "registered", "local_device", "device");
    insertInstance.run("account", "registered", "account", "account");
    insertInstance.run("orphan", "missing", "local_device", "orphan");
    const cases = [
      ["device", "hidden", 0], ["device", "declared", 1],
      ["missing", "hidden", 0], ["orphan", "hidden", 1], ["account", "hidden", 1],
    ] as const;
    const insertRecord = db.prepare(`INSERT INTO records
      (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, semantic_time, deleted)
      VALUES ('registered', ?, ?, ?, '{}', ?, ?, ?)`);
    for (const [instance, stream] of cases) {
      insertRecord.run(instance, stream, instance + stream, "2026-01-02T02:00:00.000Z", "", 0);
    }
    insertRecord.run("device", "declared", "offset", new Date("2026-01-02T20:00:00-05:00").toISOString(), "", 0);
    insertRecord.run("device", "declared", "deleted", "2026-01-02T02:00:00.000Z", "", 1);
    // These rows declare no event time; they are placed at their first copy, as rows copied today are.
    db.prepare("UPDATE records SET first_copied_at = emitted_at").run();
    const old = db.prepare(`SELECT count(*) AS n FROM records WHERE deleted = 0 AND connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = 'owner') AND NOT EXISTS (
      SELECT 1 FROM connector_instances AS source JOIN connectors AS registered ON registered.connector_id = source.connector_id
      WHERE source.connector_instance_id = records.connector_instance_id AND source.source_kind = 'local_device'
      AND NOT EXISTS (SELECT 1 FROM json_each(registered.manifest, '$.streams') AS kind WHERE json_extract(kind.value, '$.name') = records.stream)
    )`).get() as { n: number };
    assert.equal(old.n, 1 + cases.reduce((sum, [, , visible]) => sum + visible, 0));
    for (const [instance, stream, visible] of cases) {
      const one = await executeExploreRecordBuckets({ connectionIds: [instance], streams: [stream], since: "2026-01-01", until: "2026-01-02", granularity: "day" }, buildSqliteExploreRecordBucketsDeps(FIXTURE_OWNER));
      assert.equal(one.extent.count, visible, `${instance}/${stream}`);
    }
    const actual = await executeExploreRecordBuckets({
      connectionIds: cases.map(([instance]) => instance), streams: ["declared", "hidden"],
      since: "2026-01-01", until: "2026-01-03", granularity: "day",
    }, buildSqliteExploreRecordBucketsDeps(FIXTURE_OWNER));
    assert.equal(actual.extent.count, old.n);
    assert.deepEqual(actual.buckets.map((bucket) => bucket.count), [old.n - 1, 1]);
  } finally {
    closeDb();
  }
});

test("Postgres bucket visibility matches the original predicate", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase({ connectionString: POSTGRES_URL, databaseName: "chart_visibility", closeConnections: closePostgresStorage }, async (databaseUrl) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, $2::jsonb, $3)", ["registered", JSON.stringify({ streams: [{ name: "declared" }] }), "2026-01-01"]);
    await postgresQuery(`SET session_replication_role = replica;
      INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key, source_binding_json, created_at, updated_at) VALUES
      ('device', 'owner', 'registered', 'test', 'active', 'local_device', 'device', '{}', '2026-01-01', '2026-01-01'),
      ('account', 'owner', 'registered', 'test', 'active', 'account', 'account', '{}', '2026-01-01', '2026-01-01'),
      ('orphan', 'owner', 'missing', 'test', 'active', 'local_device', 'orphan', '{}', '2026-01-01', '2026-01-01');
      SET session_replication_role = origin`);
    const cases = [["device", "hidden", 0], ["device", "declared", 1], ["missing", "hidden", 0], ["orphan", "hidden", 1], ["account", "hidden", 1]] as const;
    for (const [instance, stream] of cases) {
      await postgresQuery(`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, semantic_time, deleted)
        VALUES ('registered', $1, $2, $3, $3, '{}'::jsonb, '2026-01-02T02:00:00.000Z', '', FALSE)`, [instance, stream, instance + stream]);
    }
    await postgresQuery(`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, semantic_time, deleted)
      VALUES ('registered', 'device', 'declared', 'offset', 'offset', '{}'::jsonb, $1, '', FALSE),
      ('registered', 'device', 'declared', 'deleted', 'deleted', '{}'::jsonb, $1, '', TRUE)`, [new Date("2026-01-02T20:00:00-05:00").toISOString()]);
    await postgresQuery("UPDATE records SET first_copied_at = emitted_at");
    const old = await postgresQuery<{ n: string }>(`SELECT count(*) AS n FROM records WHERE deleted = FALSE AND connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = 'owner') AND NOT EXISTS (
      SELECT 1 FROM connector_instances AS source JOIN connectors AS registered ON registered.connector_id = source.connector_id
      WHERE source.connector_instance_id = records.connector_instance_id AND source.source_kind = 'local_device'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(registered.manifest->'streams') AS kind WHERE kind->>'name' = records.stream)
    )`);
    const expected = Number(old.rows[0]?.n);
    assert.equal(expected, 1 + cases.reduce((sum, [, , visible]) => sum + visible, 0));
    for (const [instance, stream, visible] of cases) {
      const one = await executeExploreRecordBuckets({ connectionIds: [instance], streams: [stream], since: "2026-01-01", until: "2026-01-02", granularity: "day" }, buildPostgresExploreRecordBucketsDeps(FIXTURE_OWNER));
      assert.equal(one.extent.count, visible, `${instance}/${stream}`);
    }
    const actual = await executeExploreRecordBuckets({ connectionIds: cases.map(([instance]) => instance), streams: ["declared", "hidden"], since: "2026-01-01", until: "2026-01-03", granularity: "day" }, buildPostgresExploreRecordBucketsDeps(FIXTURE_OWNER));
    assert.equal(actual.extent.count, expected);
    assert.deepEqual(actual.buckets.map((bucket) => bucket.count), [expected - 1, 1]);
  });
});

test("rs.explore.record_buckets: bucket SQL does not read record_json", () => {
  const source = fs.readFileSync(new URL("../server/explore-timeline-substrate.ts", import.meta.url), "utf8");
  const start = source.indexOf("// Explore bucket aggregate substrate");
  const end = source.indexOf("// Factory", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.doesNotMatch(source.slice(start, end), /record_json/i);
});

async function cleanupPostgres() {
  const ids = [PARTITION_A.connectorInstanceId, PARTITION_B.connectorInstanceId];
  // biome-ignore lint/suspicious/noEmptyBlockStatements: intentional no-op test double represents an optional side effect.
  await postgresQuery("DELETE FROM records WHERE connector_instance_id = ANY($1::text[])", [ids]).catch(() => {});
  await postgresQuery("DELETE FROM record_changes WHERE connector_instance_id = ANY($1::text[])", [ids]).catch(
    // biome-ignore lint/suspicious/noEmptyBlockStatements: intentional no-op test double represents an optional side effect.
    () => {}
  );
  await postgresQuery("DELETE FROM version_counter WHERE connector_instance_id = ANY($1::text[])", [ids]).catch(
    // biome-ignore lint/suspicious/noEmptyBlockStatements: intentional no-op test double represents an optional side effect.
    () => {}
  );
}

if (POSTGRES_URL) {
  test("rs.explore.record_buckets: Postgres returns dense extent-aware exact buckets", async () => {
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    await cleanupPostgres();
    try {
      await assertBucketBehavior("postgres", buildPostgresExploreRecordBucketsDeps(INSTALL_OWNER));
    } finally {
      await cleanupPostgres();
      await closePostgresStorage();
      closeDb();
    }
  });
} else {
  test(
    "rs.explore.record_buckets: Postgres returns dense extent-aware exact buckets (skipped: PDPP_TEST_POSTGRES_URL unset)",
    {
      skip: "PDPP_TEST_POSTGRES_URL unset",
    }
  );
}
