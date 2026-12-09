// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two people share one install. Person B's scope finds none of person A's manual import sets or sync history,
 * counts none of A's indexable text, and cannot change A's import sets. Both backends.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { iterateDynamicSqlAcknowledged } from "../lib/db.ts";
import { readSyncHistory } from "../lib/sync-history.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { type CountRow, sqliteCountIndexableTextValues } from "../server/search-index-counts.ts";
import {
  claimManualImportSet,
  findManualImportSet,
  getManualImportSetForRunFor,
  markManualImportSetCleaned,
  markManualImportSetReady,
  prepareManualImportRun,
  releaseManualImportSet,
  releaseRetryableImportSets,
  undoManualImportRun,
} from "../server/stores/manual-import-set-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const CONNECTOR = "test.connector";
const A = personScopeFromCheckedSubject("person_a", "owner_session");
const B = personScopeFromCheckedSubject("person_b", "owner_session");

async function exec(sql: string, params: unknown[] = []): Promise<void> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    await postgresQuery(
      sql.replace(/\?/gu, () => `$${++index}`),
      params
    );
    return;
  }
  getDb()
    .prepare(sql)
    .run(...(params as never[]));
}

async function rows<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    return (
      await postgresQuery<T>(
        sql.replace(/\?/gu, () => `$${++index}`),
        params
      )
    ).rows;
  }
  return getDb()
    .prepare(sql)
    .all(...(params as never[])) as T[];
}

