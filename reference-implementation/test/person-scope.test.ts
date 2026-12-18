// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A storage scope can only come from server/person-scope.ts, and a store built
// for one person never returns another person's rows.

import assert from "node:assert/strict";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  buildPostgresExploreRecordBucketsDeps,
  buildPostgresExploreTimelineDeps,
  buildSqliteExploreRecordBucketsDeps,
  buildSqliteExploreTimelineDeps,
} from "../server/explore-timeline-substrate.ts";
import {
  detachFromRequest,
  type PersonScope,
  personScopeForConnectionOwner,
  personScopeFromBearer,
  personScopeFromOwnerSession,
  personScopeFromOwnerToken,
  requirePersonScope,
  requireStorageScope,
  requireSystemScope,
  runAsRequest,
  systemScope,
} from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";

const POSTGRES_URL = configuredPostgresTestUrl;

test("a scope built by hand or cast is refused", () => {
  const forged = Object.freeze({
    kind: "person",
    personId: "alice",
    source: "bearer",
  }) as unknown as PersonScope;
  assert.throws(() => requirePersonScope(forged), /person scope is required/);
  assert.throws(() => requireStorageScope(forged), /storage scope is required/);
  assert.throws(() => buildSqliteExploreTimelineDeps(forged), /person scope is required/);
  assert.throws(() => requirePersonScope(undefined), /person scope is required/);
});

test("an install-wide scope is not a person scope", () => {
  const sweep = systemScope("nightly sweep");
  assert.equal(requireStorageScope(sweep).kind, "system");
  assert.throws(() => requirePersonScope(sweep), /not an install-wide scope \(nightly sweep\)/);
  assert.throws(() => systemScope("  "), /must name its purpose/);
  assert.equal(requireSystemScope(sweep).purpose, "nightly sweep");
  assert.throws(() => requireSystemScope(personScopeFromOwnerToken({ tokenInfo: { subject_id: "alice" } })), /not one person's scope/);
  assert.throws(() => requireSystemScope({ kind: "system", purpose: "forged" }), /install-wide scope is required/);
});

test("a connection owner's scope is made only during install-wide work", () => {
  const sweep = systemScope("scheduled syncs");
  const owner = personScopeForConnectionOwner(sweep, "alice");
  assert.equal(requirePersonScope(owner).personId, "alice");
  assert.equal(owner.source, "connection_owner");
  const alice = personScopeFromOwnerToken({ tokenInfo: { subject_id: "alice" } });
  assert.throws(
    () => personScopeForConnectionOwner(alice as never, "bob"),
    /only during install-wide work/
  );
  assert.throws(
    () => personScopeForConnectionOwner({ kind: "system", purpose: "forged" } as never, "bob"),
    /only during install-wide work/
  );
  assert.throws(() => personScopeForConnectionOwner(sweep, ""), /no default owner/);
});

test("a request cannot act as a connection's owner, unless it hands the work off", async () => {
  const sweep = systemScope("repair a new connection's summary evidence");
  await runAsRequest(async () => {
    assert.throws(() => personScopeForConnectionOwner(sweep, "alice"), /a request cannot act as a connection's owner/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.throws(() => personScopeForConnectionOwner(sweep, "alice"), /a request cannot act as a connection's owner/);
    const handedOff = await detachFromRequest(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return personScopeForConnectionOwner(sweep, "alice");
    });
    assert.equal(handedOff.personId, "alice");
  });
  assert.equal(personScopeForConnectionOwner(sweep, "alice").personId, "alice");
});

test("a made scope cannot be changed", () => {
  const scope = personScopeFromOwnerToken({
    tokenInfo: { subject_id: "alice" },
  });
  assert.ok(Object.isFrozen(scope));
  assert.throws(() => {
    (scope as { personId: string }).personId = "bob";
  }, TypeError);
});

test("each maker resolves the person the way its request path always did", () => {
  assert.equal(personScopeFromOwnerSession({ ownerSession: { sub: "alice" } }, "configured").personId, "alice");
  assert.equal(personScopeFromOwnerSession({ ownerSession: { sub: "" } }, "configured").personId, "configured");
  // A session with no subject and no configured owner is refused; it never
  // acts as the install's default owner, so no scope (and no store call,
  // receipt or audit row made under one) can follow from it.
  for (const req of [{}, { ownerSession: null }, { ownerSession: { sub: "" } }, { ownerSession: { sub: "  " } }]) {
    assert.throws(() => personScopeFromOwnerSession(req, null), { code: "authentication_error" });
    assert.throws(() => personScopeFromOwnerSession(req, "  "), { code: "authentication_error" });
  }

  assert.equal(
    personScopeFromBearer({
      grant: { subject: { id: "grant-person" } },
      subject_id: "token-person",
    }).personId,
    "grant-person"
  );
  assert.equal(
    personScopeFromBearer({
      grant: { subject: null },
      subject_id: "token-person",
    }).personId,
    "token-person"
  );
  // A checked token that names no person is refused; it is never taken for the install owner.
  for (const tokenInfo of [null, undefined, { subject_id: "" }, { subject_id: null }, { grant: { subject: null } }]) {
    assert.throws(() => personScopeFromBearer(tokenInfo), { code: "authentication_error" });
  }

  assert.equal(personScopeFromOwnerToken({ tokenInfo: { subject_id: "alice" } }).personId, "alice");
  for (const request of [{}, { tokenInfo: null }, { tokenInfo: { subject_id: "" } }, { tokenInfo: { subject_id: null } }]) {
    assert.throws(() => personScopeFromOwnerToken(request), { code: "authentication_error" });
  }
});

