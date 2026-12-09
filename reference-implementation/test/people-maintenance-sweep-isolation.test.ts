// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createAttention } from "../runtime/attention.ts";
import { runBoundedSummaryEvidenceSweep } from "../server/connector-summary-read-model.ts";
import { getDb } from "../server/db.ts";
import { runRecordDerivedRepairRound } from "../server/record-derived-repair.ts";
import { runRecordLiveCountSeedRound } from "../server/record-live-count-seeding.ts";
import { drainConnectorInstanceIndexWork } from "../server/records.ts";
import { runSearchIndexDirtyReconcileRound } from "../server/search-index-reconcile.ts";
import { getDefaultConnectorAttentionStore } from "../server/stores/connector-attention-store.ts";
import { createConsentChallengeStore } from "../server/stores/consent-challenge-store.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { createDeviceSilenceStage } from "../server/stores/device-silence-stage.ts";
import { markRecordDerivedRepairPendingSqlite } from "../server/stores/record-derived-repair-store.ts";
import { markSearchIndexDirtySqlite } from "../server/stores/search-index-dirty-store.ts";
import { type PeopleWorld, type Person, startPeopleWorld } from "./helpers/people/world.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { systemScope } from "../server/person-scope.ts";
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

const NOW = "2040-01-03T00:00:00.000Z";
const OLD = "2040-01-01T00:00:00.000Z";
const LATER = "2040-01-05T00:00:00.000Z";
const nowIso = () => NOW;

// The cases read and seed SQLite tables directly; the PostgreSQL rounds need a case of their own.
const SQLITE_ONLY = configuredPostgresTestUrl ? "reads SQLite tables directly; this run uses PostgreSQL" : false;

type Row = Readonly<Record<string, unknown>>;
type OwnedRow = Row & { readonly key: string; readonly subject: string | null };

async function withPeople(run: (world: PeopleWorld) => Promise<void>): Promise<void> {
  // Disable only autonomous ticks; invoke the real maintenance entry points ourselves.
  const world = await startPeopleWorld({ isolateSummaryEvidenceForReplay: true });
  try {
    assert.equal(world.backend, "sqlite");
    await drainConnectorInstanceIndexWork(10_000);
    await run(world);
  } finally {
    await world.close();
  }
}

function readOwned(sql: string): OwnedRow[] {
  return getDb().prepare(sql).all<OwnedRow>();
}

// Full serialized rows detect a write even if the row keeps its original ID and owner.
// Include both before and after ownership, so reassignment, deletion and insertion
// cannot silently pass. Demand a real mutation: a no-op does not prove isolation.
function assertOwnedDelta(before: readonly OwnedRow[], after: readonly OwnedRow[], subject: string): string[] {
  const left = new Map(before.map((row) => [row.key, row]));
  const right = new Map(after.map((row) => [row.key, row]));
  assert.equal(left.size, before.length, "snapshot has duplicate before keys");
  assert.equal(right.size, after.length, "snapshot has duplicate after keys");
  const changed: string[] = [];
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const oldRow = left.get(key);
    const newRow = right.get(key);
    if (JSON.stringify(oldRow) === JSON.stringify(newRow)) continue;
    if (oldRow) assert.equal(oldRow.subject, subject, `out-of-scope before row: ${key}`);
    if (newRow) assert.equal(newRow.subject, subject, `out-of-scope after row: ${key}`);
    changed.push(key);
  }
  assert.ok(changed.length > 0, "round must demonstrate a real write");
  return changed.sort();
}

test("maintenance ownership assertion rejects an unrelated change, a wrong owner, and no progress", () => {
  // In-memory assertion inputs only: no foreign write, credential, or request.
  const a = { key: "a", subject: "fixture-a", value: 1 };
  const b = { key: "b", subject: "fixture-b", value: 3 };
  assert.deepEqual(assertOwnedDelta([a, b], [{ ...a, value: 2 }, b], a.subject), ["a"]);
  assert.throws(() => assertOwnedDelta([a, b], [a, { ...b, value: 4 }], a.subject), /out-of-scope before row: b/);
  assert.throws(() => assertOwnedDelta([a, b], [{ ...a, subject: b.subject }, b], a.subject), /out-of-scope after row: a/);
  assert.throws(() => assertOwnedDelta([a, b], [a, b], a.subject), /demonstrate a real write/);
});