async function addConnection(id: string, owner: string): Promise<void> {
  await exec(`INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING`, [
    CONNECTOR,
    JSON.stringify({ connector_id: CONNECTOR, streams: [{ consent_time_field: "when", name: "messages" }] }),
  ]);
  await exec(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind,
       source_binding_key, created_at, updated_at)
     VALUES(?, ?, ?, 'Test', 'account', ?, '2026-01-01', '2026-01-01')`,
    [id, owner, CONNECTOR, `binding-${id}`]
  );
}

async function setState(id: string): Promise<{ cleaned: unknown; released: unknown; run_id: unknown }> {
  const [row] = await rows<{ cleaned: unknown; released: unknown; run_id: unknown }>(
    "SELECT released, cleaned, run_id FROM manual_import_sets WHERE set_id = ?",
    [id]
  );
  assert.ok(row);
  return { cleaned: Number(row.cleaned), released: Number(row.released), run_id: row.run_id };
}

eachBackend("person B cannot find or change person A's manual import sets", async () => {
  await addConnection("cin_a", "person_a");
  await addConnection("cin_b", "person_b");
  const identity = { connectorId: CONNECTOR, hash: "set-one", targetConnectionId: "cin_a" };
  const id = await claimManualImportSet(A, identity);
  assert.ok(id);

  assert.equal((await findManualImportSet(A, identity))?.set_id, id);
  assert.equal(await findManualImportSet(B, identity), null, "B does not find A's set");

  assert.equal(await markManualImportSetReady(B, id, "cin_a"), false, "B cannot make A's set ready");
  assert.equal(await markManualImportSetReady(A, id, "cin_a"), true);

  assert.equal(await prepareManualImportRun(B, { connectionId: "cin_a", setId: id }), null, "B cannot start A's import");
  assert.equal((await setState(id)).run_id, null);
  const run = await prepareManualImportRun(A, { connectionId: "cin_a", setId: id });
  assert.ok(run?.start);

  await undoManualImportRun(B, "cin_a", run.runId);
  assert.equal((await setState(id)).run_id, run.runId, "B cannot undo A's run");
  await undoManualImportRun(A, "cin_a", run.runId);
  assert.equal((await setState(id)).run_id, null);

  assert.equal(await releaseManualImportSet(B, id), false, "B cannot release A's set");
  assert.equal((await setState(id)).released, 0);
  assert.equal(await releaseManualImportSet(A, id), true);

  await markManualImportSetCleaned(B, id);
  assert.equal((await setState(id)).cleaned, 0, "B cannot mark A's set cleaned");
  await markManualImportSetCleaned(A, id);
  assert.equal((await setState(id)).cleaned, 1);

  const retryable = await claimManualImportSet(A, { ...identity, hash: "set-two" });
  assert.ok(retryable);
  const later = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
  assert.equal(
    (await releaseRetryableImportSets(B, { ...identity, hash: "set-two" }, later)).length,
    0,
    "B releases none of A's expired sets"
  );
  assert.equal((await setState(retryable)).released, 0);
  assert.deepEqual(
    (await releaseRetryableImportSets(A, { ...identity, hash: "set-two" }, later)).map((row) => row.set_id),
    [retryable]
  );
  assert.equal((await setState(retryable)).released, 1);
  // A's set is now released and not yet cleaned: the very rows the lookup returns. B still gets none of them.
  assert.deepEqual(
    await releaseRetryableImportSets(B, { ...identity, hash: "set-two" }, later),
    [],
    "B is handed none of A's released, uncleaned sets"
  );
  assert.equal((await setState(retryable)).cleaned, 0, "the lookup changed nothing");
});

eachBackend("person B's sync history lists none of person A's runs", async () => {
  await addConnection("cin_a", "person_a");
  await addConnection("cin_b", "person_b");
  for (const [runId, connection, records] of [
    ["run_a", "cin_a", 5],
    ["run_b", "cin_b", 7],
  ] as const) {
    await exec(
      `INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted,
         started_at, completed_at)
       VALUES (?, ?, ?, '{}', 'succeeded', ?, '2026-11-25T01:00:00.000Z', '2026-11-25T01:00:00.000Z')`,
      [runId, connection, CONNECTOR, records]
    );
  }
  const day = { first: "2026-11-25", last: "2026-11-25", offset: 0 };

  const aDays = await readSyncHistory({ ...day, scope: A });
  const bDays = await readSyncHistory({ ...day, scope: B });
  assert.equal(aDays.mode, "days");
  assert.equal(bDays.mode, "days");
  assert.deepEqual(
    aDays.data.map((row) => (row as { connection_id: string }).connection_id),
    ["cin_a"]
  );
  assert.deepEqual(
    bDays.data.map((row) => (row as { connection_id: string }).connection_id),
    ["cin_b"]
  );

  assert.equal((await readSyncHistory({ ...day, run_id: "run_a", scope: A })).data.length, 1);
  assert.equal((await readSyncHistory({ ...day, run_id: "run_a", scope: B })).data.length, 0, "B finds no run of A");
  assert.equal(
    (await readSyncHistory({ ...day, connection_id: "cin_a", day: day.first, scope: B })).data.length,
    0,
    "B sees no day of A's connection"
  );
});

// Counting indexable text is SQLite-only in this module (server/search-index-counts.ts:33). The PostgreSQL
// counterpart, `postgresLexicalCountIndexableTextValues` (server/postgres-search.ts:567), belongs to the search
// conversion, so this is not a two-person PostgreSQL test.
test("SQLite only: person B counts none of person A's indexable text", async () => {
  initDb(":memory:");
  try {
    await addConnection("cin_a", "person_a");
    await addConnection("cin_b", "person_b");
    await exec(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted)
       VALUES(?, 'cin_a', 'messages', 'k1', ?, '2026-01-01', 1, 0)`,
      [CONNECTOR, JSON.stringify({ body: "hello" })]
    );
    const count = (scope: typeof A) =>
      sqliteCountIndexableTextValues({
        connectorInstanceId: "cin_a",
        declaredFields: ["body"],
        iterateDynamicSql: (sql, params) => iterateDynamicSqlAcknowledged<CountRow>(sql, params as never[]),
        jsonPathForField: (field) => `$."${field}"`,
        scope,
        stream: "messages",
      });
    assert.equal(count(A), 1);
    assert.equal(count(B), 0, "another person's connection counts as zero");
  } finally {
    closeDb();
  }
});

