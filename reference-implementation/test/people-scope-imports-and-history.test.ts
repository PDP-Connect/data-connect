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
