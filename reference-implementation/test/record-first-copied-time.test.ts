// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A record whose stream declares no event time is placed in Home "New in your data" and the Explore day lists at the
// time it was first copied, not at its last save. A later save, an identical save, a history repair and a re-save after
// a soft delete never move it. A record with no first-copied time (copied before the column existed) and no event time
// is left out of those reads and still appears in its kind's own list.
import assert from "node:assert/strict";
import test from "node:test";
import { executeExploreRecordBuckets } from "../operations/rs-explore-record-buckets/index.ts";
import { executeExploreTimeline } from "../operations/rs-explore-timeline/index.ts";
import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  buildPostgresExploreRecordBucketsDeps,
  buildPostgresExploreTimelineDeps,
  buildSqliteExploreRecordBucketsDeps,
  buildSqliteExploreTimelineDeps,
} from "../server/explore-timeline-substrate.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import { closePostgresStorage, forgetPostgresReadIndexValidity, initPostgresStorage, postgresQuery, runPostgresRunHistoryIndexMaintenance } from "../server/postgres-storage.ts";
import { ingestRecord, queryRecords } from "../server/records.ts";
import { __setFirstCopyClockForTest } from "../server/storage-utils.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const T1 = "2026-11-01T12:00:00.000Z";
const T2 = "2026-11-02T12:00:00.000Z";
const T2_DAY = "2026-11-02T00:00:00.000Z";
const END = "2026-11-02T23:59:00.000Z";
const connectorId = "first-copy-fixture";
const connectorInstanceId = "cin_first_copy_fixture";
const stream = "items";
const target = { connectorId, connectorInstanceId };
const manifest = withFixtureSourceDeclaration({
  capabilities: { human_interaction: [] },
  connector_id: connectorId,
  display_name: "First-copy fixture",
  manifest_uri: `https://sources.example/${connectorId}`,
  protocol_version: "0.1.0",
  streams: [{
    name: stream, primary_key: ["id"],
    schema: { type: "object", properties: { id: { type: "string" }, value: { type: "number" } }, required: ["id", "value"] },
    selection: { fields: true, resources: true }, semantics: "mutable_state",
  }],
  version: "1.0.0",
}, { sourceId: `https://sources.example/${connectorId}` });
const scope = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });
const input = { connectionIds: [connectorInstanceId], streams: [stream] };
// The stream declares no event, cursor or consent time, like YNAB budget categories.
const undatedStream = { attemptContext: { streams: { [stream]: { consentTimeField: null, cursorField: null, primaryKey: ["id"] } } } };
const save = (key: string, value: number, emitted_at: string) =>
  ingestRecord(target, { data: { id: key, value }, emitted_at, key, stream }, undatedStream);
const softDelete = (key: string, emitted_at: string) => ingestRecord(target, { data: { id: key }, emitted_at, key, op: "delete", stream }, undatedStream);

type Backend = "sqlite" | "postgres";

async function storedFirstCopiedAt(backend: Backend, key: string): Promise<string | null> {
  if (backend === "postgres") {
    const result = await postgresQuery<{ first_copied_at: string | null }>(
      "SELECT first_copied_at FROM records WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3",
      [connectorInstanceId, stream, key]
    );
    return result.rows[0]?.first_copied_at ?? null;
  }
  const row = getDb()
    .prepare("SELECT first_copied_at FROM records WHERE connector_instance_id = ? AND stream = ? AND record_key = ?")
    .get<{ first_copied_at: string | null }>(connectorInstanceId, stream, key);
  return row?.first_copied_at ?? null;
}

/** Remove K's history rows, so the next save takes the repair path (the history anchor is missing). */
async function dropHistoryAnchor(backend: Backend, key: string): Promise<void> {
  if (backend === "postgres") {
    await postgresQuery("DELETE FROM record_changes WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3", [connectorInstanceId, stream, key]);
    return;
  }
  getDb().prepare("DELETE FROM record_changes WHERE connector_instance_id = ? AND stream = ? AND record_key = ?").run(connectorInstanceId, stream, key);
}

