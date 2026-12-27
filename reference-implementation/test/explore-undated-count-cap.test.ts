// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// `rs.explore.record_buckets` reports how many records are in scope but have no event time and no first-copied time.
// The count stops after UNDATED_COUNT_CAP + 1 rows and reads a partial index that holds only those rows, so a large
// history never makes the read slow. A value of cap + 1 means "more than the cap".
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { executeExploreRecordBuckets } from "../operations/rs-explore-record-buckets/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  buildPostgresExploreRecordBucketsDeps,
  buildSqliteExploreRecordBucketsDeps,
  postgresUndatedCountQuery,
  sqliteUndatedCountQuery,
  UNDATED_COUNT_CAP,
} from "../server/explore-timeline-substrate.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  forgetPostgresReadIndexValidity,
  getPostgresPool,
  initPostgresStorage,
  isPostgresReadIndexValid,
  PLACEMENT_MISSING_INDEX_NAME,
  postgresQuery,
  runPostgresRunHistoryIndexMaintenance,
} from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const stamp = "2026-12-07T10:00:00.000Z";
const NOW = "2026-12-08T00:00:00.000Z";
const DATED = 40;
const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });
const query = { granularity: "day" as const, timeZone: "UTC", until: NOW };

test("SQLite: the undated count is exact up to the cap and reads cap + 1 past it", async () => {
  initDb(":memory:");
  try {
    const db = getDb();
    db.prepare("INSERT INTO connectors(connector_id, manifest) VALUES ('source', ?)").run(JSON.stringify({ streams: [{ name: "plain" }] }));
    db.prepare(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind,
      source_binding_key, created_at, updated_at) VALUES ('conn', ?, 'source', 'Source', 'account', 'conn', ?, ?)`).run(person.personId, stamp, stamp);
    const insert = db.prepare(`INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at,
      semantic_time, first_copied_at, deleted) VALUES ('source', 'conn', 'plain', ?, '{}', ?, '', ?, ?)`);
    const add = (prefix: string, count: number, firstCopiedAt: string | null, deleted = 0) => {
      db.exec("BEGIN");
      for (let i = 0; i < count; i++) insert.run(`${prefix}${i}`, stamp, firstCopiedAt, deleted);
      db.exec("COMMIT");
    };
    const deps = buildSqliteExploreRecordBucketsDeps(person);
    const read = () => executeExploreRecordBuckets({ now: NOW }, deps);

    add("dated", DATED, stamp);
    add("gone", 5, null, 1);
    assert.equal((await read()).undated_count, 0, "dated and deleted rows are not undated");
    add("undated-a", 3, null);
    assert.equal((await read()).undated_count, 3, "a count under the cap is exact");
    add("undated-b", UNDATED_COUNT_CAP - 3, null);
    assert.equal((await read()).undated_count, UNDATED_COUNT_CAP, "exactly the cap is exact");
    add("undated-c", 1, null);
    assert.equal((await read()).undated_count, UNDATED_COUNT_CAP + 1, "cap + 1 stands for more than the cap");
    add("undated-d", 2000, null);
    const past = await read();
    assert.equal(past.undated_count, UNDATED_COUNT_CAP + 1, "3,000 undated records still read cap + 1");
    assert.equal(past.extent.count, DATED, "the dated count and buckets do not include the undated rows");

    // Plan: the count reads the partial index of undated live rows, never the table, and ends at one past the cap.
    const bounded = sqliteUndatedCountQuery(query, person);
    assert.match(bounded.sql, new RegExp(`LIMIT ${UNDATED_COUNT_CAP + 1}\\)$`));
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${bounded.sql}`).all(...bounded.binds) as { detail: string }[];
    const details = plan.map((row) => row.detail).join("\n");
    assert.match(details, /idx_records_placement_missing/, details);
    assert.doesNotMatch(details, /SCAN records(?! USING)/, details);
  } finally {
    closeDb();
  }
});

interface PlanNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Index Name"?: string;
  readonly "Actual Rows"?: number;
  readonly "Actual Loops"?: number;
  readonly Plans?: readonly PlanNode[];
}

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