async function setRow(id: string): Promise<Record<string, unknown>> {
  const [row] = await rows<Record<string, unknown>>(
    "SELECT owner_subject_id, connection_id, run_id, expires_at, released, cleaned, set_hash FROM manual_import_sets WHERE set_id = ?",
    [id]
  );
  assert.ok(row);
  return { ...row, released: Number(row.released), cleaned: Number(row.cleaned) };
}

eachBackend("person B gets no manual import set for person A's run", async () => {
  await addConnection("cin_a", "person_a");
  await addConnection("cin_b", "person_b");
  const id = await claimManualImportSet(A, { connectorId: CONNECTOR, hash: "set-run", targetConnectionId: "cin_a" });
  assert.ok(id);
  assert.equal(await markManualImportSetReady(A, id, "cin_a"), true);
  const run = await prepareManualImportRun(A, { connectionId: "cin_a", setId: id });
  assert.ok(run?.start);

  assert.equal(await getManualImportSetForRunFor(A, "cin_a", run.runId), id);
  assert.equal(await getManualImportSetForRunFor(B, "cin_a", run.runId), null, "B gets no set for A's run");
  await exec("UPDATE manual_import_sets SET released = 1 WHERE set_id = ?", [id]);
  assert.equal(await getManualImportSetForRunFor(A, "cin_a", run.runId, { includeReleased: true }), id);
  assert.equal(
    await getManualImportSetForRunFor(B, "cin_a", run.runId, { includeReleased: true }),
    null,
    "B gets no set for A's run, released sets included"
  );
});

eachBackend("person B cannot claim or change person A's manual import set by claiming it again", async () => {
  await addConnection("cin_a", "person_a");
  await addConnection("cin_b", "person_b");
  const identity = { connectorId: CONNECTOR, hash: "set-claim", targetConnectionId: "cin_a" };
  const id = await claimManualImportSet(A, identity);
  assert.ok(id);
  const before = await setRow(id);

  assert.equal(await claimManualImportSet(B, identity, Date.now() + 60_000), null, "B's same-identity claim takes nothing");
  assert.deepEqual(await setRow(id), before, "A's set is unchanged");
  const owned = await rows<{ set_id: string }>("SELECT set_id FROM manual_import_sets WHERE set_hash = ?", ["set-claim"]);
  assert.deepEqual(
    owned.map((row) => row.set_id),
    [id],
    "no second set exists for that identity"
  );
  assert.equal(await findManualImportSet(B, identity), null, "B still does not find A's set");
  assert.equal((await findManualImportSet(A, identity))?.set_id, id);
});

eachBackend("person B's prepare of person A's manual import set changes nothing", async () => {
  await addConnection("cin_a", "person_a");
  await addConnection("cin_b", "person_b");
  const id = await claimManualImportSet(A, { connectorId: CONNECTOR, hash: "set-prepare", targetConnectionId: "cin_a" });
  assert.ok(id);
  assert.equal(await markManualImportSetReady(A, id, "cin_a"), true);
  const before = await setRow(id);

  // The first lookup binds the scope's person, so B finds no set of A's, with or without naming it.
  assert.equal(await prepareManualImportRun(B, { connectionId: "cin_a", setId: id }), null);
  assert.equal(await prepareManualImportRun(B, { connectionId: "cin_a" }), null);
  assert.deepEqual(await setRow(id), before, "A's set has no run and the same expiry");

  const run = await prepareManualImportRun(A, { connectionId: "cin_a", setId: id });
  assert.ok(run?.start);
  const running = await setRow(id);
  assert.equal(running.run_id, run.runId);
  // Once A's set holds a run, B is not told A's run id either.
  assert.equal(await prepareManualImportRun(B, { connectionId: "cin_a", setId: id }), null);
  assert.equal(await prepareManualImportRun(B, { connectionId: "cin_a" }), null);
  assert.deepEqual(await setRow(id), running, "A's run is untouched");
});

