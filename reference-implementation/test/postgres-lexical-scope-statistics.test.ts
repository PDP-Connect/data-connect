// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PostgreSQL must know how large one search scope (connection, stream, fields) is. Without that it reads a whole scope
 * through the primary key instead of using the word index.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import {
  closePostgresStorage,
  ensurePostgresLexicalScopeStatistics,
  getPostgresPool,
  initPostgresStorage,
  postgresQuery,
} from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const ROWS_PER_SCOPE = 500;
const TOO_LOW = 50;

async function estimatedScopeRows(client: PoolClient): Promise<number> {
  const plan = await client.query<{ "QUERY PLAN": [{ Plan: { "Plan Rows": number } }] }>(
    `EXPLAIN (FORMAT JSON) SELECT 1 FROM lexical_search_index
      WHERE connector_instance_id = 'cin_7' AND stream = 'stream_7' AND field = ANY('{field_7}'::text[])`
  );
  return plan.rows[0]?.["QUERY PLAN"][0].Plan["Plan Rows"] ?? 0;
}

test("a start gives PostgreSQL the size of a search scope, once", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is not set",
}, async () => {
  await initPostgresStorage({ backend: "postgres", databaseUrl: configuredPostgresTestUrl as string });
  try {
    await postgresQuery(
      `INSERT INTO lexical_search_index (connector_id, connector_instance_id, stream, record_key, field, value)
       SELECT 'c', 'cin_' || scope, 'stream_' || scope, 'r' || row, 'field_' || scope, 'word'
         FROM generate_series(1, 20) scope, generate_series(1, ${ROWS_PER_SCOPE}) row`
    );
    const client = await getPostgresPool().connect();
    try {
      await client.query("DROP STATISTICS lexical_search_index_scope_stats");
      await client.query("ANALYZE lexical_search_index");
      assert.ok((await estimatedScopeRows(client)) < TOO_LOW, "the three columns alone must mislead the estimate");

      const lines: string[] = [];
      const log = (line: string) => lines.push(line);
      await ensurePostgresLexicalScopeStatistics(client, log);
      const estimate = await estimatedScopeRows(client);
      assert.ok(estimate > ROWS_PER_SCOPE / 2 && estimate < ROWS_PER_SCOPE * 2, `estimated ${estimate} rows`);
      assert.equal(lines.length, 1);

      await ensurePostgresLexicalScopeStatistics(client, log);
      assert.equal(lines.length, 1, "a second start does no work");
    } finally {
      client.release();
    }
  } finally {
    await closePostgresStorage();
  }
});

test("a table that is locked does not stop the start", async () => {
  const lines: string[] = [];
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.startsWith("CREATE STATISTICS")) {
        throw new Error("canceling statement due to lock timeout");
      }
      return { rows: [] };
    },
  } as unknown as PoolClient;
  await ensurePostgresLexicalScopeStatistics(client, (line) => lines.push(line));
  assert.match(lines[0] ?? "", /not ready.*lock timeout/u);
  assert.equal(statements.at(-1), "ROLLBACK");
});