function summaries(): OwnedRow[] {
  return readOwned(`SELECT e.connector_instance_id AS key, ci.owner_subject_id AS subject, e.*
    FROM connector_summary_evidence e
    LEFT JOIN connector_instances ci USING(connector_instance_id) ORDER BY key`);
}

test("summary evidence sweep repairs one person's dirtied connection without touching the other", { skip: SQLITE_ONLY }, () => withPeople(async ({ people }) => {
  const sweep = () => runBoundedSummaryEvidenceSweep(TEST_SYSTEM_SCOPE, { maxDurationMs: 30_000, pageSize: 25 });
  const warm = await sweep();
  assert.equal(warm.failed, 0);
  const initial = summaries();
  for (const person of [people.A, people.B]) {
    assert.ok(initial.some((row) => row.key === person.connectionId && row.subject === person.subject));
  }
  // The tick is system-wide; make only one connection eligible to be repaired,
  // then mirror the assertion to rule out a privileged default-owner shortcut.
  for (const person of [people.A, people.B]) {
    getDb().prepare("UPDATE connector_summary_evidence SET dirty = 1 WHERE connector_instance_id = ?").run(person.connectionId);
    const before = summaries();
    assert.equal(before.find((row) => row.key === person.connectionId)?.dirty, 1);
    const result = await sweep();
    assert.equal(result.failed, 0);
    const after = summaries();
    assert.deepEqual(assertOwnedDelta(before, after, person.subject), [person.connectionId]);
    assert.equal(after.find((row) => row.key === person.connectionId)?.dirty, 0);
  }
}));

function liveCounts(): OwnedRow[] {
  return readOwned(`SELECT 'seed:' || s.connector_instance_id AS key, ci.owner_subject_id AS subject,
      s.connector_instance_id AS connection, '' AS stream, NULL AS count, s.seeded_at AS seeded_at
    FROM record_live_count_seeds s LEFT JOIN connector_instances ci USING(connector_instance_id)
    UNION ALL
    SELECT 'count:' || c.connector_instance_id || ':' || c.stream AS key, ci.owner_subject_id AS subject,
      c.connector_instance_id, c.stream, c.live_count, NULL
    FROM record_live_counts c LEFT JOIN connector_instances ci USING(connector_instance_id)
    ORDER BY key`);
}

test("live-count sweep reseeds each person from only that connection's records", { skip: SQLITE_ONLY }, () => withPeople(async ({ people }) => {
  const db = getDb();
  assert.equal((await runRecordLiveCountSeedRound({ limit: 100, nowIso: () => OLD })).incomplete, false);
  for (const person of [people.A, people.B]) {
    const expected = db.prepare(`SELECT stream, COUNT(*) AS count FROM records
      WHERE connector_instance_id = ? AND deleted = 0 GROUP BY stream ORDER BY stream`).all(person.connectionId);
    assert.ok(expected.length > 0, "the fixture needs that person's own live records");
    db.prepare("DELETE FROM record_live_count_seeds WHERE connector_instance_id = ?").run(person.connectionId);
    db.prepare("DELETE FROM record_live_counts WHERE connector_instance_id = ?").run(person.connectionId);
    const before = liveCounts();
    assert.deepEqual(await runRecordLiveCountSeedRound({ limit: 1, nowIso }), { incomplete: false, raced: 0, seeded: 1 });
    const after = liveCounts();
    const changed = assertOwnedDelta(before, after, person.subject);
    assert.ok(changed.includes(`seed:${person.connectionId}`));
    assert.ok(changed.every((key) => after.find((row) => row.key === key)?.connection === person.connectionId));
    assert.deepEqual(after.filter((row) => row.connection === person.connectionId && row.count !== null)
      .map(({ stream, count }) => ({ stream, count })), expected);
  }
}));

function attentionRows(): OwnedRow[] {
  return readOwned(`SELECT r.attention_id AS key, ci.owner_subject_id AS subject, r.*
    FROM connector_attention_records r
    LEFT JOIN connector_instances ci USING(connector_instance_id) ORDER BY key`);
}

