// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What a search for words finds, and what it says about it, on PostgreSQL: the
// tests of word-search.test.ts, and the upgrade of a server whose words were
// still made by PostgreSQL's own parser.

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { createAlreadyAdmittedTestDatabaseChildAttachment } from "../server/postgres-test-database-guard.ts";
import { __setLexicalBackfillPhaseHookForTest, lexicalIndexBackfillForManifest } from "../server/search.ts";
import { fingerprintSearchFields } from "../server/search-field-fingerprint.ts";
import { configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import {
  atLeast,
  declare,
  defineWordSearchTests,
  exact,
  finishIndexes,
  instanceOf,
  saveTexts,
  searchWords,
  withoutSnippets,
  wordManifest,
} from "./helpers/word-search-suite.ts";

const POSTGRES_URL = configuredPostgresTestUrl;

async function withDatabase(run: (restart: () => Promise<void>) => Promise<void>) {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_word_search_${process.pid.toString(16)}`,
    },
    async (databaseUrl) => {
      initDb(":memory:");
      try {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        // Each lets one restart open this database although it holds records by then.
        const reopenPermits = [
          await createAlreadyAdmittedTestDatabaseChildAttachment(databaseUrl),
          await createAlreadyAdmittedTestDatabaseChildAttachment(databaseUrl),
          await createAlreadyAdmittedTestDatabaseChildAttachment(databaseUrl),
        ];
        await run(async () => {
          const permit = reopenPermits.pop();
          assert.ok(permit);
          await closePostgresStorage();
          await initPostgresStorage(
            { backend: "postgres", databaseUrl },
            { testOnlyAlreadyAdmittedChildAttachment: permit }
          );
        });
      } finally {
        closeDb();
      }
    }
  );
}

/** The column and index as they were when PostgreSQL's own parser made the words. */
const OLD_WORDS_SQL = `
  ALTER TABLE lexical_search_index DROP COLUMN document;
  ALTER TABLE lexical_search_index
    ADD COLUMN document TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', value)) STORED;
  CREATE INDEX idx_pg_lexical_search_document ON lexical_search_index USING GIN(document)`;

const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await postgresQuery<T>(sql, params)).rows[0];
const column = () =>
  one<{ files: string[]; generated: string }>(
    `SELECT (SELECT attgenerated FROM pg_attribute
              WHERE attrelid = 'lexical_search_index'::regclass AND attname = 'document') AS generated,
            ARRAY[pg_relation_filenode('lexical_search_index'),
                  pg_relation_filenode('idx_pg_lexical_search_document')]::text[] AS files`
  );
const rowVersions = async (connector: string) =>
  (
    await postgresQuery<{ record_key: string; xmin: string }>(
      "SELECT record_key, xmin::text AS xmin FROM lexical_search_index WHERE connector_instance_id = $1 ORDER BY 1",
      [instanceOf(connector)]
    )
  ).rows;

if (POSTGRES_URL) {
  defineWordSearchTests({
    database: "postgres",
    holdsEveryWord: false,
    meaningEntries: async (instance) =>
      Number(
        (await one("SELECT COUNT(*) AS n FROM semantic_search_blob WHERE connector_instance_id = $1", [instance]))?.n
      ),
    withDatabase,
  });

  test("postgres: an existing server gets the new words without a table rewrite, and says so until then", {
    concurrency: false,
    timeout: 120_000,
  }, async (t) => {
    configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
    t.after(() => {
      __setLexicalBackfillPhaseHookForTest(null);
      configureSemanticBackend(null);
    });
    await withDatabase(async (restart) => {
      const connector = "word-upgrade";
      const startupPass = () => lexicalIndexBackfillForManifest({ manifest: wordManifest(connector, ["title"]) as never });
      await declare(connector, ["title"]);
      await saveTexts(connector, {
        mail: { title: "Receipt from billing@stripe.com" },
        plain: { title: "plain words only" },
      });
      await finishIndexes(connector);
      await postgresQuery(OLD_WORDS_SQL);
      await postgresQuery("UPDATE lexical_search_meta SET fields_fingerprint = $1", [fingerprintSearchFields(["title"])]);
      const before = await column();
      assert.equal(before?.generated, "s");

      await restart();
      assert.deepEqual(await column(), { files: before?.files, generated: "" }, "the same table and index files");

      // Until the rebuild ends: what was found stays found, and nothing is called exact.
      const during = async () => [
        withoutSnippets(await searchWords(connector, "billing@stripe.com")),
        withoutSnippets(await searchWords(connector, "stripe")),
      ];
      assert.deepEqual(await during(), [atLeast("mail"), atLeast()]);
      // A save meanwhile writes new words, and does not call the rest rebuilt.
      await saveTexts(connector, { late: { title: "Stripe wrote" } });
      const old = await rowVersions(connector);

      // The server stops in the middle of the rebuild, and starts again.
      __setLexicalBackfillPhaseHookForTest((phase) => {
        if (phase === "after-page-upsert") throw new Error("the server stopped");
      });
      await assert.rejects(startupPass(), /the server stopped/);
      __setLexicalBackfillPhaseHookForTest(null);
      await restart();
      assert.equal((await searchWords(connector, "stripe")).accuracy, "lower_bound");

      await startupPass();
      await finishIndexes(connector);
      assert.deepEqual(withoutSnippets(await searchWords(connector, "stripe")), exact("late", "mail"));
      const rebuilt = await rowVersions(connector);
      const version = (rows: typeof old, key: string) => rows.find((row) => row.record_key === key)?.xmin;
      assert.equal(version(rebuilt, "plain"), version(old, "plain"), "a row with the same words is not written");
      assert.notEqual(version(rebuilt, "mail"), version(old, "mail"));

      const after = await column();
      await restart();
      await startupPass();
      assert.deepEqual(await rowVersions(connector), rebuilt, "the next start writes nothing");
      assert.deepEqual(await column(), after);
    });
  });
}
