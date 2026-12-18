// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connector-wide teardown (`deleteAllRecordsForConnector`) under failure,
 * SQLite file and Postgres.
 *
 * The fixture is one connector with two connections, two lexical streams,
 * records with history, a blob shared by both connections (a content-addressed
 * cross-reference) plus blobs bound by one connection, lexical index rows, and
 * an untouched sibling connector. The teardown steps are named crash points
 * (server/crash-point.ts, `connector-teardown:*`).
 *
 * Failure modes, each followed by the production restart path:
 *  - a thrown error at every step boundary (first and last occurrence);
 *  - two failures in a row: the retry fails at a different, reachable step;
 *  - a process kill (SIGKILL through the crash harness) at every step boundary;
 *  - a kill, then a second kill during the retry.
 *
 * Restart path (what the server schedules after listen): the manifest
 * reconcile retry (`deleteAllRecordsForConnector`), the startup lexical
 * backfill (`lexicalIndexBackfillForManifest`), and the search-index dirty
 * sweep (`runSearchIndexDirtyReconcileRound`).
 *
 * Convergence is asserted against a control run (clean teardown + the same
 * restart path): no orphan blob, binding, lexical row or half-deleted record
 * remains; the sibling connector is unchanged; a second run is a no-op.
 *
 * Before the restart path, each connection and stream is either fully present
 * or fully gone for records, history and version counter (one transaction).
 *
 * Limits: process kill is not power loss (see records-ingest-kill-durability).
 * Semantic index teardown runs but the fixture has no embedding backend, so no
 * semantic rows exist to check.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "pg";

import { __setCrashPointHookForTest } from "../server/crash-point.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { createAlreadyAdmittedTestDatabaseChildAttachment } from "../server/postgres-test-database-guard.ts";
import {
  __setPendingTeardownChunkHookForTest,
  deleteAllRecordsForConnector,
  deleteConnectionRecordRowsSqlite,
  type DeleteAllRecordsProgress,
  enumerateConnectionStreams,
  ingestRecord,
  reconcileInstanceRecordIdentity,
  teardownConnectionSearchProjection,
} from "../server/records.ts";
import { lexicalIndexBackfillForManifest } from "../server/search.ts";
import { runSearchIndexDirtyReconcileRound } from "../server/search-index-reconcile.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { deleteSqliteRecordRejectionsForConnectionWithinTransaction } from "../server/stores/record-rejection-store.ts";
import {
  type FixtureIds,
  fixtureIds,
  manifestFor,
  readTeardownState,
  type Sql,
  seedTeardownFixture,
  type TeardownState,
} from "./fixtures/crash/teardown-fixture.ts";
import { spawnCrashChild } from "./helpers/crash-harness.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CHILD = join(import.meta.dirname, "fixtures/crash/teardown-child.ts");
const POSTGRES_URL = configuredPostgresTestUrl;
const PREFIX = "connector-teardown:";

interface ChildSpec {
  args: string[];
  env: Record<string, string>;
}

interface Backend {
  /** Reopen after a child process wrote to the same storage. */
  close: () => Promise<void>;
  /** Child specs for `count` children; Postgres mints capabilities, so call before seeding. */
  childSpecs: (tag: string, connectorId: string, count: number) => Promise<ChildSpec[]>;
  name: "postgres" | "sqlite";
  open: (tag: string) => Promise<void>;
  sql: Sql;
}

function bind(sql: string, params: unknown[]): [string, unknown[]] {
  const ordered: unknown[] = [];
  const text = sql.replace(/\$(\d+)/g, (_match, n: string) => {
    ordered.push(params[Number(n) - 1]);
    return "?";
  });
  return [text, ordered];
}

function sqliteBackend(dir: string): Backend {
  const pathFor = (tag: string) => join(dir, `${tag}.sqlite`);
  return {
    childSpecs: async (tag, connectorId, count) =>
      Array.from({ length: count }, () => ({
        args: ["sqlite", pathFor(tag), connectorId],
        env: {},
      })),
    close: async () => closeDb(),
    name: "sqlite",
    open: async (tag) => {
      initDb(pathFor(tag));
    },
    sql: {
      exec: async (sql, params = []) => {
        const [text, values] = bind(sql, params);
        getDb()
          .prepare(text)
          .run(...values);
      },
      rows: async (sql, params = []) => {
        const [text, values] = bind(sql, params);
        return getDb()
          .prepare(text)
          .all(...values) as Record<string, unknown>[];
      },
    },
  };
}

function postgresBackend(databaseUrl: string): Backend {
  return {
    childSpecs: async (_tag, connectorId, count) => {
      // One-use capabilities (60 s TTL), minted while `records` is empty.
      await postgresQuery("DELETE FROM records");
      const specs: ChildSpec[] = [];
      for (let n = 0; n < count; n += 1) {
        const attachment = await createAlreadyAdmittedTestDatabaseChildAttachment(databaseUrl);
        specs.push({
          args: ["postgres", "-", connectorId],
          env: { TEARDOWN_CHILD_ATTACHMENT: attachment },
        });
      }
      return specs;
    },
    close: async () => undefined,
    name: "postgres",
    open: async () => undefined,
    sql: {
      exec: async (sql, params = []) => {
        await postgresQuery(sql, params);
      },
      rows: async (sql, params = []) => (await postgresQuery(sql, params)).rows,
    },
  };
}