test("attention expiry sweep changes only the connection with an expired notice", { skip: SQLITE_ONLY }, () => withPeople(async ({ people }) => {
  const store = getDefaultConnectorAttentionStore();
  const add = (person: Person, id: string, expiresAt: string) => store.upsertAttention({
    connectorId: person.connectorId,
    connectorInstanceId: person.connectionId,
    record: createAttention({
      action_target: "remote_surface",
      connection_id: person.connectorId,
      dedupe_key: id,
      expires_at: expiresAt,
      id,
      now: OLD,
      owner_action: "operate_attachment",
      progress_posture: "blocked",
      reason_code: "manual_action_required",
      response_contract: "response_required",
      run_id: person.runs.finished,
      sensitivity: "non_secret",
    }),
  });
  await add(people.A, "att_fixture_due", NOW);
  await add(people.B, "att_fixture_fresh", LATER);
  const before = attentionRows();
  assert.equal(before.find((row) => row.key === "att_fixture_fresh")?.lifecycle, "open");
  assert.deepEqual((await store.expireAllDueAttention({ now: NOW, limit: 1 })).map((row) => row.id), ["att_fixture_due"]);
  const after = attentionRows();
  assert.deepEqual(assertOwnedDelta(before, after, people.A.subject), ["att_fixture_due"]);
  assert.equal(after.find((row) => row.key === "att_fixture_due")?.lifecycle, "expired");
}));

test("consent expiry sweep expires the due person's challenge without touching the other", { skip: SQLITE_ONLY }, () => withPeople(async ({ people }) => {
  const store = createConsentChallengeStore();
  const add = (person: Person, id: string, expiresAt: string) => store.create(scopeFor(person.subject), {
    authorizeParams: { client_id: "fixture", redirect_uri: "https://client.example.invalid/callback" },
    client: { client_id: "fixture" },
    createdAt: Date.parse(expiresAt) - 60_000,
    expiresAt: Date.parse(expiresAt),
    id,
    renderModelInputs: {},
  });
  // Tick time should not expire the world's unrelated, ordinary grant fixture.
  const due = "2000-01-01T00:00:00.000Z";
  await add(people.A, "challenge_fixture_due", due);
  await add(people.B, "challenge_fixture_fresh", LATER);
  const rows = () => readOwned(`SELECT id AS key, owner_subject_id AS subject, * FROM consent_challenges ORDER BY key`);
  const before = rows();
  assert.equal(before.find((row) => row.key === "challenge_fixture_fresh")?.status, "pending");
  assert.equal(await store.expireDue(Date.parse(due), 1), 1);
  const after = rows();
  assert.deepEqual(assertOwnedDelta(before, after, people.A.subject), ["challenge_fixture_due"]);
  assert.equal(after.find((row) => row.key === "challenge_fixture_due")?.status, "expired");
}));

test("device-silence sweep writes and reports only the silent device's owner and connection", { skip: SQLITE_ONLY }, () => withPeople(async ({ people }) => {
  const setHeartbeat = (person: Person, at: string) => getDb().prepare(
    "UPDATE device_source_instances SET last_heartbeat_at = ? WHERE source_instance_id = ? AND device_id = ?"
  ).run(at, person.collector.sourceInstanceId, person.collector.deviceId);
  assert.equal(setHeartbeat(people.A, OLD).changes, 1);
  assert.equal(setHeartbeat(people.B, NOW).changes, 1);
  const before = attentionRows();
  // Direct round has no notification dispatcher and makes no external delivery.
  const result = await createDeviceSilenceStage().run({ maxInstances: 1, nowIso: NOW });
  assert.equal(result.detected, 1);
  assert.equal(result.opened.length, 1);
  const opened = result.opened[0];
  assert.ok(opened);
  assert.equal(opened.ownerSubjectId, people.A.subject);
  assert.equal(opened.connectionId, people.A.collector.connectorInstanceId);
  const after = attentionRows();
  assert.deepEqual(assertOwnedDelta(before, after, people.A.subject), [opened.attentionId]);
  assert.equal(after.find((row) => row.key === opened.attentionId)?.connector_instance_id, opened.connectionId);
}));

test("dirty-search index sweep leaves the other person's same-connector index and queue rows intact", { skip: SQLITE_ONLY }, () => withPeople(async ({ people }) => {
  const db = getDb();
  const { A, B } = people;
  assert.equal(A.connectorId, B.connectorId);
  const lexical = (person: Person) => db.prepare(
    "SELECT record_key, field, text FROM lexical_search_index WHERE connector_instance_id = ? ORDER BY record_key, field, text"
  ).all(person.connectionId);
  const dirty = () => readOwned(`SELECT d.connector_instance_id || ':' || d.stream AS key, ci.owner_subject_id AS subject, d.*
    FROM search_index_dirty d LEFT JOIN connector_instances ci USING(connector_instance_id) ORDER BY key`);
  const baselineB = lexical(B);
  assert.ok(baselineB.length > 0, "the other person's index must be populated");
  db.transaction(() => markSearchIndexDirtySqlite(
    { connectorId: A.connectorId, connectorInstanceId: A.connectionId, stream: "messages" },
    "1999-01-01T00:00:00.000Z"
  )).immediate();
  const before = dirty();
  assert.equal(before.find((row) => row.key === `${A.connectionId}:messages`)?.dirty, 1);
  const result = await runSearchIndexDirtyReconcileRound({ maxDurationMs: 30_000, pageSize: 1 });
  assert.equal(result.attempted, 1);
  assert.equal(result.succeeded, 1);
  assert.deepEqual(assertOwnedDelta(before, dirty(), A.subject), [`${A.connectionId}:messages`]);
  assert.deepEqual(lexical(B), baselineB);
}));

