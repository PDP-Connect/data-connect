// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// PostgreSQL side of manifest-derived-repair-plan.test.ts for the one part that reads stored state: a
// version-only publication skips a stream only when its stored index metadata matches the declared fields.
// A missing or stale metadata row (a failed or lost build) must queue the repair.

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { reconcileConnectorSummaryEvidence } from "../server/connector-summary-evidence-engine.ts";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { fingerprintSearchFields } from "../server/search-field-fingerprint.ts";
import { lexicalIndexFingerprint } from "../server/search-words.ts";
import { backendStorageIdentity, configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { createPostgresConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { systemScope } from "../server/person-scope.ts";
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

const CONNECTOR_ID = "derived-plan-probe-pg";
const INSTANCE_ID = "cin_derived_plan_probe_pg";

function manifestOf(version: string) {
  const stream = (name: string, search: Record<string, string[]>) => ({
    cursor_field: "at",
    name,
    primary_key: ["id"],
    query: { search },
    schema: {
      properties: { at: { format: "date-time", type: "string" }, body: { type: "string" }, id: { type: "string" } },
      required: ["id"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "append_only",
  });
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: CONNECTOR_ID,
      display_name: "Derived plan probe",
      manifest_uri: `https://registry.pdpp.dev/connectors/${CONNECTOR_ID}`,
      protocol_version: "0.1.0",
      streams: [
        stream("messages", { lexical_fields: ["body"], semantic_fields: ["body"] }),
        stream("notes", { lexical_fields: ["body"] }),
      ],
      version,
    },
    { sourceId: `https://registry.pdpp.dev/connectors/${CONNECTOR_ID}` }
  );
}

const levelEvidence = () => reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);

const publish = (version: string) =>
  registerConnector(manifestOf(version), { queueDerivedRepair: true, skipDerivedRepair: true });

async function queued(): Promise<string[]> {
  const rows = await postgresQuery<{ stream: string }>(
    "SELECT stream FROM search_index_dirty WHERE connector_id = $1 AND dirty <> 0 ORDER BY stream",
    [CONNECTOR_ID]
  );
  return rows.rows.map((row) => row.stream);
}

async function clearQueues(): Promise<void> {
  await postgresQuery("DELETE FROM search_index_dirty WHERE connector_id = $1", [CONNECTOR_ID]);
  await postgresQuery("DELETE FROM record_derived_repair_pending WHERE connector_id = $1", [CONNECTOR_ID]);
}

const lexicalMeta = (stream: string, fingerprint: string) =>
  postgresQuery(
    `INSERT INTO lexical_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, updated_at)
     VALUES($1, $2, $3, $4, $5)
     ON CONFLICT(connector_instance_id, stream) DO UPDATE SET fields_fingerprint = EXCLUDED.fields_fingerprint`,
    [CONNECTOR_ID, INSTANCE_ID, stream, fingerprint, new Date().toISOString()]
  );

const semanticMeta = (stream: string, fingerprint: string, backend: ReturnType<typeof makeStubBackend>) =>
  postgresQuery(
    `INSERT INTO semantic_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
     VALUES($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(connector_instance_id, stream) DO UPDATE SET fields_fingerprint = EXCLUDED.fields_fingerprint`,
    [
      CONNECTOR_ID,
      INSTANCE_ID,
      stream,
      fingerprint,
      backendStorageIdentity(backend),
      backend.dimensions(),
      backend.distanceMetric(),
      new Date().toISOString(),
    ]
  );

async function withInstalled(body: () => Promise<void>): Promise<void> {
  const url = configuredPostgresTestUrl;
  assert.ok(url);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: url,
      databaseName: `pdpp_test_derived_plan_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}_1`,
    },
    async (databaseUrl) => {
      initDb(":memory:");
      try {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await publish("1.0.0");
        const now = "2026-12-01T00:00:00.000Z";
        await createPostgresConnectorInstanceStore().upsert({
          connectorId: CONNECTOR_ID,
          connectorInstanceId: INSTANCE_ID,
          createdAt: now,
          displayName: "Probe",
          ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
          sourceBinding: { account: INSTANCE_ID },
          sourceBindingKey: INSTANCE_ID,
          sourceKind: "account",
          status: "active",
          updatedAt: now,
        } as never);
        for (const stream of ["messages", "notes"]) {
          await ingestRecord(
            { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID },
            {
              data: { at: now, body: "text", id: `${stream}-1` },
              emitted_at: now,
              key: `${stream}-1`,
              stream,
            },
            { deferIndexes: true }
          );
        }
        // The sweep has given the connection its summary evidence row, level with the manifest generation.
        await levelEvidence();
        await clearQueues();
        await body();
      } finally {
        configureSemanticBackend(null);
        await closePostgresStorage();
        closeDb();
      }
    }
  );
}