let tagCounter = 0;
function freshTag(): string {
  tagCounter += 1;
  return `${process.pid}x${tagCounter}`;
}

interface Scenario {
  ids: FixtureIds;
  seeded: TeardownState;
  specs: ChildSpec[];
  tag: string;
}

async function withScenario(
  backend: Backend,
  childCount: number,
  run: (scenario: Scenario) => Promise<void>
): Promise<void> {
  const tag = freshTag();
  const ids = fixtureIds(tag);
  const specs = await backend.childSpecs(tag, ids.connector, childCount);
  await backend.open(tag);
  try {
    await seedTeardownFixture(backend.sql, ids);
    const seeded = await readTeardownState(backend.sql, ids);
    await run({ ids, seeded, specs, tag });
  } finally {
    await backend.close();
  }
}

/** The restart path the server runs: reconcile retry, startup lexical backfill, dirty sweep. */
async function restartPath(ids: FixtureIds): Promise<{ deletedCount: number }> {
  const retry = await deleteAllRecordsForConnector(ids.connector);
  await lexicalIndexBackfillForManifest({
    manifest: manifestFor(ids.connector) as never,
  });
  await lexicalIndexBackfillForManifest({
    manifest: manifestFor(ids.sibling) as never,
  });
  await runSearchIndexDirtyReconcileRound();
  return { deletedCount: retry.deletedCount };
}

/** Run the teardown with an exception thrown at the `nth` hit of `point`. Returns the error, if any. */
async function throwingAttempt(
  ids: FixtureIds,
  point: string,
  nth: number,
  instanceIds?: ReadonlySet<string>
): Promise<string | null> {
  let hits = 0;
  __setCrashPointHookForTest((name) => {
    if (name === `${PREFIX}${point}` && ++hits === nth) throw new Error(`injected failure at ${point}#${nth}`);
  });
  try {
    await deleteAllRecordsForConnector(ids.connector, instanceIds);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    __setCrashPointHookForTest(null);
  }
}

/** Kill a child running the teardown at the `nth` hit of `point`. */
async function killAttempt(spec: ChildSpec, point: string, nth: number): Promise<void> {
  const name = `${PREFIX}${point}`;
  const child = spawnCrashChild(CHILD, {
    args: spec.args,
    env: spec.env,
    points: [name],
  });
  for (let hit = 1; hit < nth; hit += 1) {
    await child.parked(name);
    child.resume();
  }
  await child.parked(name);
  const exit = await child.kill();
  assert.equal(exit.signal, "SIGKILL", `child must die by SIGKILL at ${point}#${nth}`);
}

/** Step names and counts in a clean teardown, or its retry after a named failure. */
async function recordSteps(backend: Backend, firstFailure?: string): Promise<Map<string, number>> {
  const steps = new Map<string, number>();
  await withScenario(backend, 0, async ({ ids }) => {
    if (firstFailure !== undefined) {
      assert.equal(
        await throwingAttempt(ids, firstFailure, 1),
        `injected failure at ${firstFailure}#1`,
        `${backend.name}: first selected hook must throw before discovering retry steps`
      );
    }
    __setCrashPointHookForTest((name) => {
      if (name.startsWith(PREFIX))
        steps.set(name.slice(PREFIX.length), (steps.get(name.slice(PREFIX.length)) ?? 0) + 1);
    });
    try {
      await deleteAllRecordsForConnector(ids.connector);
    } finally {
      __setCrashPointHookForTest(null);
    }
  });
  return steps;
}

/**
 * Control: a clean teardown followed by the restart path. The clean teardown
 * must already leave nothing behind on its own: the restart path (startup
 * backfill) would otherwise hide a missing teardown step.
 */
async function controlFinalState(backend: Backend): Promise<TeardownState> {
  let finalState: TeardownState | undefined;
  await withScenario(backend, 0, async ({ ids, seeded }) => {
    await deleteAllRecordsForConnector(ids.connector);
    const direct = await readTeardownState(backend.sql, ids);
    for (const [pair, now] of Object.entries(direct.pairs)) {
      if (pair === "S/items") continue;
      assert.deepEqual(
        {
          bindings: now.bindings,
          changes: now.changes,
          counter: now.counter,
          lexical: now.lexical,
          records: now.records,
        },
        { ...GONE, lexical: 0 },
        `${backend.name} clean teardown left rows behind in ${pair}`
      );
    }
    assert.deepEqual(direct.pairs["S/items"], seeded.pairs["S/items"]);
    await restartPath(ids);
    finalState = await readTeardownState(backend.sql, ids);
  });
  assert.ok(finalState);
  return finalState;
}

const GONE = { bindings: 0, changes: 0, counter: 0, records: 0 } as const;

/** Before the restart path: no half-deleted pair, and the sibling is untouched. */
function assertNoHalfDeletedPair(label: string, state: TeardownState, seeded: TeardownState): void {
  for (const [pair, now] of Object.entries(state.pairs)) {
    const before = seeded.pairs[pair];
    assert.ok(before, `${label}: unknown pair ${pair}`);
    const present = {
      changes: before.changes,
      counter: before.counter,
      records: before.records,
    };
    const atoms = {
      changes: now.changes,
      counter: now.counter,
      records: now.records,
    };
    const isPresent = JSON.stringify(atoms) === JSON.stringify(present);
    const isGone = atoms.records === 0 && atoms.changes === 0 && atoms.counter === 0;
    assert.ok(isPresent || isGone, `${label}: ${pair} is half deleted: ${JSON.stringify(atoms)}`);
  }
  assert.deepEqual(state.pairs["S/items"], seeded.pairs["S/items"], `${label}: sibling connector changed`);
  assert.equal(state.blobs.sibling, true, `${label}: sibling blob removed`);
}

