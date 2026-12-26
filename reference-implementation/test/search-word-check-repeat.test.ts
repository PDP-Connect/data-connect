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
import { referenceQueries } from "../server/queries/index.ts";
import { ingestRecord } from "../server/records.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { reconcileSearchIndexDirtyScope } from "../server/search-index-reconcile.ts";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import { listDirtySearchIndexScopes, markSearchIndexDirtySqlite, rearmSearchIndexDirtyScope } from "../server/stores/search-index-dirty-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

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

async function roundAfterTheWait(): Promise<{ checked: number; outcome: string }> {
  // The wait after a failed try is over; nothing else about the mark changes.
  getDb().prepare("UPDATE search_index_dirty SET next_attempt_at = NULL").run();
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

test("a step of the word check does not read the whole index", { concurrency: false }, async () => {
  await withList(async () => {
    for (const name of ["searchIndexRowsByRecordKeys", "searchIndexPageAfterKey", "searchIndexPageByRecordKeysAfterRowid", "searchIndexCountByStream", "searchIndexDeleteByRecordKey", "searchIndexDeleteByStream"] as const) {
      const { sql } = referenceQueries[name] as unknown as { sql: string };
      const plan = getDb()
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all<{ detail: string }>(...Array.from({ length: (sql.replace(/--.*$/gm, "").match(/\?/g) ?? []).length }, () => null))
        .map((step) => step.detail);
      assert.ok(!plan.some((step) => /SCAN \w+ VIRTUAL TABLE INDEX 0:$/.test(step)), `${name}: ${plan.join("; ")}`);
    }
  });
});

test("without its row index the word index stays right, and the next start brings the index back", { concurrency: false }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "word-rows-"));
  const file = join(folder, "data.sqlite");
  const rowIndex = () => getDb().prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_lexical_search_rows'").get() !== undefined;
  const words = () =>
    getDb().prepare("SELECT record_key, text FROM lexical_search_index WHERE text MATCH 'subject' ORDER BY record_key").all<{ record_key: string; text: string }>().map((row) => `${row.record_key}: ${row.text}`);
  try {
    initDb(file);
    configureSemanticBackend(null);
    assert.equal(rowIndex(), true);
    await registerConnector(MANIFEST);
    // As with a SQLite that refuses the index.
    getDb().exec("DROP INDEX idx_lexical_search_rows");
    for (const id of ["a", "b", "a"]) await save(id);
    await round();
    assert.deepEqual(words(), ["a: subject a", "b: subject b"]);
    closeDb();
    initDb(file);
    assert.equal(rowIndex(), true);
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
