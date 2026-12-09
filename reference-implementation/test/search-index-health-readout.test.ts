// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The real storage reads behind the owner's search status: a rebuild that
 * wrote progress a moment ago is catching up, a blocked scope names its
 * connector, and a stopped rebuild is behind. SQLite and PostgreSQL.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { computeSearchIndexHealth, configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { personScopeForConnectionOwner, systemScope } from "../server/person-scope.ts";
import { markSearchIndexDirtyPostgres, markSearchIndexDirtySqlite, parkSearchIndexDirtyScope } from "../server/stores/search-index-dirty-store.ts";

// No connector_instances rows; person filter passes vacuously.
const testScope = personScopeForConnectionOwner(systemScope("test"), "owner:test");
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set";
const NOW = new Date("2026-11-29T12:00:00.000Z");
const FIVE_MINUTES_AGO = "2026-11-29T11:55:00.000Z";
const TWO_HOURS_AGO = "2026-11-29T10:00:00.000Z";

async function assertReadout(
  writeProgress: (updatedAt: string) => Promise<void>,
  clearProgress: () => Promise<void>,
  mark: () => Promise<void>,
  park: () => Promise<void>
): Promise<void> {
  configureSemanticBackend(makeStubBackend({ dimensions: 64 }));
  try {
    const health = () => computeSearchIndexHealth({ now: () => NOW });
    assert.deepEqual(await health(), { kind: "ok" });

    await writeProgress(FIVE_MINUTES_AGO);
    assert.deepEqual(await health(), { kind: "catching_up" });

    await writeProgress(TWO_HOURS_AGO);
    assert.deepEqual(await health(), { connector_ids: [], failed_groups: 0, kind: "behind", last_reason: null, parked_groups: 0, source_failures: [] });

    await clearProgress();
    // A group that is only waiting its turn is catching up, not behind.
    await mark();
    assert.deepEqual(await health(), { kind: "catching_up" });

    await park();
    assert.deepEqual(await health(), { connector_ids: ["slack"], failed_groups: 0, kind: "behind", last_reason: null, parked_groups: 1, source_failures: [{ connector_id: "slack", last_reason: null, parked: true }] });
  } finally {
    configureSemanticBackend(null);
  }
}

test("search index health reads real progress and blocked scopes (SQLite)", async () => {
  initDb(":memory:");
  try {
    await assertReadout(
      (updatedAt) => {
        getDb().prepare("DELETE FROM semantic_search_backfill_progress").run();
        getDb()
          .prepare(
            `INSERT INTO semantic_search_backfill_progress
             (connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
             VALUES ('cin_slack', 'slack', 'messages', 'fp', 'm', 64, 'cosine', ?)`
          )
          .run(updatedAt);
        return Promise.resolve();
      },
      () => {
        getDb().prepare("DELETE FROM semantic_search_backfill_progress").run();
        return Promise.resolve();
      },
      () => {
        markSearchIndexDirtySqlite({ connectorId: "slack", connectorInstanceId: "cin_slack", stream: "messages" }, FIVE_MINUTES_AGO);
        return Promise.resolve();
      },
      () => parkSearchIndexDirtyScope(testScope, { connectorInstanceId: "cin_slack", stream: "messages" }).then(() => undefined)
    );
  } finally {
    closeDb();
  }
});

test("search index health reads real progress and blocked scopes (PostgreSQL)", { skip: POSTGRES_SKIP }, async () => {
  assert.ok(TEST_POSTGRES_URL);
  const databaseName = `pdpp_test_index_health_${randomBytes(4).toString("hex")}_1`;
  await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await assertReadout(
        async (updatedAt) => {
          await postgresQuery("DELETE FROM semantic_search_backfill_progress", []);
          await postgresQuery(
            `INSERT INTO semantic_search_backfill_progress
             (connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
             VALUES ('cin_slack', 'slack', 'messages', 'fp', 'm', 64, 'cosine', $1)`,
            [updatedAt]
          );
        },
        async () => {
          await postgresQuery("DELETE FROM semantic_search_backfill_progress", []);
        },
        () =>
          markSearchIndexDirtyPostgres(
            { query: (sql, params) => postgresQuery(sql, params) },
            { connectorId: "slack", connectorInstanceId: "cin_slack", stream: "messages" },
            FIVE_MINUTES_AGO
          ),
        () => parkSearchIndexDirtyScope(testScope, { connectorInstanceId: "cin_slack", stream: "messages" }).then(() => undefined)
      );
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
});

test("a stored index built by another model says what differs, shortened", async () => {
  configureSemanticBackend(makeStubBackend({ dimensions: 64 }));
  try {
    const stored = (over: Record<string, unknown>) =>
      Promise.resolve([
        { model_id: "model=/srv/models/old-minilm;dimensions=64;metric=cosine", dimensions: 64, distance_metric: "cosine", ...over },
      ] as never);
    const health = (rows: ReturnType<typeof stored>) =>
      computeSearchIndexHealth({
        listBacklog: () => Promise.resolve([]),
        now: () => NOW,
        readMetaIdentities: () => rows,
        readProgressUpdatedAt: () => Promise.resolve(null),
      });
    const result = await health(stored({}));
    assert.equal(result.kind, "broken");
    assert.ok(JSON.stringify(result).includes("built with old-minilm, now using "));
    assert.ok(!JSON.stringify(result).includes("/srv"));
  } finally {
    configureSemanticBackend(null);
  }
});
