// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The background check of the word index on SQLite. It shares the one thread with every page and every search, so
// (1) words that were checked and not changed since are not checked again, also while search by meaning cannot do its
// part, and (2) a step of the check finds its rows by source and record and does not read the index of everything.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import { referenceQueries } from "../server/queries/index.ts";
import { deleteAllRecords, ingestRecord } from "../server/records.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { reconcileSearchIndexDirtyScope } from "../server/search-index-reconcile.ts";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import { isSearchIndexScopeUnproven, isSearchIndexScopeDirty, listDirtySearchIndexScopes, markSearchIndexDirtyPostgres, markSearchIndexDirtySqlite, rearmSearchIndexDirtyScope } from "../server/stores/search-index-dirty-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

// Index writes wait until a source was not saved to for a while. No test here is about that wait.
process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "1";

const CONNECTOR = "word-check-repeat";
const INSTANCE = "cin_word_check_repeat";

const MANIFEST = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR,
    display_name: CONNECTOR,
    manifest_uri: `https://sources.example/${CONNECTOR}`,
    protocol_version: "0.1.0",
    streams: [
      {
        name: "items",
        primary_key: ["id"],
        query: { search: { lexical_fields: ["subject"], semantic_fields: ["subject"] } },
        schema: {
          properties: { id: { type: "string" }, subject: { type: "string" } },
          required: ["id", "subject"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "0.1.0",
  },
  { sourceId: `https://sources.example/${CONNECTOR}` }
);

async function save(id: string): Promise<void> {
  await ingestRecord(
    { connector_id: CONNECTOR, connector_instance_id: INSTANCE },
    { data: { id, subject: `subject ${id}` }, emitted_at: "2026-07-16T00:00:00.000Z", key: id, stream: "items" },
    { deferIndexes: true }
  );
}

/** One round for the list, and how many pages of records it compared with the index. */
async function round(): Promise<{ checked: number; outcome: string }> {
  await rearmSearchIndexDirtyScope({ connectorInstanceId: INSTANCE, stream: "items" });
  return await roundAfterTheWait();
}

/** The wait after a failed try is over; nothing else about the mark changes. */
async function endTheWait(): Promise<void> {
  if (isPostgresStorageBackend()) await postgresQuery("UPDATE search_index_dirty SET next_attempt_at = NULL");
  else getDb().prepare("UPDATE search_index_dirty SET next_attempt_at = NULL").run();
}

async function roundAfterTheWait(): Promise<{ checked: number; outcome: string }> {
  await endTheWait();
  const [scope] = await listDirtySearchIndexScopes(1);
  assert.ok(scope, "the list is still marked");
  let checked = 0;
  __setLexicalBackfillPhaseHookForTest((phase) => {
    if (phase === "content-check-page") checked += 1;
  });
  try {
    return { outcome: (await reconcileSearchIndexDirtyScope(scope)).outcome, checked };
  } finally {
    __setLexicalBackfillPhaseHookForTest(null);
  }
}

async function markEverythingAnew(): Promise<void> {
  const key = { connectorId: CONNECTOR, connectorInstanceId: INSTANCE, stream: "items" };
  if (isPostgresStorageBackend()) await withPostgresTransaction((client) => markSearchIndexDirtyPostgres(client, key, new Date().toISOString(), true));
  else markSearchIndexDirtySqlite(key, new Date().toISOString(), true);
}

/**
 * v0.14.0 opens a database that this version has used, saves a record, and this version opens it again. v0.14.0 does
 * not know `words_checked_revision`: it leaves the column as it is and raises `revision` with every change it marks.
 * Here the save does the same two things, which the test proves first.
 */
async function savedByTheVersionBefore(): Promise<void> {
  await endTheWait();
  const [before] = await listDirtySearchIndexScopes(1);
  assert.ok(before, "the meanings are still to do, so the list is still marked");
  assert.equal(before.wordsCheckedRevision, before.revision, "this version proved the words");
  await save("c");
  const [after] = await listDirtySearchIndexScopes(1);
  assert.ok(after);
  assert.equal(after.wordsCheckedRevision, before.wordsCheckedRevision, "a save does not touch the new column");
  assert.ok(after.revision > before.revision, "a save raises the revision");
  assert.ok(!(await indexedKeys()).includes("c"), "the words of the new record are not there yet");
  assert.ok((await roundAfterTheWait()).checked > 0, "the words are checked again");
  assert.deepEqual(await indexedKeys(), ["a", "b", "c"]);
  assert.equal((await roundAfterTheWait()).checked, 0, "and then not a second time");
}

async function indexedKeys(): Promise<string[]> {
  const sql = "SELECT record_key FROM lexical_search_index ORDER BY record_key";
  const rows = isPostgresStorageBackend() ? (await postgresQuery<{ record_key: string }>(sql)).rows : getDb().prepare(sql).all<{ record_key: string }>();
  return rows.map((row) => row.record_key);
}

async function withList(body: () => Promise<void>): Promise<void> {
  initDb(":memory:");
  configureSemanticBackend(null);
  try {
    await registerConnector(MANIFEST);
    await save("a");
    await save("b");
    await round();
    await body();
  } finally {
    configureSemanticBackend(null);
    closeDb();
  }
}

test("words that were checked are not checked again while search by meaning is not available", { concurrency: false }, async () => {
  await withList(async () => {
    markSearchIndexDirtySqlite({ connectorId: CONNECTOR, connectorInstanceId: INSTANCE, stream: "items" }, new Date().toISOString(), true);
    const first = await roundAfterTheWait();
    assert.ok(first.checked > 0, "a new mark is checked once");
    assert.equal(first.outcome, "failed", "the meanings are still to do");
    assert.equal((await roundAfterTheWait()).checked, 0, "the second try repeats the check of the words");
    assert.equal((await roundAfterTheWait()).checked, 0, "the third try repeats the check of the words");
  });
});

test("words saved by the version before, which does not know of the check, are checked", { concurrency: false }, async () => {
  await withList(async () => {
    await markEverythingAnew();
    await roundAfterTheWait();
    await savedByTheVersionBefore();
  });
});

test("PostgreSQL: words saved by the version before, which does not know of the check, are checked", {
  concurrency: false,
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl, databaseName: `pdpp_word_check_${process.pid}_${Date.now().toString(36)}` },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      configureSemanticBackend(null);
      try {
        await registerConnector(MANIFEST);
        await save("a");
        await save("b");
        await round();
        await markEverythingAnew();
        await roundAfterTheWait();
        assert.equal((await roundAfterTheWait()).checked, 0, "words that were checked are not checked again");
        await savedByTheVersionBefore();
      } finally {
        configureSemanticBackend(null);
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});

test("words left behind when a whole list was deleted are removed at the next try", { concurrency: false }, async () => {
  await withList(async () => {
    await markEverythingAnew();
    await roundAfterTheWait();
    assert.equal((await roundAfterTheWait()).checked, 0);
    await deleteAllRecords({ connector_id: CONNECTOR, connector_instance_id: INSTANCE }, "items");
    // As if removing the words had failed after the records were gone.
    getDb().prepare("INSERT INTO lexical_search_index VALUES (?, ?, 'items', 'a', 'subject', 'subject a')").run(CONNECTOR, INSTANCE);
    await roundAfterTheWait();
    assert.deepEqual(await indexedKeys(), []);
  });
});

test("a step of the word check does not read the whole index", { concurrency: false }, async () => {
  await withList(async () => {
    for (const name of ["searchIndexRowsByRecordKeys", "searchIndexPageAfterKey", "searchIndexPageByRecordKeysAfterRowid", "searchIndexCountByStream", "searchIndexDeleteByRecordKey", "searchIndexDeleteByStream"] as const) {
      const { sql } = referenceQueries[name] as unknown as { sql: string };
      const plan = getDb()
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all<{ detail: string }>(...Array.from({ length: (sql.replace(/--.*$/gm, "").match(/\?/g) ?? []).length }, () => null))
        .map((step) => step.detail);
      assert.ok(!plan.some((step) => /SCAN \w+ VIRTUAL TABLE INDEX 0:$|SCAN lexical_search_index_content/.test(step)), `${name}: ${plan.join("; ")}`);
    }
  });
});

test("without its row indexes the word index stays right, and the next start brings the indexes back", { concurrency: false }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "word-rows-"));
  const file = join(folder, "data.sqlite");
  const rowIndexes = () =>
    getDb()
      .prepare("SELECT name FROM sqlite_master WHERE name IN ('idx_lexical_search_places', 'idx_lexical_search_rows') ORDER BY name")
      .all<{ name: string }>()
      .map(({ name }) => name);
  const both = ["idx_lexical_search_places", "idx_lexical_search_rows"];
  const words = () =>
    getDb().prepare("SELECT record_key, text FROM lexical_search_index WHERE text MATCH 'subject' ORDER BY record_key").all<{ record_key: string; text: string }>().map((row) => `${row.record_key}: ${row.text}`);
  try {
    initDb(file);
    configureSemanticBackend(null);
    assert.deepEqual(rowIndexes(), both);
    await registerConnector(MANIFEST);
    // As with a SQLite that refuses the indexes, and with a database from the version before.
    getDb().exec("DROP INDEX idx_lexical_search_rows; DROP INDEX idx_lexical_search_places");
    for (const id of ["a", "b", "a"]) await save(id);
    await round();
    assert.deepEqual(words(), ["a: subject a", "b: subject b"]);
    closeDb();
    initDb(file);
    assert.deepEqual(rowIndexes(), both);
    await save("c");
    await round();
    assert.deepEqual(words(), ["a: subject a", "b: subject b", "c: subject c"]);
    assert.equal(getDb().pragma("integrity_check", { simple: true }), "ok");
  } finally {
    configureSemanticBackend(null);
    closeDb();
    rmSync(folder, { force: true, recursive: true });
  }
});