/** Remove the clock-check row so it does not join the day-list fixture. */
async function dropClockRow(backend: Backend): Promise<void> {
  if (backend === "postgres") {
    await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1 AND stream = $2 AND record_key = 'clock'", [connectorInstanceId, stream]);
    return;
  }
  getDb().prepare("DELETE FROM records WHERE connector_instance_id = ? AND stream = ? AND record_key = 'clock'").run(connectorInstanceId, stream);
}

/** Place a row's first copy at a chosen time. The server stamps its own clock, so the day-list fixture pins it. */
async function pinFirstCopiedAt(backend: Backend, key: string, at: string): Promise<void> {
  if (backend === "postgres") {
    await postgresQuery("UPDATE records SET first_copied_at = $4 WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3", [connectorInstanceId, stream, key, at]);
    return;
  }
  getDb().prepare("UPDATE records SET first_copied_at = ? WHERE connector_instance_id = ? AND stream = ? AND record_key = ?").run(at, connectorInstanceId, stream, key);
}

/** Model one row copied before the column existed. The migration itself writes nothing into old rows. */
async function makePreColumnRow(backend: Backend, key: string): Promise<void> {
  if (backend === "postgres") {
    await postgresQuery("UPDATE records SET first_copied_at = NULL WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3", [connectorInstanceId, stream, key]);
    return;
  }
  getDb().prepare("UPDATE records SET first_copied_at = NULL WHERE connector_instance_id = ? AND stream = ? AND record_key = ?").run(connectorInstanceId, stream, key);
}