if (configuredPostgresTestUrl) {
  test("PostgreSQL: a version-only update queues a stream whose lexical index metadata is missing or stale, and skips a matching one", async () => {
    await withInstalled(async () => {
      await lexicalMeta("messages", lexicalIndexFingerprint(["body"]));
      await publish("1.0.1");
      assert.deepEqual(await queued(), ["notes"], "notes has records and no metadata row");

      await clearQueues();
      await lexicalMeta("notes", lexicalIndexFingerprint(["subject"]));
      await levelEvidence(); // the sweep has absorbed the earlier publication
      await publish("1.0.2");
      assert.deepEqual(await queued(), ["notes"], "notes has a stale fields fingerprint");

      await clearQueues();
      await lexicalMeta("notes", lexicalIndexFingerprint(["body"]));
      await levelEvidence();
      await publish("1.0.3");
      assert.deepEqual(await queued(), [], "matching metadata: nothing to redo");

      await clearQueues();
      await lexicalMeta("notes", fingerprintSearchFields(["body"]));
      await levelEvidence();
      await publish("1.0.4");
      assert.deepEqual(await queued(), [], "only the words are old: the start of the server replaces them");
    });
  });

  test("PostgreSQL: a connection with no summary evidence row is not skipped, and is again once the row is level", async () => {
    await withInstalled(async () => {
      await lexicalMeta("messages", lexicalIndexFingerprint(["body"]));
      await lexicalMeta("notes", lexicalIndexFingerprint(["body"]));
      const removed = await postgresQuery("DELETE FROM connector_summary_evidence WHERE connector_instance_id = $1", [
        INSTANCE_ID,
      ]);
      assert.equal(removed.rowCount, 1, "the seeded connection had an evidence row, now removed");
      await publish("1.0.1");
      assert.deepEqual(await queued(), ["messages", "notes"], "a missing evidence row counts as lagging");

      await clearQueues();
      await levelEvidence();
      await publish("1.0.2");
      assert.deepEqual(await queued(), [], "level evidence and matching metadata: skipped");
    });
  });

  test("PostgreSQL: with a semantic backend, missing or stale semantic metadata is queued and a matching row is not", async () => {
    const backend = makeStubBackend();
    configureSemanticBackend(backend);
    await withInstalled(async () => {
      await lexicalMeta("messages", lexicalIndexFingerprint(["body"]));
      await lexicalMeta("notes", lexicalIndexFingerprint(["body"]));
      await publish("1.0.1");
      assert.deepEqual(await queued(), ["messages"], "no semantic metadata row");

      await clearQueues();
      await semanticMeta("messages", fingerprintSearchFields(["subject"]), backend);
      await levelEvidence();
      await publish("1.0.2");
      assert.deepEqual(await queued(), ["messages"], "model matches, fields fingerprint stale");

      await clearQueues();
      await semanticMeta("messages", fingerprintSearchFields(["body"]), backend);
      await levelEvidence();
      await publish("1.0.3");
      assert.deepEqual(await queued(), [], "built by the configured backend for these fields");
    });
  });
} else {
  test("PostgreSQL derived repair plan", { skip: "PDPP_TEST_POSTGRES_URL is unset" }, () => {
    // skipped: no PostgreSQL test database in this profile
  });
}