test("SQLite does not mark proved words unproven just because meanings await repair", async () => {
  await withList(async () => {
    const key = { connectorInstanceId: INSTANCE, stream: "items" };
    await markEverythingAnew();
    assert.equal(isSearchIndexScopeUnproven(key), true);
    assert.equal((await roundAfterTheWait()).outcome, "failed");
    assert.equal(await isSearchIndexScopeDirty(key), true);
    assert.equal(isSearchIndexScopeUnproven(key), false);
    await save("new");
    assert.equal(isSearchIndexScopeUnproven(key), true);
    await roundAfterTheWait();
    assert.equal(isSearchIndexScopeUnproven(key), false);
  });
});

test("a stream that waits only for search by meaning gets its turn while others always have new words", async () => {
  initDb(":memory:");
  try {
    const waiting = { connectorId: CONNECTOR, connectorInstanceId: INSTANCE, stream: "items" };
    markSearchIndexDirtySqlite(waiting, "2026-07-16T00:00:00.000Z", true);
    getDb().prepare("UPDATE search_index_dirty SET words_checked_revision = revision").run();
    // More than one round's worth of older and newer streams whose words are never checked for long.
    for (let i = 0; i < 40; i += 1) {
      const busy = { connectorId: CONNECTOR, connectorInstanceId: `cin_busy_${i}`, stream: "items" };
      markSearchIndexDirtySqlite(busy, `2026-07-${i < 3 ? 15 : 17}T00:00:00.000Z`, true);
    }
    const page = await listDirtySearchIndexScopes(5);
    assert.ok(page.some((scope) => scope.connectorInstanceId === INSTANCE));
  } finally {
    closeDb();
  }
});