function assertConverged(label: string, state: TeardownState, control: TeardownState, seeded: TeardownState): void {
  assert.deepEqual(state, control, `${label}: state must equal the control run`);
  for (const [pair, now] of Object.entries(state.pairs)) {
    if (pair === "S/items") continue;
    assert.deepEqual(
      {
        bindings: now.bindings,
        changes: now.changes,
        counter: now.counter,
        lexical: now.lexical,
        records: now.records,
      },
      { ...GONE, lexical: 0 },
      `${label}: ${pair} left rows behind`
    );
  }
  for (const role of ["shared", "onlyA", "onlyB"] as const) {
    assert.equal(state.blobs[role], false, `${label}: orphan blob ${role}`);
  }
  assert.deepEqual(state.pairs["S/items"], seeded.pairs["S/items"], `${label}: sibling connector changed`);
  assert.equal(state.blobs.sibling, true, `${label}: sibling blob removed`);
}

async function assertSecondRunIsNoop(backend: Backend, scenario: Scenario, label: string): Promise<void> {
  const before = await readTeardownState(backend.sql, scenario.ids);
  const again = await restartPath(scenario.ids);
  assert.equal(again.deletedCount, 0, `${label}: a second teardown must delete nothing`);
  assert.deepEqual(
    await readTeardownState(backend.sql, scenario.ids),
    before,
    `${label}: a second run must change nothing`
  );
}

function occurrences(steps: Map<string, number>): { nth: number; point: string }[] {
  const out: { nth: number; point: string }[] = [];
  for (const [point, count] of steps) {
    out.push({ nth: 1, point });
    if (count > 1) out.push({ nth: count, point });
  }
  return out;
}

type Phase = "kill" | "kill-twice" | "throw" | "throw-twice";

async function runMatrix(backend: Backend, phase: Phase): Promise<void> {
  const steps = await recordSteps(backend);
  assert.ok(steps.size >= 6, `expected the teardown to pass its named steps, saw ${[...steps.keys()].join(",")}`);
  const control = await controlFinalState(backend);
  const firstHits = [...steps.keys()];

  // 1. A thrown error at every step boundary, then the restart path.
  for (const { point, nth } of phase === "throw" ? occurrences(steps) : []) {
    const label = `${backend.name} throw at ${point}#${nth}`;
    await withScenario(backend, 0, async (scenario) => {
      const failure = await throwingAttempt(scenario.ids, point, nth);
      assert.ok(failure, `${label}: the injected failure must surface`);
      assertNoHalfDeletedPair(label, await readTeardownState(backend.sql, scenario.ids), scenario.seeded);
      await restartPath(scenario.ids);
      assertConverged(label, await readTeardownState(backend.sql, scenario.ids), control, scenario.seeded);
      await assertSecondRunIsNoop(backend, scenario, label);
    });
  }

  // 2. Discover reachable retry steps: the first failure may have finished all deletion.
  for (const first of phase === "throw-twice" ? firstHits : []) {
    // biome-ignore lint/performance/noAwaitInLoops: Discover each retry on a fresh fixture after its first failure.
    const retrySteps = await recordSteps(backend, first);
    for (const second of retrySteps.keys()) {
      if (first === second) continue;
      const label = `${backend.name} throw at ${first}, retry throws at ${second}`;
      await withScenario(backend, 0, async (scenario) => {
        assert.equal(
          await throwingAttempt(scenario.ids, first, 1),
          `injected failure at ${first}#1`,
          `${label}: first selected hook must throw`
        );
        assert.equal(
          await throwingAttempt(scenario.ids, second, 1),
          `injected failure at ${second}#1`,
          `${label}: second selected hook must throw`
        );
        assertNoHalfDeletedPair(label, await readTeardownState(backend.sql, scenario.ids), scenario.seeded);
        await restartPath(scenario.ids);
        assertConverged(label, await readTeardownState(backend.sql, scenario.ids), control, scenario.seeded);
      });
    }
  }

  // 3. A process kill at every step boundary, then the restart path.
  for (const { point, nth } of phase === "kill" ? occurrences(steps) : []) {
    const label = `${backend.name} kill at ${point}#${nth}`;
    await withScenario(backend, 1, async (scenario) => {
      await backend.close();
      await killAttempt(scenario.specs[0] as ChildSpec, point, nth);
      await backend.open(scenario.tag);
      assertNoHalfDeletedPair(label, await readTeardownState(backend.sql, scenario.ids), scenario.seeded);
      await restartPath(scenario.ids);
      assertConverged(label, await readTeardownState(backend.sql, scenario.ids), control, scenario.seeded);
      await assertSecondRunIsNoop(backend, scenario, label);
    });
  }

  // 4. A kill, then a second kill during the retry.
  for (const [first, second] of phase === "kill-twice" ? killRetryPairs(steps) : []) {
    const label = `${backend.name} kill at ${first.point}#${first.nth}, retry killed at ${second.point}#${second.nth}`;
    await withScenario(backend, 2, async (scenario) => {
      await backend.close();
      await killAttempt(scenario.specs[0] as ChildSpec, first.point, first.nth);
      await killAttempt(scenario.specs[1] as ChildSpec, second.point, second.nth);
      await backend.open(scenario.tag);
      assertNoHalfDeletedPair(label, await readTeardownState(backend.sql, scenario.ids), scenario.seeded);
      await restartPath(scenario.ids);
      assertConverged(label, await readTeardownState(backend.sql, scenario.ids), control, scenario.seeded);
    });
  }
}