test("Postgres: the undated count reads the partial index and at most cap + 1 rows", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
  timeout: 120_000,
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl, databaseName: `pdpp_undated_cap_${Date.now().toString(36)}` },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      try {
        await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ('source', $1::jsonb)", [JSON.stringify({ streams: [{ name: "plain" }] })]);
        await postgresQuery(
          `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
           VALUES ('conn', $1, 'source', 'Source', 'account', 'conn', $2, $2)`, [person.personId, stamp]);
        const seed = (prefix: string, count: number, firstCopiedAt: string | null, deleted: boolean) =>
          postgresQuery(
            `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, semantic_time, first_copied_at, deleted)
             SELECT 'source', 'conn', 'plain', $1 || n, $1 || n, '{}'::jsonb, $2, '', $3, $4 FROM generate_series(1, $5::int) AS n`,
            [prefix, stamp, firstCopiedAt, deleted, count]
          );
        // Many dated rows, a few deleted undated rows, and far more undated rows than the cap: with only a few more,
        // PostgreSQL rightly reads them all from the index first.
        // Most records are dated: where most are undated, reading the table from its start can be the cheaper way.
        const undated = UNDATED_COUNT_CAP * 5;
        const dated = undated * 4;
        await seed("dated", dated, stamp, false);
        await seed("gone", 5, null, true);
        await seed("undated", undated, null, false);
        // Before the index exists (the window after an upgrade, while the service already listens), the buckets are
        // returned without the count and no counting statement is sent.
        forgetPostgresReadIndexValidity();
        assert.equal(await isPostgresReadIndexValid(PLACEMENT_MISSING_INDEX_NAME), false, "the index is not built yet");
        const sent: string[] = [];
        const pool = getPostgresPool();
        const originalQuery = pool.query.bind(pool);
        (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
          if (typeof args[0] === "string") sent.push(args[0]);
          return (originalQuery as (...a: unknown[]) => unknown)(...args);
        };
        try {
          const early = await executeExploreRecordBuckets({ now: NOW }, buildPostgresExploreRecordBucketsDeps(person));
          assert.equal(early.undated_count, null, "the count is not known before its index is valid");
          assert.equal(early.extent.count, dated + undated, "the buckets are returned, by the older key, which places every live record");
          assert.ok(early.buckets.length > 0);
          assert.ok(!sent.some((sql) => sql.includes(`LIMIT ${UNDATED_COUNT_CAP + 1}`)), "no counting statement was sent");
        } finally {
          (pool as unknown as { query: unknown }).query = originalQuery;
        }

        // Build the indexes the way a start-up does, then the count is served.
        await runPostgresRunHistoryIndexMaintenance();
        forgetPostgresReadIndexValidity();
        assert.equal(await isPostgresReadIndexValid(PLACEMENT_MISSING_INDEX_NAME), true, "the index is valid after the build");
        // What PostgreSQL's own cleaning does sooner or later, for every table of the count. Without it the plan depends on
        // whether that came first: it takes a table it never counted for a large one, and reads all records instead.
        await postgresQuery("VACUUM (ANALYZE) records, connector_instances, connectors, people");

        const result = await executeExploreRecordBuckets({ now: NOW }, buildPostgresExploreRecordBucketsDeps(person));
        assert.equal(result.undated_count, UNDATED_COUNT_CAP + 1, "cap + 1 stands for more than the cap");
        assert.equal(result.extent.count, dated, "the dated count does not include the undated rows");

        // Plan: Limit -> Index (Only) Scan on idx_pg_records_placement_missing, ending at the cap + 1st row.
        const bounded = postgresUndatedCountQuery(query, person);
        const client = await getPostgresPool().connect();
        try {
          await client.query("BEGIN");
          const plan = await client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${bounded.sql}`, bounded.params);
          await client.query("ROLLBACK");
          const nodes = planNodes(plan.rows[0]?.["QUERY PLAN"][0]?.Plan as PlanNode);
          const onRecords = nodes.filter((node) => node["Relation Name"] === "records");
          assert.ok(onRecords.length > 0, JSON.stringify(nodes));
          for (const node of onRecords) {
            assert.equal(node["Index Name"], "idx_pg_records_placement_missing", `the count reads the partial index, got ${node["Node Type"]}`);
            assert.ok((node["Actual Rows"] ?? 0) * (node["Actual Loops"] ?? 1) <= UNDATED_COUNT_CAP + 1, "the scan reads at most cap + 1 rows");
          }
        } finally {
          client.release();
        }
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});