function repairState(): OwnedRow[] {
  return [
    ...readOwned(`SELECT 'record:' || r.connector_instance_id || ':' || r.stream || ':' || r.record_key AS key,
        ci.owner_subject_id AS subject, r.*
      FROM records r LEFT JOIN connector_instances ci USING(connector_instance_id) ORDER BY key`),
    ...readOwned(`SELECT 'queue:' || p.connector_instance_id || ':' || p.stream AS key,
        ci.owner_subject_id AS subject, p.*
      FROM record_derived_repair_pending p LEFT JOIN connector_instances ci USING(connector_instance_id) ORDER BY key`),
  ];
}

test("SQLite derived-record repair works one connection and stream, and leaves the other person's same-connector records and queue row intact", { skip: SQLITE_ONLY }, () => withPeople(async ({ people }) => {
  const db = getDb();
  const system = systemScope("exercise the install-wide derived-record repair in a test");
  assert.equal(people.A.connectorId, people.B.connectorId);
  for (const [person, other] of [[people.A, people.B], [people.B, people.A]] as const) {
    // Both people's rows drift and both connections are queued: only the person under test has a turn in this round.
    db.prepare("UPDATE records SET semantic_time = 'drifted' WHERE stream = 'messages' AND connector_instance_id IN (?, ?)")
      .run(people.A.connectionId, people.B.connectionId);
    for (const queued of [person, other]) {
      markRecordDerivedRepairPendingSqlite(
        { connectorId: queued.connectorId, connectorInstanceId: queued.connectionId, stream: "messages" },
        OLD
      );
    }
    // Take the other person's queue row out of this round without touching it: it is serving a failure backoff.
    db.prepare("UPDATE record_derived_repair_pending SET next_attempt_at = ? WHERE connector_instance_id = ?")
      .run("2999-01-01T00:00:00.000Z", other.connectionId);
    const before = repairState();
    const result = await runRecordDerivedRepairRound(system, { connectorId: person.connectorId });
    assert.deepEqual(result, { attempted: 1, completed: 1, failed: 0, incomplete: false });
    const after = repairState();
    const changed = assertOwnedDelta(before, after, person.subject);
    assert.ok(changed.includes(`queue:${person.connectionId}:messages`), "the person's own queue row is done");
    assert.ok(changed.some((key) => key.startsWith(`record:${person.connectionId}:messages:`)));
    assert.ok(changed.every((key) => key.includes(`:${person.connectionId}:`)));
    const stillDrifted = (connectionId: string) =>
      db.prepare("SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = ? AND stream = 'messages' AND semantic_time = 'drifted'")
        .get<{ n: number }>(connectionId)?.n;
    assert.equal(stillDrifted(person.connectionId), 0);
    assert.ok(Number(stillDrifted(other.connectionId)) > 0, "the other person's rows were repaired by this person's turn");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM record_derived_repair_pending WHERE connector_instance_id = ?").get<{ n: number }>(other.connectionId)?.n,
      1
    );
    db.prepare("DELETE FROM record_derived_repair_pending WHERE connector_instance_id = ?").run(other.connectionId);
  }
}));

// These are not person-authorized entry points. Keep the missing or unproven
// assertion visible rather than pretending that a no-op demonstrates separation.
// These rounds are system-wide by design, so they have no per-person case here:
// - search snapshot pruning has no person/connection column to attribute a TTL deletion (search-snapshot-maintenance.ts:8-13)
// - browser shell maintenance deliberately passes null for a system-wide retirement (connector-maintenance-sweep.ts:488)
// - run-history backfill selects a global event cursor, not a person-specific batch (stores/run-history-backfill-stage.ts:562-573)
// - expired People purge is a system-wide post-phase, not a connector round (server/index.ts:9634-9639)
