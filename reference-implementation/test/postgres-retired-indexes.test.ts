// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The indexes that an earlier version built and no read needs (RETIRED_INDEXES): the maintenance after start drops
 * each one while the index that serves its reads is valid, no later start builds it again, and what the server
 * answers stays the same.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { postgresPlacementMode } from "../server/explore-timeline-substrate.ts";
import { postgresLexicalIndexPublishWithClient, postgresLexicalSearch } from "../server/postgres-search.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  postgresQuery,
  RETIRED_INDEXES,
  runPostgresRunHistoryIndexMaintenance,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const skip = configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated";
const NAMES = RETIRED_INDEXES.map((index) => index.name).sort();

/** The statements with which the version before built the five. */
const EARLIER = [
  "CREATE INDEX IF NOT EXISTS idx_pg_records_lookup ON records(connector_instance_id, stream, record_key)",
  "CREATE INDEX IF NOT EXISTS idx_pg_records_semantic_time ON records(connector_instance_id, stream, (COALESCE(NULLIF(semantic_time, ''), emitted_at)) DESC, record_key DESC)",
  "CREATE INDEX IF NOT EXISTS idx_pg_record_changes_emitted ON record_changes(connector_instance_id, stream, emitted_at)",
  "CREATE INDEX IF NOT EXISTS idx_pg_lexical_search_document ON lexical_search_index USING GIN(document)",
  `CREATE INDEX IF NOT EXISTS idx_pg_spine_events_run_terminal ON spine_events(run_id, event_type, event_seq DESC)
     WHERE run_id IS NOT NULL AND event_type IN ('run.completed', 'run.failed', 'run.cancelled', 'run.abandoned')`,
];

async function present(): Promise<string[]> {
  const { rows } = await postgresQuery<{ name: string }>(
    "SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ANY($1::text[]) ORDER BY 1",
    [NAMES]
  );
  return rows.map((row) => row.name);
}

const inDatabase = (name: string, run: (databaseUrl: string) => Promise<void>) =>
  withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: configuredPostgresTestUrl as string,
      databaseName: `pdpp_retired_${name}_${Date.now().toString(36)}`,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await run(databaseUrl);
    }
  );

const search = async () => {
  const found = await postgresLexicalSearch({ connectorId: "c", connectorInstanceId: "ci", q: "quick fox", stream: "s" });
  return found.rows.map((row) => [row.record_key, row.field, row.score, row.snippet_text]);
};

test("an upgraded database loses the five indexes, answers the same, and no later start builds them again", { skip }, async () => {
  await inDatabase("upgrade", async (databaseUrl) => {
    for (const statement of EARLIER) {
      // biome-ignore lint/performance/noAwaitInLoops: sequential DDL.
      await postgresQuery(statement);
    }
    assert.deepEqual(await present(), NAMES);
    for (const key of ["a", "b"]) {
      await postgresQuery(
        `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at)
         VALUES ('c', 'ci', 's', $1, $1, '{}'::jsonb, '2026-01-01T00:00:00.000Z')`,
        [key]
      );
      await withPostgresTransaction((client) =>
        postgresLexicalIndexPublishWithClient(client, {
          connectorId: "c",
          connectorInstanceId: "ci",
          fields: { body: `the quick brown fox ${key}`, title: "quick" },
          recordKey: key,
          stream: "s",
        })
      );
    }
    const before = await search();
    assert.equal(before.length, 2);

    await runPostgresRunHistoryIndexMaintenance();
    assert.deepEqual(await present(), []);
    assert.deepEqual(await search(), before);
    await assert.rejects(
      postgresQuery(
        `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at)
         VALUES ('c', 'ci', 's', 'a', 'a', '{}'::jsonb, '2026-01-01T00:00:00.000Z')`
      ),
      { code: "23505" },
      "a record key stays unique"
    );

    // A scratch database must hold no records when it is opened.
    await postgresQuery("DELETE FROM records");
    await closePostgresStorage();
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    assert.deepEqual(await present(), [], "a later start leaves them away");
    // Asked at once after the start, before the expected index definitions are known.
    assert.equal(await postgresPlacementMode(), "placed", "Explore does not go back to the order whose index is gone");
  });
});

test("an index stays while the one that serves its reads is missing, invalid or defined otherwise", { skip }, async () => {
  await inDatabase("stays", async () => {
    for (const statement of EARLIER) {
      // biome-ignore lint/performance/noAwaitInLoops: sequential DDL.
      await postgresQuery(statement);
    }
    await postgresQuery("DROP INDEX idx_pg_lexical_search_scope_document");
    await postgresQuery("DROP INDEX idx_pg_spine_events_run_actor_terminal");
    await postgresQuery("CREATE INDEX idx_pg_spine_events_run_actor_terminal ON spine_events(actor_id)");
    await runPostgresRunHistoryIndexMaintenance();
    assert.deepEqual(await present(), ["idx_pg_lexical_search_document", "idx_pg_spine_events_run_terminal"]);
  });
});