// Four connections' records: alice's, bob's, one under an owner id that names
// no person, and one with no connection row (records has no foreign key to
// connector_instances). While alice is the only person the server has had,
// she sees what no other owner id holds: her own and the one with no row.
// Once the server has had people, she sees only her own: a record that
// belongs to no one is returned to no one.
const ALICE = personScopeFromOwnerToken({ tokenInfo: { subject_id: "alice" } });
const CASES = [
  { connection: "alice_conn", owner: "alice" },
  { connection: "bob_conn", owner: "bob" },
  { connection: "nobody_conn", owner: "owner_before_sign_in" },
  { connection: "loose_conn", owner: null },
] as const;
const VISIBLE_TO_ALICE_ALONE = ["alice_conn", "loose_conn"];
const VISIBLE_TO_ALICE = ["alice_conn"];
const FAR_FUTURE = "2999-01-01T00:00:00.000Z";

async function assertAliceSees(
  visible: readonly string[],
  timeline: ReturnType<typeof buildSqliteExploreTimelineDeps>,
  buckets: ReturnType<typeof buildSqliteExploreRecordBucketsDeps>
): Promise<void> {
  const partitions = await timeline.listPartitions();
  assert.deepEqual(partitions.map((partition) => partition.connectorId).sort(), visible);

  const anchor = await timeline.fetchSnapshotAnchor();
  assert.ok(anchor);

  // A partition taken from someone else's cursor still reads nothing.
  for (const { connection } of CASES) {
    const page = await timeline.fetchPartitionPage({
      afterPosition: null,
      connectorId: connection,
      limit: 10,
      snapshotSeq: anchor.snapshotSeq,
      stream: "items",
    });
    assert.equal(page.rows.length, visible.includes(connection) ? 1 : 0, connection);
  }
  const upcoming = await timeline.fetchUpcoming?.({
    limit: 10,
    nowCeiling: "2000-01-01T00:00:00.000Z",
    partitions: CASES.map(({ connection }) => ({
      connectorId: connection,
      connectorType: "fixture",
      stream: "items",
    })),
    snapshotSeq: anchor.snapshotSeq,
  });
  assert.deepEqual(upcoming?.rows.map((row) => row.connectorId).sort(), visible);
  assert.equal(upcoming?.total, visible.length);
  assert.equal(await timeline.countNewSinceSnapshot({ snapshotSeq: 0 }), visible.length);

  const rows = await buckets.fetchBucketRows({
    granularity: "year",
    timeZone: "UTC",
    until: FAR_FUTURE,
  });
  assert.equal(rows[0]?.extentCount, visible.length);
}

test("SQLite explore reads never return another person's records, and none that belongs to no one once the server has had people", async () => {
  initDb(":memory:");
  try {
    const db = getDb();
    db.pragma("foreign_keys = OFF");
    for (const { connection, owner } of CASES) {
      if (owner) {
        db.prepare(`INSERT INTO connector_instances
          (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key, source_binding_json, created_at, updated_at)
          VALUES (?, ?, 'fixture', 'test', 'active', 'account', ?, '{}', '2026-01-01', '2026-01-01')`).run(
          connection,
          owner,
          connection
        );
      }
      db.prepare(`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, semantic_time, deleted)
        VALUES ('fixture', ?, 'items', ?, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 0)`).run(
        connection,
        `${connection}_record`
      );
    }
    const addPerson = db.prepare("INSERT INTO people(person_id, subject_id, name, created_at) VALUES (?, ?, ?, 1)");
    addPerson.run("person_alice", "alice", "Alice");
    await assertAliceSees(VISIBLE_TO_ALICE_ALONE, buildSqliteExploreTimelineDeps(ALICE), buildSqliteExploreRecordBucketsDeps(ALICE));
    addPerson.run("person_bob", "bob", "Bob");
    await assertAliceSees(VISIBLE_TO_ALICE, buildSqliteExploreTimelineDeps(ALICE), buildSqliteExploreRecordBucketsDeps(ALICE));
  } finally {
    closeDb();
  }
});

test("PostgreSQL explore reads never return another person's records, and none that belongs to no one once the server has had people", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is unset",
}, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: "person_scope_explore",
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await postgresQuery("SET session_replication_role = replica", []);
      for (const { connection, owner } of CASES) {
        if (owner) {
          await postgresQuery(
            `INSERT INTO connector_instances
                 (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key, source_binding_json, created_at, updated_at)
               VALUES ($1, $2, 'fixture', 'test', 'active', 'account', $1, '{}', '2026-01-01', '2026-01-01')`,
            [connection, owner]
          );
        }
        await postgresQuery(
          `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, semantic_time, deleted)
             VALUES ('fixture', $1, 'items', $2, $2, '{}'::jsonb, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', FALSE)`,
          [connection, `${connection}_record`]
        );
      }
      await postgresQuery("SET session_replication_role = origin", []);
      const addPerson = (personId: string, subject: string) =>
        postgresQuery("INSERT INTO people(person_id, subject_id, name, created_at) VALUES ($1, $2, $2, 1)", [personId, subject]);
      await addPerson("person_alice", "alice");
      await assertAliceSees(VISIBLE_TO_ALICE_ALONE, buildPostgresExploreTimelineDeps(ALICE), buildPostgresExploreRecordBucketsDeps(ALICE));
      await addPerson("person_bob", "bob");
      await assertAliceSees(VISIBLE_TO_ALICE, buildPostgresExploreTimelineDeps(ALICE), buildPostgresExploreRecordBucketsDeps(ALICE));
    }
  );
});