/** Kill pairs whose second step the retry still reaches. */
function killRetryPairs(
  steps: Map<string, number>
): [{ nth: number; point: string }, { nth: number; point: string }][] {
  const has = (point: string) => steps.has(point);
  const pairs: [{ nth: number; point: string }, { nth: number; point: string }][] = [];
  // First instance rolled back (kill before commit): the retry redoes it fully.
  if (has("before-commit") && has("after-lexical-delete")) {
    pairs.push([
      { nth: 1, point: "before-commit" },
      { nth: 1, point: "after-lexical-delete" },
    ]);
  }
  // First instance done, second not started: the retry starts at the second.
  if (has("after-instances") && has("before-commit")) {
    pairs.push([
      { nth: 1, point: "after-durable-delete" },
      { nth: 1, point: "before-commit" },
    ]);
  }
  return pairs;
}

/** Test admission needs an empty `records` table; earlier tests in this file left rows. */
async function emptyRecordsForAdmission(databaseUrl: string): Promise<void> {
  const admin = new Client({ connectionString: databaseUrl });
  await admin.connect();
  try {
    await admin.query("DELETE FROM records");
  } catch {
    // First test of the file: the schema does not exist yet.
  } finally {
    await admin.end();
  }
}

const PHASES: [Phase, string][] = [
  ["throw", "a thrown error at each step"],
  ["throw-twice", "a thrown error, then a different thrown error in the retry"],
  ["kill", "a process kill at each step"],
  ["kill-twice", "a kill, then a second kill in the retry"],
];

for (const [phase, title] of PHASES) {
  test(`[sqlite] connector-wide teardown converges after ${title}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-matrix-"));
    try {
      await runMatrix(sqliteBackend(dir), phase);
    } finally {
      closeDb();
      rmSync(dir, { force: true, recursive: true });
    }
  });
}

if (POSTGRES_URL) {
  for (const [phase, title] of PHASES) {
    test(`[postgres] connector-wide teardown converges after ${title}`, async () => {
      await emptyRecordsForAdmission(POSTGRES_URL);
      initDb(":memory:");
      await initPostgresStorage({
        backend: "postgres",
        databaseUrl: POSTGRES_URL,
      });
      try {
        await runMatrix(postgresBackend(POSTGRES_URL), phase);
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    });
  }
}

async function assertSharedBlobReclaimedAfterFailedTeardown(backend: Backend): Promise<void> {
  await withScenario(backend, 0, async ({ ids, seeded }) => {
    const a = new Set([ids.instanceA]);
    const b = new Set([ids.instanceB]);
    assert.equal(seeded.pairs["A/items"]?.bindings, 1, "A borrows a binding to the first upload");
    assert.equal(seeded.pairs["B/items"]?.bindings, 2, "B is the first uploader and has its own binding");
    // SQLite removes the records and bindings together. PostgreSQL commits the
    // items record tail before starting the separate blob-binding transaction.
    const failurePoint = backend.name === "postgres" ? "after-durable-delete" : "before-durable-delete";
    assert.equal(await throwingAttempt(ids, failurePoint, 1, a), `injected failure at ${failurePoint}#1`);
    if (backend.name === "postgres") {
      const original = seeded.pairs["A/items"];
      assert.ok(original && original.records > 0 && original.changes > 0 && original.counter > 0);
      const interrupted = await readTeardownState(backend.sql, ids);
      const item = interrupted.pairs["A/items"];
      assert.ok(item);
      assert.deepEqual(
        { records: item.records, changes: item.changes, counter: item.counter, bindings: item.bindings },
        { records: 0, changes: 0, counter: 0, bindings: 1 },
        "the retry must rediscover A/items through the surviving blob binding alone"
      );
    }
    await deleteAllRecordsForConnector(ids.connector, b);
    const beforeRetry = await readTeardownState(backend.sql, ids);
    assert.equal(beforeRetry.pairs["A/items"]?.bindings, 1);
    assert.equal(beforeRetry.pairs["B/items"]?.bindings, 0);
    assert.equal(beforeRetry.blobs.shared, true, "A still has its binding after B is gone");
    assert.equal(beforeRetry.blobs.onlyB, false);

    await deleteAllRecordsForConnector(ids.connector, a);
    const afterRetry = await readTeardownState(backend.sql, ids);
    assert.equal(afterRetry.pairs["A/items"]?.bindings, 0);
    assert.equal(afterRetry.blobs.shared, false, "the last binding removed by retry must reclaim the shared blob");
    assert.equal(afterRetry.blobs.onlyA, false);
    assert.equal(afterRetry.blobs.sibling, true, "a sibling connector's blob must remain");
    assert.deepEqual(afterRetry.pairs["S/items"], seeded.pairs["S/items"], "the sibling must be unchanged");
    const again = await deleteAllRecordsForConnector(ids.connector, a);
    assert.equal(again.deletedCount, 0, "repeating the retry must delete nothing");
    assert.deepEqual(await readTeardownState(backend.sql, ids), afterRetry);
  });
}

