// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, getPostgresBulkPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { createAlreadyAdmittedTestDatabaseChildAttachment } from "../server/postgres-test-database-guard.ts";
import { drainConnectorInstanceIndexWorkForTests, ingestRecord } from "../server/records.ts";
import {
  __setSemanticRepairPhaseHookForTest, configureSemanticBackend, makeStubBackend, semanticIndexBackfillForManifest,
} from "../server/search-semantic.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const connector = "semantic-startup-proof-fixture";
const instance = "cin_startup_proof";
const stream = "items";
const manifest = withFixtureSourceDeclaration({
  capabilities: { human_interaction: [] },
  connector_id: connector,
  display_name: connector,
  manifest_uri: `https://sources.example/${connector}`,
  protocol_version: "0.1.0",
  streams: [{
    name: stream,
    primary_key: ["id"],
    query: { search: { lexical_fields: ["subject"], semantic_fields: ["subject"] } },
    schema: {
      properties: { id: { type: "string" }, subject: { type: "string" } },
      required: ["id", "subject"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  }],
  version: "0.1.0",
}, { sourceId: `https://sources.example/${connector}` });

test("PostgreSQL startup reads only what is above the saved position", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
  timeout: 60_000,
}, async (t) => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_sem_start_proof_${process.pid}_${Date.now().toString(36)}`,
    },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const restart = await createAlreadyAdmittedTestDatabaseChildAttachment(databaseUrl);
      try {
        configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
        await registerConnector(manifest, { backfillRetrievalIndexes: false });
        const ingested = await ingestRecord(
          { connector_id: connector, connector_instance_id: instance },
          { data: { id: "k1", subject: "ordinary fixture text" }, emitted_at: "2026-07-16T00:00:00.000Z", key: "k1", stream },
          { deferIndexes: true }
        );
        assert.equal(ingested.accepted, true);
        const run = () => semanticIndexBackfillForManifest({
          manifest: { ...manifest, storage_binding: { connector_instance_id: instance } },
          orphanStreamCleanup: false,
        });
        const read = async () => {
          const { rows } = await postgresQuery<{ newest: string; position: string | null }>(
            `SELECT c.max_version::text AS newest, m.indexed_through_version::text AS position
               FROM version_counter c
               LEFT JOIN semantic_search_meta m USING (connector_instance_id, stream)
              WHERE c.connector_instance_id = $1 AND c.stream = $2`,
            [instance, stream]
          );
          return rows[0];
        };

        __setSemanticRepairPhaseHookForTest((phase) => {
          if (phase === "after-verification") throw new Error("interrupt before the finished mark");
        });
        await assert.rejects(run(), /interrupt before the finished mark/);
        assert.equal((await read())?.position, null, "an interrupted pass has no finished mark");
        __setSemanticRepairPhaseHookForTest(null);

        await run();
        const first = await read();
        assert.ok(first && first.position === first.newest);

        const pool = getPostgresBulkPool();
        const connect = pool.connect.bind(pool);
        const calls: string[] = [];
        let observe = false;
        t.mock.method(pool, "connect", (...args: unknown[]) => {
          // pg's own Pool.query uses an internal callback-based connect.
          if (args.length) return Reflect.apply(connect, undefined, args);
          return connect().then((client) => {
            const query = client.query.bind(client);
            t.mock.method(client, "query", (sql: string, ...params: unknown[]) => {
              if (observe && /record_json|FROM semantic_search_blob\b/u.test(sql)) calls.push(sql);
              return Reflect.apply(query, undefined, [sql, ...params]);
            });
            return client;
          });
        });
        observe = true;
        await run();
        observe = false;
        assert.deepEqual(calls, [], "unchanged startup read no records and no entries");

        const target = { connector_id: connector, connector_instance_id: instance };
        const record = (key: string) => ({
          data: { id: key, subject: `ordinary sync ${key}` },
          emitted_at: "2026-07-16T00:00:00.000Z",
          key,
          stream,
        });
        assert.equal((await ingestRecord(target, record("k2"))).accepted, true);
        assert.equal((await ingestRecord(target, record("k3"))).accepted, true);
        await drainConnectorInstanceIndexWorkForTests();
        await run();
        const carried = await read();
        assert.ok(carried && carried.newest !== first.newest);
        assert.equal(carried.position, carried.newest);

        observe = true;
        await run();
        observe = false;
        assert.deepEqual(calls, [], "startup after ordinary ingest read no records and no entries");

        // No ingest or canonical version change: delete only this fixture's derived vector.
        await postgresQuery("DELETE FROM semantic_search_blob WHERE connector_instance_id = $1", [instance]);
        const invalidated = await read();
        assert.equal(invalidated?.newest, carried.newest);
        assert.equal(invalidated?.position, null, "entries changed by something else end the position");
        await run();
        const repaired = await postgresQuery("SELECT record_key FROM semantic_search_blob WHERE connector_instance_id = $1", [instance]);
        assert.deepEqual(repaired.rows.map((row) => row.record_key).sort(), ["k1", "k2", "k3"]);
        await run();

        // The same while an older server runs: its trigger function does not end the position, the next start does.
        await postgresQuery(
          `CREATE OR REPLACE FUNCTION pdpp_invalidate_semantic_proof() RETURNS trigger AS $$ BEGIN RETURN NULL; END; $$ LANGUAGE plpgsql`
        );
        await postgresQuery("DELETE FROM semantic_search_blob WHERE connector_instance_id = $1 AND record_key = 'k2'", [instance]);
        assert.ok((await read())?.position);
        await closePostgresStorage();
        await initPostgresStorage(
          { backend: "postgres", databaseUrl },
          { testOnlyAlreadyAdmittedChildAttachment: restart }
        );
        assert.equal((await read())?.position, null);
        await run();
        const restored = await postgresQuery("SELECT record_key FROM semantic_search_blob WHERE connector_instance_id = $1", [instance]);
        assert.deepEqual(restored.rows.map((row) => row.record_key).sort(), ["k1", "k2", "k3"]);

        // A save whose index write did not happen: only that record is read.
        const pending = await ingestRecord(target, record("k4"), { deferIndexes: true });
        assert.equal(pending.accepted, true);
        const changed = await read();
        assert.ok(changed && changed.position !== changed.newest);
        const pages: string[] = [];
        __setSemanticRepairPhaseHookForTest((phase) => {
          pages.push(phase);
        });
        await run();
        assert.ok(!pages.includes("before-progress-upsert"), "no pass from the first record");
        const caughtUp = await read();
        assert.equal(caughtUp?.position, changed.newest);
      } finally {
        t.mock.restoreAll();
        __setSemanticRepairPhaseHookForTest(null);
        configureSemanticBackend(null);
        closeDb();
      }
    }
  );
});