test("a full round reaches a newer stream with unchecked words before older ones that only wait for the model", async () => {
  initDb(":memory:");
  try {
    const checkWords = (key: { connectorInstanceId: string; stream: string }) =>
      getDb()
        .prepare(
          "UPDATE search_index_dirty SET words_checked_revision = revision WHERE connector_instance_id = ? AND stream = ?"
        )
        .run(key.connectorInstanceId, key.stream);
    for (let i = 0; i < 30; i += 1) {
      const old = { connectorId: CONNECTOR, connectorInstanceId: `cin_old_${i}`, stream: "items" };
      markSearchIndexDirtySqlite(old, "2026-07-15T00:00:00.000Z", true);
      checkWords(old);
    }
    const newer = { connectorId: CONNECTOR, connectorInstanceId: INSTANCE, stream: "items" };
    markSearchIndexDirtySqlite(newer, "2026-07-16T00:00:00.000Z", true);
    for (const pageSize of [5, 25]) {
      // biome-ignore lint/performance/noAwaitInLoops: Two small reads of one list, in order.
      const page = await listDirtySearchIndexScopes(pageSize);
      assert.equal(page.length, pageSize);
      assert.deepEqual(
        page.slice(0, 2).map((scope) => scope.connectorInstanceId),
        ["cin_old_0", INSTANCE],
        "the oldest that waits for the model keeps its turn, the new words come next"
      );
    }
    checkWords(newer);
    assert.equal((await listDirtySearchIndexScopes(5))[0]?.connectorInstanceId, "cin_old_0", "oldest first again");
    markSearchIndexDirtySqlite({ ...newer, connectorInstanceId: "cin_old_29" }, "2026-07-17T00:00:00.000Z");
    assert.equal((await listDirtySearchIndexScopes(5))[1]?.connectorInstanceId, "cin_old_29", "new entries, new check");
  } finally {
    closeDb();
  }
});
