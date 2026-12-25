// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// SQLite's word index can look up words, but not the source or the field of an entry. A search that asks for each source
// and field by itself reads every match again each time, and the server answers nobody while it does.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { runLexicalSearch } from "../server/search.ts";
import { configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { STREAM } from "./helpers/search-index-position-walk.ts";
import { declare, finishIndexes, instanceOf, saveTexts, wordManifest } from "./helpers/word-search-suite.ts";

const WINDOW = 200;
const FIELDS = ["body", "title"];
const sources = ["words-one", "words-two", "words-three"];

/** The owner's search over all sources, and the statements with a MATCH that it ran. */
async function search(q: string) {
  let matches = 0;
  const statement = Object.getPrototypeOf(getDb().prepare("SELECT 1")) as { iterate: (...args: unknown[]) => unknown };
  const original = statement.iterate;
  const spy = mock.method(statement, "iterate", function count(this: { source: string }, ...args: unknown[]) {
    matches += /\bMATCH\b/.test(this.source) ? 1 : 0;
    return original.apply(this, args);
  });
  try {
    const { envelope } = await runLexicalSearch({
      buildOwnerReadGrantForManifest: () => ({ streams: [{ fields: ["body", "id", "title"], name: STREAM }] }),
      getOwnerSubjectId: () => OWNER_AUTH_DEFAULT_SUBJECT_ID,
      opts: { lexicalRetrievalSupported: true },
      req: { query: { limit: "100", q } },
      resolveGrantManifest: () => Promise.reject(new Error("the owner's search asks for no grant")),
      resolveOwnerManifestFromScope: ({ storage_binding }: { storage_binding: { connector_id: string } }) =>
        Promise.resolve({ manifest: wordManifest(storage_binding.connector_id, FIELDS), storageBinding: storage_binding }),
      resolveOwnerScopeForConnector: (connectorId: string) => ({ storage_binding: { connector_id: connectorId } }),
      resolveOwnerVisibleConnectorIds: () => sources,
      tokenInfo: { pdpp_token_kind: "owner", subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID },
    } as never);
    const { data, meta } = envelope as {
      data: { connector_id: string; matched_fields: string[]; record_key: string; snippet?: { field: string; text: string } }[];
      meta: { count: number; count_accuracy: string };
    };
    return { data, matches, meta };
  } finally {
    spy.mock.restore();
  }
}

/** The keys of one window in order, asked for with a statement of its own. */
const windowOf = (source: string, field: string, q: string): string[] =>
  getDb()
    .prepare(
      `SELECT l.record_key AS key FROM lexical_search_index l
       JOIN records r ON r.connector_instance_id = l.connector_instance_id AND r.stream = l.stream AND r.record_key = l.record_key
       WHERE l.connector_instance_id = ? AND l.field = ? AND l.text MATCH ? AND r.deleted = 0
       ORDER BY bm25(lexical_search_index) LIMIT ${WINDOW}`
    )
    .all<{ key: string }>(instanceOf(source), field, q)
    .map(({ key }) => key);

const keysOf = (found: Awaited<ReturnType<typeof search>>, source: string): string[] =>
  found.data.filter((hit) => hit.connector_id === source).map((hit) => hit.record_key);

test("a search reads the matches once for all sources and fields, and finds what one search each finds", { timeout: 120_000 }, async () => {
  initDb(":memory:");
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    for (const [index, source] of sources.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: the sources share one database.
      await declare(source, FIELDS);
      const texts = Array.from({ length: index === 0 ? WINDOW + 30 : 12 }, (_, record) => [
        `${source}-${record}`,
        // Another length for each record, so that no two have the same rank.
        { body: "other words", title: `harbour ${"filler ".repeat(record + 1)}` },
      ]);
      await saveTexts(source, Object.fromEntries(texts));
      await finishIndexes(source);
    }
    const found = await search("harbour");
    assert.equal(found.matches, 2, "one statement ranks the matches and one reads the best of them");
    for (const source of sources) {
      const keys = keysOf(found, source);
      assert.ok(keys.length > 0, source);
      assert.deepEqual(keys, windowOf(source, "title", "harbour").slice(0, keys.length), source);
    }
    assert.deepEqual(found.data[0]?.matched_fields, ["title"]);
    assert.match(found.data[0]?.snippet?.text ?? "", /<mark>harbour<\/mark>/);
    assert.deepEqual([found.meta.count, found.meta.count_accuracy], [WINDOW + 24, "lower_bound"]);

    // A deleted record that is still in the word index must not take the place of another match.
    getDb().prepare("UPDATE records SET deleted = 1 WHERE record_key = ?").run("words-one-0");
    const after = await search("harbour");
    assert.equal(after.meta.count, WINDOW + 24);
    assert.equal(keysOf(after, "words-one")[0], "words-one-1");

    assert.deepEqual((await search("nowhere")).data, []);
  } finally {
    configureSemanticBackend(null);
    closeDb();
  }
});