test("[sqlite] reclaims a shared blob after the uploader is torn down before the failed connection retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-shared-blob-"));
  try {
    await assertSharedBlobReclaimedAfterFailedTeardown(sqliteBackend(dir));
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

if (POSTGRES_URL) {
  test("[postgres] reclaims a shared blob after the uploader is torn down before the failed connection retry", async () => {
    await emptyRecordsForAdmission(POSTGRES_URL);
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    try {
      await assertSharedBlobReclaimedAfterFailedTeardown(postgresBackend(POSTGRES_URL));
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
}

/** The real SQLite owner-delete store; use the same record/derived callbacks as index.ts. */
function deleteOwnedSqliteConnection(instanceId: string, ownerSubjectId: string) {
  return createSqliteConnectorInstanceStore().deleteConnection(instanceId, {
    ownerSubjectId,
    purge: {
      deleteRecordRejectionsPostgres: async () => assert.fail("SQLite teardown entered PostgreSQL"),
      deleteRecordRejectionsSqlite: (connectorInstanceId, owner) =>
        deleteSqliteRecordRejectionsForConnectionWithinTransaction({ connectorInstanceId, ownerSubjectId: owner }),
      deleteRecordRowsPostgres: async () => assert.fail("SQLite teardown entered PostgreSQL"),
      deleteRecordRowsSqlite: deleteConnectionRecordRowsSqlite,
      enumerateStreams: enumerateConnectionStreams,
      teardownProjection: teardownConnectionSearchProjection,
    },
  });
}

const BULK_DETACHED_BLOBS = 501;
const OTHER_OWNER = "owner_bulk_reclaim_other";

/**
 * A/items starts with 502 bindings: one shared across two owners plus 501
 * target-only references to blobs first uploaded by B. Neither the upload
 * namespace nor the person names these target-only blob rows.
 */
function seedBulkDetachedBlobs(ids: FixtureIds) {
  const db = getDb();
  const prefix = `bulk_${ids.blobs.shared}_`;
  const bulkPrefix = `${prefix}target-only_`;
  const insertBlob = db.prepare(
    `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256, data)
     VALUES(?, ?, ?, 'items', ?, 'application/octet-stream', ?, ?, ?)`
  );
  const insertBinding = db.prepare(
    `INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key, json_path)
     VALUES(?, ?, ?, 'items', ?, '@record')`
  );
  const upload = (recordKey: string, connectorId: string, instanceId: string) => {
    const payload = Buffer.from(recordKey);
    const digest = createHash("sha256").update(payload).digest("hex");
    const blobId = `blob_sha256_${digest}`;
    insertBlob.run(blobId, connectorId, instanceId, recordKey, payload.length, digest, payload);
    return blobId;
  };
  return db.transaction(() => {
    db.prepare("UPDATE connector_instances SET owner_subject_id = ? WHERE connector_instance_id = ?")
      .run(OTHER_OWNER, ids.instanceB);
    for (let i = 0; i < BULK_DETACHED_BLOBS; i += 1) {
      const recordKey = `${bulkPrefix}${i}`;
      const blobId = upload(recordKey, ids.connector, ids.instanceB);
      insertBinding.run(blobId, ids.connector, ids.instanceA, recordKey);
    }
    const unrelated = upload(`${prefix}unrelated-orphan`, ids.sibling, ids.instanceS);
    const scopedOrphan = upload(`${prefix}scoped-orphan`, ids.connector, ids.instanceA);
    return { bulkPrefix, scopedOrphan, unrelated };
  })();
}

for (const mode of ["connector-wide teardown", "owner connection deletion"] as const) {
  test(`[sqlite] ${mode} reclaims a second binding batch and rolls it all back on failure`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-bulk-blobs-"));
    try {
      await withScenario(sqliteBackend(dir), 0, async ({ ids }) => {
        const db = getDb();
        const { bulkPrefix, scopedOrphan, unrelated } = seedBulkDetachedBlobs(ids);
        const countBulk = () =>
          db.prepare("SELECT COUNT(*) AS n FROM blobs WHERE substr(record_key, 1, length(?)) = ?")
            .get<{ n: number }>(bulkPrefix, bulkPrefix)?.n;
        const streamBindings = () =>
          db.prepare("SELECT COUNT(*) AS n FROM blob_bindings WHERE connector_instance_id = ? AND stream = 'items'")
            .get<{ n: number }>(ids.instanceA)?.n;
        const blobExists = (id: string) => Boolean(db.prepare("SELECT 1 FROM blobs WHERE blob_id = ?").get(id));
        const remove = (id: string, owner: string) =>
          mode === "owner connection deletion"
            ? deleteOwnedSqliteConnection(id, owner)
            : deleteAllRecordsForConnector(ids.connector, new Set([id]));

        assert.equal(countBulk(), BULK_DETACHED_BLOBS);
        assert.equal(streamBindings(), BULK_DETACHED_BLOBS + 1);
        if (mode === "owner connection deletion") {
          await assert.rejects(remove(ids.instanceA, OTHER_OWNER), { code: "connector_instance_not_found" });
          assert.equal(streamBindings(), BULK_DETACHED_BLOBS + 1, "a foreign owner cannot detach a binding");
        }

        // On the first batch some A/items bindings remain. Fail only after the
        // next detach exhausted that stream and an earlier reclaim deleted bytes.
        db.exec("CREATE TEMP TABLE bulk_reclaim_fault (instance_id TEXT NOT NULL, prefix TEXT NOT NULL)");
        db.prepare("INSERT INTO bulk_reclaim_fault VALUES (?, ?)").run(ids.instanceA, bulkPrefix);
        db.exec(`
          CREATE TEMP TRIGGER fail_second_bulk_reclaim BEFORE DELETE ON blobs
          WHEN EXISTS (
            SELECT 1 FROM bulk_reclaim_fault AS f
             WHERE substr(OLD.record_key, 1, length(f.prefix)) = f.prefix
               AND NOT EXISTS (
                 SELECT 1 FROM blob_bindings
                  WHERE connector_instance_id = f.instance_id AND stream = 'items'
               )
               AND (${BULK_DETACHED_BLOBS}) > (
                 SELECT COUNT(*) FROM blobs WHERE substr(record_key, 1, length(f.prefix)) = f.prefix
               )
          )
          BEGIN SELECT RAISE(ABORT, 'synthetic later reclaim batch failure'); END
        `);
        try {
          await assert.rejects(remove(ids.instanceA, "owner_local"), /synthetic later reclaim batch failure/u);
        } finally {
          db.exec("DROP TRIGGER fail_second_bulk_reclaim");
          db.exec("DROP TABLE bulk_reclaim_fault");
        }
        assert.equal(countBulk(), BULK_DETACHED_BLOBS, "both batches of blob content roll back");
        assert.equal(streamBindings(), BULK_DETACHED_BLOBS + 1, "the binding deletes roll back with the bytes");
        assert.ok(blobExists(ids.blobs.shared));
        assert.ok(blobExists(scopedOrphan));
        assert.ok(blobExists(unrelated));
        assert.ok(db.prepare("SELECT 1 FROM connector_instances WHERE connector_instance_id = ?").get(ids.instanceA));

        await remove(ids.instanceA, "owner_local");
        assert.equal(countBulk(), 0, "the first and second batches reclaim all target-only bytes");
        assert.equal(streamBindings(), 0);
        assert.ok(blobExists(ids.blobs.shared), "the other person's live binding keeps the shared bytes");
        assert.ok(!blobExists(scopedOrphan), "the pre-existing scoped-orphan cleanup still runs");
        assert.ok(blobExists(unrelated), "an unrelated existing orphan is not swept");
        assert.equal(
          db.prepare("SELECT COUNT(*) AS n FROM blob_bindings WHERE blob_id = ? AND connector_instance_id = ?")
            .get<{ n: number }>(ids.blobs.shared, ids.instanceB)?.n,
          1
        );

        await remove(ids.instanceB, OTHER_OWNER);
        assert.ok(!blobExists(ids.blobs.shared), "the last unlink reclaims the shared blob");
        assert.ok(blobExists(unrelated));
      });
    } finally {
      closeDb();
      rmSync(dir, { force: true, recursive: true });
    }
  });
}

// After the durable delete committed, the pair has no records or history left, but its
// search projection rows remain. Teardown discovery also enumerates projection-only
// streams, so the reconcile retry itself removes them; the startup backfill stays a no-op.
test("[sqlite] index rows left by a failure after the durable delete are removed by the reconcile retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-index-"));
  try {
    const backend = sqliteBackend(dir);
    await withScenario(backend, 0, async ({ ids, seeded }) => {
      const seededDeletedCount = Object.entries(seeded.pairs)
        .filter(([pair]) => pair.startsWith("A/") || pair.startsWith("B/"))
        .reduce((total, [, pair]) => total + pair.records, 0);
      assert.ok(seededDeletedCount > 0, "fixture seeds records for both connections");
      assert.ok(await throwingAttempt(ids, "after-durable-delete", 1));
      const retry = await deleteAllRecordsForConnector(ids.connector);
      const afterRetry = await readTeardownState(backend.sql, ids);
      assert.equal(
        retry.deletedCount,
        seededDeletedCount,
        "the retry banks the crashed attempt's marker count plus its own deletes"
      );
      const again = await deleteAllRecordsForConnector(ids.connector);
      assert.equal(again.deletedCount, 0, "the banked marker count is reported exactly once");
      assert.equal(
        afterRetry.pairs["A/items"]?.lexical ?? 0,
        0,
        "the reconcile retry reaches the projection-only lexical rows"
      );
      assert.equal(afterRetry.pairs["A/notes"]?.lexical ?? 0, 0);
      await lexicalIndexBackfillForManifest({
        manifest: manifestFor(ids.connector) as never,
      });
      const afterBackfill = await readTeardownState(backend.sql, ids);
      assert.equal(afterBackfill.pairs["A/items"]?.lexical, 0, "the startup backfill leaves them gone");
      assert.equal(afterBackfill.pairs["A/notes"]?.lexical, 0);
    });
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
test("[sqlite] a malformed pending-teardown marker alone surfaces its instance and is cleared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-malformed-marker-"));
  try {
    const backend = sqliteBackend(dir);
    await withScenario(backend, 0, async ({ ids }) => {
      await deleteAllRecordsForConnector(ids.connector);
      await backend.sql.exec(
        "UPDATE connector_instances SET record_identity_pending_teardown = $1 WHERE connector_instance_id = $2",
        ["not-json", ids.instanceA]
      );
      await deleteAllRecordsForConnector(ids.connector);
      const rows = await backend.sql.rows(
        "SELECT record_identity_pending_teardown AS marker FROM connector_instances WHERE connector_instance_id = $1",
        [ids.instanceA]
      );
      assert.equal(rows[0]?.marker ?? null, null, "the malformed marker is cleared, not left deferring publish");
    });
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
test("[sqlite] a malformed scope_key semantic orphan is purged by instance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-malformed-scope-"));
  try {
    const backend = sqliteBackend(dir);
    await withScenario(backend, 0, async ({ ids }) => {
      await deleteAllRecordsForConnector(ids.connector);
      await backend.sql.exec(
        `INSERT INTO semantic_search_blob(connector_id, connector_instance_id, scope_key, record_key, embedding)
         VALUES($1, $2, $3, $4, $5)`,
        [ids.connector, ids.instanceA, "not-json", "orphan", "[]"]
      );
      await deleteAllRecordsForConnector(ids.connector);
      const rows = await backend.sql.rows(
        "SELECT COUNT(*) AS n FROM semantic_search_blob WHERE connector_instance_id = $1 AND scope_key = $2",
        [ids.instanceA, "not-json"]
      );
      assert.equal(Number(rows[0]?.n ?? 0), 0, "the malformed scope_key orphan does not survive teardown");
    });
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

// --- PR #1942 final-review regressions (P1 + P2s) ---
// Each test names what removing its fix does.

/** Seed malformed-shape semantic blob orphans for instance A. */
async function seedMalformedScopeBlobs(backend: Backend, ids: FixtureIds): Promise<void> {
  for (const [scopeKey, recordKey] of [
    ['["items"]', "orphan-single"],
    ['["items",123]', "orphan-numeric-field"],
    ['["items","subject","extra"]', "orphan-extra"],
  ] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: stable seed order.
    await backend.sql.exec(
      `INSERT INTO semantic_search_blob(connector_id, connector_instance_id, scope_key, record_key, embedding)
       VALUES($1, $2, $3, $4, $5)`,
      [ids.connector, ids.instanceA, scopeKey, recordKey, "[0,0,0]"]
    );
  }
}

async function malformedScopeBlobCount(backend: Backend, ids: FixtureIds): Promise<number> {
  const rows = await backend.sql.rows(
    "SELECT COUNT(*) AS n FROM semantic_search_blob WHERE connector_instance_id = $1 AND record_key LIKE 'orphan-%'",
    [ids.instanceA]
  );
  return Number(rows[0]?.n ?? 0);
}

async function assertMalformedScopeShapesPurged(backend: Backend): Promise<void> {
  await withScenario(backend, 0, async ({ ids }) => {
    await deleteAllRecordsForConnector(ids.connector);
    await seedMalformedScopeBlobs(backend, ids);
    await deleteAllRecordsForConnector(ids.connector);
    assert.equal(
      await malformedScopeBlobCount(backend, ids),
      0,
      "scope_key shapes outside the stream-delete range are purged, not classified as a valid stream"
    );
  });
}

// Removing the streamFromScopeKey shape check classifies ["items"] and
// ["items",123] as stream "items"; the ["items", prefix delete never
// matches them and the malformed purge skips them, so they survive.
test("[sqlite] malformed scope_key shapes outside the delete range are purged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-scope-shapes-"));
  try {
    await assertMalformedScopeShapesPurged(sqliteBackend(dir));
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

async function assertGenerationTeardownPurgesMalformedScopes(backend: Backend): Promise<void> {
  await withScenario(backend, 0, async ({ ids }) => {
    await deleteAllRecordsForConnector(ids.connector);
    await seedMalformedScopeBlobs(backend, ids);
    const generationRows = await backend.sql.rows(
      "SELECT record_identity_generation AS g FROM connector_instances WHERE connector_instance_id = $1",
      [ids.instanceA]
    );
    const generation = Number(generationRows[0]?.g ?? 0);
    // A generation advance runs the per-instance teardown with no
    // connector-wide teardown in between.
    await reconcileInstanceRecordIdentity(ids.connector, ids.instanceA, generation + 1);
    assert.equal(
      await malformedScopeBlobCount(backend, ids),
      0,
      "the generation teardown path also purges malformed scope_key orphans"
    );
  });
}

// Removing the generation-path purge leaves the malformed scope rows
// behind: the stream-prefix deletes can never match them.
test("[sqlite] a generation teardown purges malformed scope_key orphans", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-malformed-generation-"));
  try {
    await assertGenerationTeardownPurgesMalformedScopes(sqliteBackend(dir));
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

// Removing the bank-after-chunks move banks instance A's marker count
// into the first caller's progress before the stale fence is found, and
// the retry reports the same count again: the total doubles.
test("[sqlite] a stale fence mid-chunk does not double-count the marker total", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-stale-count-"));
  try {
    const backend = sqliteBackend(dir);
    await withScenario(backend, 0, async ({ ids, seeded }) => {
      const seededA = (seeded.pairs["A/items"]?.records ?? 0) + (seeded.pairs["A/notes"]?.records ?? 0);
      assert.ok(seededA > 0, "fixture seeds records for instance A");
      const progress: DeleteAllRecordsProgress = { deletedCount: 0, streams: [] };
      let replaced = false;
      __setPendingTeardownChunkHookForTest((chunk) => {
        if (replaced || chunk.connectorInstanceId !== ids.instanceA) return;
        replaced = true;
        // A newer owner replaces the marker mid-chunk (same banked
        // count, different exact marker), so the next chunk's fence is
        // stale and this caller must report 0 for the instance.
        const row = getDb()
          .prepare("SELECT record_identity_pending_teardown AS m FROM connector_instances WHERE connector_instance_id = ?")
          .get(ids.instanceA) as { m: string };
        const marker = JSON.parse(row.m) as { streams: string[]; deletedCount: number };
        getDb()
          .prepare("UPDATE connector_instances SET record_identity_pending_teardown = ? WHERE connector_instance_id = ?")
          .run(
            JSON.stringify({ streams: [...marker.streams, "items"], deletedCount: marker.deletedCount }),
            ids.instanceA
          );
      });
      try {
        await deleteAllRecordsForConnector(ids.connector, new Set([ids.instanceA]), progress);
      } finally {
        __setPendingTeardownChunkHookForTest(null);
      }
      assert.ok(replaced, "the chunk hook replaced the marker mid-teardown");
      assert.equal(progress.deletedCount, 0, "the stale caller reports 0; the newer owner reports the count");
      const retry = await deleteAllRecordsForConnector(ids.connector, new Set([ids.instanceA]));
      assert.equal(retry.deletedCount, seededA, "the retry reports the banked marker count exactly once");
    });
  } finally {
    __setPendingTeardownChunkHookForTest(null);
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

// Removing the bankedMarkerCounts reset on retirement leaves instance
// A's first (larger) banked total in the shared progress, so the
// smaller second teardown contributes max(0, 1 - 3) = 0 and its delete
// is never reported.
test("[sqlite] reusing progress after retirement reports a smaller later teardown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-teardown-progress-reuse-"));
  try {
    const backend = sqliteBackend(dir);
    await withScenario(backend, 0, async ({ ids, seeded }) => {
      const seededA = (seeded.pairs["A/items"]?.records ?? 0) + (seeded.pairs["A/notes"]?.records ?? 0);
      assert.ok(seededA > 1, "fixture seeds more than one record for instance A");
      const progress: DeleteAllRecordsProgress = { deletedCount: 0, streams: [] };
      const first = await deleteAllRecordsForConnector(ids.connector, new Set([ids.instanceA]), progress);
      assert.equal(first.deletedCount, seededA);
      assert.equal(
        progress.bankedMarkerCounts?.[ids.instanceA],
        undefined,
        "the banked entry resets when the marker retires"
      );
      await ingestRecord(
        { connector_id: ids.connector, connector_instance_id: ids.instanceA },
        {
          data: { id: "k9", subject: "smaller second teardown" },
          emitted_at: "2026-10-18T00:00:00.000Z",
          key: "k9",
          stream: "items",
        },
        { deferIndexes: true }
      );
      const second = await deleteAllRecordsForConnector(ids.connector, new Set([ids.instanceA]), progress);
      assert.equal(second.deletedCount, seededA + 1, "the smaller later teardown still reports its delete");
    });
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

if (POSTGRES_URL) {
  // Removing the marker-in-durable-transaction merge commits the marker
  // before the durable deletes: the injected before-commit failure then
  // leaves a committed marker over undeleted records, which generation
  // reconcile's redo path would clear as if the delete had committed.
  test("[postgres] a failure before commit leaves no marker over undeleted records, and the retry deletes them", async () => {
    await emptyRecordsForAdmission(POSTGRES_URL);
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    try {
      const backend = postgresBackend(POSTGRES_URL);
      await withScenario(backend, 0, async ({ ids, seeded }) => {
        const seededA = (seeded.pairs["A/items"]?.records ?? 0) + (seeded.pairs["A/notes"]?.records ?? 0);
        assert.ok(seededA > 0, "fixture seeds records for instance A");
        assert.equal(
          await throwingAttempt(ids, "before-commit", 1, new Set([ids.instanceA])),
          "injected failure at before-commit#1"
        );
        const markerRows = await backend.sql.rows(
          "SELECT record_identity_pending_teardown AS marker FROM connector_instances WHERE connector_instance_id = $1",
          [ids.instanceA]
        );
        const recordRows = await backend.sql.rows(
          "SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = $1",
          [ids.instanceA]
        );
        assert.ok(
          (markerRows[0]?.marker ?? null) === null || Number(recordRows[0]?.n ?? 0) === 0,
          "a committed marker must always mean the durable delete committed"
        );
        const retry = await deleteAllRecordsForConnector(ids.connector, new Set([ids.instanceA]));
        assert.equal(retry.deletedCount, seededA, "the retry deletes and reports every seeded record");
        const after = await readTeardownState(backend.sql, ids);
        assert.equal(after.pairs["A/items"]?.records, 0);
        assert.equal(after.pairs["A/notes"]?.records, 0);
      });
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });

  test("[postgres] malformed scope_key shapes outside the delete range are purged", async () => {
    await emptyRecordsForAdmission(POSTGRES_URL);
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    try {
      await assertMalformedScopeShapesPurged(postgresBackend(POSTGRES_URL));
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });

  test("[postgres] a generation teardown purges malformed scope_key orphans", async () => {
    await emptyRecordsForAdmission(POSTGRES_URL);
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    try {
      await assertGenerationTeardownPurgesMalformedScopes(postgresBackend(POSTGRES_URL));
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });

}
