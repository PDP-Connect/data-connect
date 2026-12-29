// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { postgresSemanticSearch } from "../server/postgres-search.ts";
import {
  closePostgresStorage,
  getPostgresPool,
  initPostgresStorage,
  isPostgresSemanticVectorEmbedding,
  postgresQuery,
} from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const scope = '["notes","body"]';
const otherScope = '["notes","private"]';
const search = {
  connectorId: "fixture",
  connectorInstanceId: "fixture-own",
  limit: 2,
  queryVector: [1, 0],
  scopeKeys: [scope, scope],
  stream: "notes",
};

test("JSONB meaning search ranks beyond the first page, within its connection, field and record keys", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase({
    closeConnections: closePostgresStorage,
    connectionString: configuredPostgresTestUrl as string,
    databaseName: "semantic_jsonb_ranking",
    templateName: null,
  }, async (databaseUrl) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    assert.equal(isPostgresSemanticVectorEmbedding(), false);
    await postgresQuery(
      `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding)
       VALUES ('fixture', 'fixture-own', $1, 'a', '[0,1]'),
              ('fixture', 'fixture-own', $1, 'b', '[0,1]'),
              ('fixture', 'fixture-own', $1, 'c', '[0,1]'),
              ('fixture', 'fixture-own', $1, 'd', '[0,1]'),
              ('fixture', 'fixture-own', $1, 'e', '[0,1]'),
              ('fixture', 'fixture-own', $1, 'f', '[0,1]'),
              ('fixture', 'fixture-own', $1, 'g', '[0,1]'),
              ('fixture', 'fixture-own', $1, 'h', '[0,1]'),
              ('fixture', 'fixture-own', $1, 'z-1', '[1,0]'),
              ('fixture', 'fixture-own', $1, 'z-2', '[1,0]'),
              ('fixture', 'fixture-own', $1, 'z-3', '[1,0]'),
              ('fixture', 'fixture-own', $2, 'private', '[1,0]'),
              ('fixture', 'fixture-other', $1, 'other', '[1,0]')`,
      [scope, otherScope]
    );
    let incomplete = false;
    const scan = { ...search, onIncomplete: () => { incomplete = true; } };
    const ranked = await postgresSemanticSearch(scan);
    assert.deepEqual(ranked.map(({ recordKey }) => recordKey), ["z-1", "z-2"]);
    assert.equal(incomplete, false);
    const otherField = await postgresSemanticSearch({ ...search, scopeKeys: [scope, otherScope] });
    assert.deepEqual(otherField.map(({ recordKey }) => recordKey), ["z-1", "z-2"]);
    const narrowed = await postgresSemanticSearch({ ...search, recordKeys: ["z-3", "a", "private", "other"] });
    assert.deepEqual(narrowed.map(({ recordKey }) => recordKey), ["z-3", "a"]);
  });
});

test("JSONB meaning search reports a statement time limit and respects a stopped request", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async (t) => {
  await withTemporaryPostgresDatabase({
    closeConnections: closePostgresStorage,
    connectionString: configuredPostgresTestUrl as string,
    databaseName: "semantic_jsonb_timeout",
    templateName: null,
  }, async (databaseUrl) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    assert.equal(isPostgresSemanticVectorEmbedding(), false);

    await t.test("a stopped request does not scan", async () => {
      const abort = new AbortController();
      const stop = new Error("Stopped by the caller");
      abort.abort(stop);
      // Kept in a variable so this can also run against the old search signature.
      const cancelled = { ...search, signal: abort.signal };
      await assert.rejects(postgresSemanticSearch(cancelled), (error) => error === stop);
    });

    await t.test("a blocked statement returns an incomplete result", { timeout: 10_000 }, async ({ signal }) => {
      const locker = await getPostgresPool().connect();
      try {
        await locker.query("BEGIN");
        await locker.query("LOCK TABLE semantic_search_blob IN ACCESS EXCLUSIVE MODE");
        let incomplete = false;
        const bounded = {
          ...search,
          deadline: Date.now() + 100,
          onIncomplete: () => { incomplete = true; },
        };
        // If the scan ignores its allowance, the test times out and releases the lock.
        signal.addEventListener("abort", () => void locker.query("ROLLBACK").catch(() => undefined), { once: true });
        assert.deepEqual(await postgresSemanticSearch(bounded), []);
        assert.equal(incomplete, true);
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
      }
    });
  });
});
