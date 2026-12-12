// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { postgresReadSemanticStartupProof } from "../server/postgres-search.ts";
import { closePostgresStorage, getPostgresBulkPool, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { drainConnectorInstanceIndexWorkForTests, ingestRecord, maintainRecordIndexes } from "../server/records.ts";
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

test("PostgreSQL startup skips only an unchanged complete semantic proof", {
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
      try {
        configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
        await registerConnector(manifest, { backfillRetrievalIndexes: false });
        const ingested = await ingestRecord(
          { connector_id: connector, connector_instance_id: instance },
          { data: { id: "k1", subject: "ordinary fixture text" }, emitted_at: "2026-07-16T00:00:00.000Z", key: "k1", stream },
          { deferIndexes: true }
        );
        assert.equal(ingested.accepted, true);
        const run = (useStartupProof: boolean) => semanticIndexBackfillForManifest({
          manifest: { ...manifest, storage_binding: { connector_instance_id: instance } },
          orphanStreamCleanup: false,
          useStartupProof,
        });
        const read = () => postgresReadSemanticStartupProof(instance, stream);
        await run(false);
        const ordinaryVersion = (await read())?.version;
        assert.ok(ordinaryVersion);

        await postgresQuery("UPDATE version_counter SET max_version = $3::bigint WHERE connector_instance_id = $1 AND stream = $2",
          [instance, stream, "9007199254740993"]);
        const before = await read();
        assert.equal(before?.version, "9007199254740993");
        assert.equal(before?.verifiedVersion, null);

        __setSemanticRepairPhaseHookForTest((phase) => {
          if (phase === "after-verification") throw new Error("interrupt before publishing proof");
        });
        await assert.rejects(run(true), /interrupt before publishing proof/);
        assert.equal((await read())?.verifiedVersion, null, "interrupted proof is not published");
        __setSemanticRepairPhaseHookForTest(null);

        await run(true);
        assert.equal((await read())?.verifiedVersion, "9007199254740993");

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
              if (observe && /FROM (?:records|semantic_search_blob)\b/u.test(sql)) calls.push(sql);
              return Reflect.apply(query, undefined, [sql, ...params]);
            });
            return client;
          });
        });
        observe = true;
        await run(true);
        observe = false;
        assert.deepEqual(calls, [], "unchanged startup issued no canonical or semantic proof pages");

        // Restore the ordinary fixture's true counter after the deliberate BigInt exercise.
        await postgresQuery("UPDATE version_counter SET max_version = $3::bigint WHERE connector_instance_id = $1 AND stream = $2",
          [instance, stream, ordinaryVersion]);
        await run(true);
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
        const carried = await read();
        assert.ok(carried && carried.version !== ordinaryVersion);
        assert.equal(carried.verifiedVersion, carried.version);
        assert.equal(carried.verifiedDirtyRevision, carried.dirtyRevision);

        observe = true;
        await run(true);
        observe = false;
        assert.deepEqual(calls, [], "startup after ordinary ingest issued no proof pages");

        // No ingest or canonical version change: delete only this fixture's derived vector.
        await postgresQuery("DELETE FROM semantic_search_blob WHERE connector_instance_id = $1", [instance]);
        const invalidated = await read();
        assert.equal(invalidated?.version, carried.version);
        assert.equal(invalidated?.verifiedVersion, null);
        await run(true);
        const repaired = await postgresQuery("SELECT record_key FROM semantic_search_blob WHERE connector_instance_id = $1", [instance]);
        assert.deepEqual(repaired.rows.map((row) => row.record_key).sort(), ["k1", "k2", "k3"]);
        await run(true);

        // A durable write alone makes the proof stale, and interrupted derived
        // publication must not leave either a new proof or committed vector.
        const fourth = record("k4");
        const pending = await ingestRecord(target, fourth, { deferIndexes: true });
        assert.ok(pending.accepted && typeof pending.version === "number");
        const changed = await read();
        assert.ok(changed && changed.verifiedVersion !== changed.version);
        const primary = getPostgresPool();
        const mainConnect = primary.connect.bind(primary);
        t.mock.method(primary, "connect", (...args: unknown[]) => {
          if (args.length) return Reflect.apply(mainConnect, undefined, args);
          return mainConnect().then((client) => {
            const query = client.query.bind(client);
            t.mock.method(client, "query", (sql: string, ...params: unknown[]) => {
              if (typeof sql === "string" && sql.includes("WITH carry AS (")) {
                throw new Error("interrupt after vectors, before republishing proof");
              }
              return Reflect.apply(query, undefined, [sql, ...params]);
            });
            return client;
          });
        });
        await assert.rejects(maintainRecordIndexes(target, fourth, pending.version), /interrupt after vectors/);
        const interrupted = await read();
        assert.ok(interrupted && interrupted.verifiedVersion !== interrupted.version);
        const fourthVector = await postgresQuery("SELECT 1 FROM semantic_search_blob WHERE connector_instance_id = $1 AND record_key = $2",
          [instance, fourth.key]);
        assert.equal(fourthVector.rowCount, 0);
      } finally {
        t.mock.restoreAll();
        __setSemanticRepairPhaseHookForTest(null);
        configureSemanticBackend(null);
        closeDb();
      }
    }
  );
});