async function contract(backend: Backend) {
  const registeredConnectorId = await registerConnector(manifest);
  if (backend === "postgres") {
    // The undated count waits for its partial index; build the read-path indexes as a start-up does.
    await runPostgresRunHistoryIndexMaintenance();
    forgetPostgresReadIndexValidity();
  }
  const instances = backend === "postgres" ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
  await instances.upsert({ connectorId, connectorInstanceId, createdAt: T1, displayName: "Fixture", ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    sourceBinding: { account: "fixture" }, sourceBindingKey: "fixture", sourceKind: "account", status: "active", updatedAt: T1 });
  const timeline = backend === "postgres" ? buildPostgresExploreTimelineDeps(scope) : buildSqliteExploreTimelineDeps(scope);
  const buckets = backend === "postgres" ? buildPostgresExploreRecordBucketsDeps(scope) : buildSqliteExploreRecordBucketsDeps(scope);

  // The reads Home "New in your data" (rs.explore.timeline) and an Explore day (timeline + day buckets) are built on.
  const assertPlacement = async (undated: number) => {
    const feed = await executeExploreTimeline(input, { ...timeline, now: () => END });
    assert.deepEqual(feed.data.map(r => [r.record_key, r.semantic_time]), [["J", T2], ["K", T1]], "K stays at its first copy");
    assert.deepEqual(feed.data.filter(r => r.semantic_time.startsWith(T2.slice(0, 10))).map(r => r.record_key), ["J"], "only J is new on T2's day");
    const day = await executeExploreRecordBuckets({ ...input, granularity: "day", now: END, since: T2_DAY }, buckets);
    assert.equal(day.extent.count, 1, "the day count counts what the day list shows");
    assert.equal(day.undated_count, undated);
    assert.deepEqual(day.buckets.map(row => [row.start, row.count]), [[T2_DAY, 1]]);
  };

  // The first-copied time is this server's clock at the first copy, never the envelope's emitted_at.
  const longAgo = "2001-01-01T00:00:00.000Z";
  const beforeCopy = new Date().toISOString();
  assert.equal((await save("clock", 1, longAgo)).accepted, true);
  const afterCopy = new Date().toISOString();
  const copiedAt = await storedFirstCopiedAt(backend, "clock");
  assert.ok(copiedAt, "a first copy stores a first-copied time");
  assert.notEqual(copiedAt, longAgo, "an envelope emitted_at in the past is not the first-copied time");
  assert.ok(copiedAt >= beforeCopy && copiedAt <= afterCopy, `first copy ${copiedAt} is the copy time, between ${beforeCopy} and ${afterCopy}`);
  // A re-sync that carries a different emitted_at keeps the stored value.
  assert.equal((await save("clock", 2, "2002-02-02T00:00:00.000Z")).changed, true);
  assert.equal(await storedFirstCopiedAt(backend, "clock"), copiedAt, "a re-sync keeps the first-copied time");
  await dropClockRow(backend);

  // 1. K is first copied at T1, J at T2.
  assert.equal((await save("K", 1, T1)).accepted, true);
  assert.equal((await save("J", 1, T2)).accepted, true);
  await pinFirstCopiedAt(backend, "K", T1);
  await pinFirstCopiedAt(backend, "J", T2);
  // 2. At T2, K is saved again with a changed payload.
  assert.equal((await save("K", 2, T2)).changed, true);
  // 3. J is new on T2's day; K is not.
  await assertPlacement(0);
  assert.equal(await storedFirstCopiedAt(backend, "K"), T1);

  // 4. An identical save, then a save with the history anchor missing (the repair path), do not move K.
  assert.equal((await save("K", 2, T2)).changed, false);
  await assertPlacement(0);
  await dropHistoryAnchor(backend, "K");
  const healed = await save("K", 2, T2);
  assert.equal(healed.changed, true);
  assert.equal(healed.self_healed, true);
  await assertPlacement(0);
  // A re-save after a soft delete reuses the row: the record is not new to the person.
  assert.equal((await softDelete("K", T2)).changed, true);
  assert.equal((await save("K", 3, T2)).changed, true);
  await assertPlacement(0);
  assert.equal(await storedFirstCopiedAt(backend, "K"), T1, "no later write changes the first-copied time");

  // Paging uses the same key as selection.
  const first = await executeExploreTimeline({ ...input, limit: 1 }, { ...timeline, now: () => END });
  assert.deepEqual(first.data.map(r => r.record_key), ["J"]);
  assert.ok(first.next_cursor);
  const second = await executeExploreTimeline({ ...input, limit: 1, cursor: first.next_cursor }, timeline);
  assert.deepEqual(second.data.map(r => r.record_key), ["K"]);

  // 5. A row with no first-copied time and no event time is absent from both reads; its kind's list is unchanged.
  await save("old", 1, T2);
  const installedStreams: unknown = (await getConnectorManifest(registeredConnectorId))?.streams;
  assert.ok(Array.isArray(installedStreams), "the fixture manifest must be installed");
  const kindList = async () =>
    (await queryRecords(target, stream, { streams: [{ name: stream, fields: ["id", "value"] }] }, { limit: 20 }, { streams: installedStreams })).data;
  const kindBefore = await kindList();
  assert.equal(kindBefore.length, 3);
  await makePreColumnRow(backend, "old");
  await assertPlacement(1);
  assert.deepEqual(await kindList(), kindBefore, "a missing first-copied time does not change the kind's own list");
  // A later save of that row does not invent a first-copied time.
  assert.equal((await save("old", 2, T2)).changed, true);
  assert.equal(await storedFirstCopiedAt(backend, "old"), null);
  await assertPlacement(1);
  assert.equal((await kindList()).length, 3);
}

test("SQLite: a re-saved record keeps its first-copied place in Home and Explore day lists", async () => {
  initDb(":memory:");
  try {
    await contract("sqlite");
  } finally {
    closeDb();
  }
});

test("PostgreSQL: a re-saved record keeps its first-copied place in Home and Explore day lists", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl, databaseName: `pdpp_first_copy_${Date.now().toString(36)}` },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      try {
        await contract("postgres");
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});

test("the test clock for first-copy times is refused outside the test runner and in production", () => {
  const { NODE_TEST_CONTEXT, NODE_ENV } = process.env;
  try {
    delete process.env.NODE_TEST_CONTEXT;
    assert.throws(() => __setFirstCopyClockForTest((emittedAt) => emittedAt), /test runner only/);
    process.env.NODE_TEST_CONTEXT = "child-v8";
    process.env.NODE_ENV = "production";
    assert.throws(() => __setFirstCopyClockForTest((emittedAt) => emittedAt), /test runner only/);
  } finally {
    if (NODE_TEST_CONTEXT === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = NODE_TEST_CONTEXT;
    if (NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = NODE_ENV;
    __setFirstCopyClockForTest(null);
  }
});