eachBackend("person B's sync history day pages list none of person A's runs or days", async () => {
  await addConnection("cin_a", "person_a");
  await addConnection("cin_b", "person_b");
  for (const [runId, connection, day] of [
    ["run_a1", "cin_a", "2026-11-25"],
    ["run_a2", "cin_a", "2026-11-24"],
    ["run_a3", "cin_a", "2026-11-22"],
    ["run_b1", "cin_b", "2026-11-25"],
    ["run_b2", "cin_b", "2026-11-20"],
  ] as const) {
    await exec(
      `INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted,
         started_at, completed_at)
       VALUES (?, ?, ?, '{}', 'succeeded', 1, ?, ?)`,
      [runId, connection, CONNECTOR, `${day}T12:00:00.000Z`, `${day}T12:00:00.000Z`]
    );
  }
  const range = { first: "2026-11-01", last: "2026-11-30", offset: 0, days: 1 };
  const page = async (scope: typeof A, before?: string) => {
    const result = await readSyncHistory({ ...range, scope, ...(before ? { before } : {}) });
    assert.equal(result.mode, "days");
    return {
      first_day: result.first_day,
      before_day: result.before_day,
      rows: result.data.map((row) => {
        const { day, connection_id } = row as { connection_id: string; day: string };
        return `${day} ${connection_id}`;
      }),
    };
  };

  assert.deepEqual(await page(B), { first_day: "2026-11-20", before_day: "2026-11-25", rows: ["2026-11-25 cin_b"] });
  assert.deepEqual(await page(B, "2026-11-25"), { first_day: "2026-11-20", before_day: null, rows: ["2026-11-20 cin_b"] });
  assert.deepEqual((await page(B, "2026-11-20")).rows, [], "B has no day before its earliest");

  assert.deepEqual(await page(A), { first_day: "2026-11-22", before_day: "2026-11-25", rows: ["2026-11-25 cin_a"] });
  assert.deepEqual((await page(A, "2026-11-25")).rows, ["2026-11-24 cin_a"]);
  assert.deepEqual((await page(A, "2026-11-24")).rows, ["2026-11-22 cin_a"]);
});

eachBackend("person B's own claim is stored as B's, and repeating it changes neither person's set", async () => {
  await addConnection("cin_a", "person_a");
  await addConnection("cin_b", "person_b");
  const identityA = { connectorId: CONNECTOR, hash: "set-a", targetConnectionId: "cin_a" };
  const identityB = { connectorId: CONNECTOR, hash: "set-b", targetConnectionId: "cin_b" };
  const idA = await claimManualImportSet(A, identityA);
  assert.ok(idA);
  const idB = await claimManualImportSet(B, identityB);
  assert.ok(idB, "B's claim on B's own connection succeeds");

  assert.equal((await findManualImportSet(B, identityB))?.set_id, idB, "B finds B's set through B's scope");
  assert.equal((await setRow(idB)).owner_subject_id, "person_b", "the stored owner is B, not A");
  assert.equal(await findManualImportSet(A, identityB), null, "A's scope does not find B's set");
  assert.equal(await findManualImportSet(B, identityA), null, "B's scope does not find A's set");

  const beforeA = await setRow(idA);
  const beforeB = await setRow(idB);
  assert.equal(await claimManualImportSet(B, identityB), null, "repeating B's claim takes nothing");
  assert.deepEqual(await setRow(idA), beforeA, "A's set is unchanged");
  assert.deepEqual(await setRow(idB), beforeB, "B's set is unchanged");
  const stored = await rows<{ set_id: string; owner_subject_id: string }>(
    "SELECT set_id, owner_subject_id FROM manual_import_sets WHERE set_hash IN ('set-a', 'set-b') ORDER BY set_hash"
  );
  assert.deepEqual(
    stored.map((row) => [row.set_id, row.owner_subject_id]),
    [
      [idA, "person_a"],
      [idB, "person_b"],
    ]
  );
});
