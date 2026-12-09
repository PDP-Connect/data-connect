// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A publication queues column repair and search re-checks only for streams whose
// derived inputs it changes. A new version with the same fields queues nothing,
// so an update does not read every record of the source for no reason.

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { reconcileConnectorSummaryEvidence } from "../server/connector-summary-evidence-engine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { ingestRecord } from "../server/records.ts";
import { fingerprintSearchFields } from "../server/search-field-fingerprint.ts";
import { backendStorageIdentity, configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { systemScope } from "../server/person-scope.ts";
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

const CONNECTOR_ID = "derived-plan-probe";
const INSTANCE_ID = "cin_derived_plan_probe_a";

interface StreamSpec {
  cursor?: string;
  lexical?: string[];
  name: string;
  semantic?: string[];
}

function manifestOf(version: string, streams: StreamSpec[]) {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: CONNECTOR_ID,
      display_name: "Derived plan probe",
      manifest_uri: `https://registry.pdpp.dev/connectors/${CONNECTOR_ID}`,
      protocol_version: "0.1.0",
      streams: streams.map((stream) => ({
        ...(stream.cursor ? { cursor_field: stream.cursor } : {}),
        name: stream.name,
        primary_key: ["id"],
        query: {
          search: {
            ...(stream.lexical ? { lexical_fields: stream.lexical } : {}),
            ...(stream.semantic ? { semantic_fields: stream.semantic } : {}),
          },
        },
        schema: {
          properties: {
            id: { type: "string" },
            subject: { format: "date-time", type: "string" },
            body: { type: "string" },
            at: { format: "date-time", type: "string" },
          },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "append_only",
      })),
      version,
    },
    { sourceId: `https://registry.pdpp.dev/connectors/${CONNECTOR_ID}` }
  );
}

const publish = (version: string, streams: StreamSpec[]) =>
  registerConnector(manifestOf(version, streams), { queueDerivedRepair: true, skipDerivedRepair: true });

const queued = () => ({
  columns: getDb()
    .prepare("SELECT stream FROM record_derived_repair_pending WHERE connector_id = ? ORDER BY stream")
    .all<{ stream: string }>(CONNECTOR_ID)
    .map((row) => row.stream),
  search: getDb()
    .prepare("SELECT stream FROM search_index_dirty WHERE connector_id = ? AND dirty <> 0 ORDER BY stream")
    .all<{ stream: string }>(CONNECTOR_ID)
    .map((row) => row.stream),
});

function clearQueues() {
  getDb().prepare("DELETE FROM record_derived_repair_pending WHERE connector_id = ?").run(CONNECTOR_ID);
  getDb().prepare("DELETE FROM search_index_dirty WHERE connector_id = ?").run(CONNECTOR_ID);
}

const levelEvidence = () => reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);

const STREAMS: StreamSpec[] = [
  { cursor: "at", lexical: ["subject", "body"], name: "messages", semantic: ["body"] },
  { cursor: "at", lexical: ["subject"], name: "notes" },
  { name: "plain" },
];

async function withInstalled<T>(body: () => Promise<T>): Promise<T> {
  initDb(":memory:");
  try {
    await publish("1.0.0", STREAMS);
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name,
           source_kind, source_binding_key, created_at, updated_at)
         VALUES(?, 'owner', ?, 'Probe', 'account', ?, ?, ?)`
      )
      .run(INSTANCE_ID, CONNECTOR_ID, INSTANCE_ID, now, now);
    assert.deepEqual(queued(), { columns: [], search: [] }, "no instance existed at the first publication");
    // The sweep has given the connection its summary evidence row, level with the manifest generation.
    await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
    clearQueues();
    return await body();
  } finally {
    closeDb();
  }
}

test("a new version with the same derived inputs queues no repair and no index re-check", async () => {
  await withInstalled(async () => {
    await publish("1.0.1", STREAMS);
    assert.equal(
      getDb()
        .prepare("SELECT manifest->>'version' AS version FROM connectors WHERE connector_id = ?")
        .get<{ version: string }>(CONNECTOR_ID)?.version,
      "1.0.1",
      "the update itself was applied"
    );
    assert.deepEqual(queued(), { columns: [], search: [] });
  });
});

test("changing one lexical field queues exactly that stream, for columns not at all", async () => {
  await withInstalled(async () => {
    await publish("1.0.1", [
      STREAMS[0] as StreamSpec,
      { ...(STREAMS[1] as StreamSpec), lexical: ["body"] },
      STREAMS[2] as StreamSpec,
    ]);
    assert.deepEqual(queued(), { columns: [], search: ["notes"] });
  });
});

test("changing a cursor queues that stream's columns and nothing else", async () => {
  await withInstalled(async () => {
    await publish("1.0.1", [
      { ...(STREAMS[0] as StreamSpec), cursor: "subject" },
      STREAMS[1] as StreamSpec,
      STREAMS[2] as StreamSpec,
    ]);
    assert.deepEqual(queued(), { columns: ["messages"], search: [] });
  });
});

test("a new stream is queued as before; a search-less new stream queues columns only", async () => {
  await withInstalled(async () => {
    await publish("1.0.1", [...STREAMS, { lexical: ["subject"], name: "fresh" }, { name: "fresh_plain" }]);
    assert.deepEqual(queued(), { columns: ["fresh", "fresh_plain"], search: ["fresh"] });
  });
});

test("a stream that loses its last search field is queued so its index is removed", async () => {
  await withInstalled(async () => {
    await publish("1.0.1", [{ cursor: "at", name: "messages" }, STREAMS[1] as StreamSpec, STREAMS[2] as StreamSpec]);
    assert.deepEqual(queued(), { columns: [], search: ["messages"] });
  });
});

test("the order of declared fields is not a change", async () => {
  await withInstalled(async () => {
    await publish("1.0.1", [
      { cursor: "at", lexical: ["body", "subject"], name: "messages", semantic: ["body"] },
      STREAMS[1] as StreamSpec,
      STREAMS[2] as StreamSpec,
    ]);
    assert.deepEqual(queued(), { columns: [], search: [] });
  });
});

test("a connection whose saved state lags an earlier publication queues the full repair, as before the skip", async () => {
  await withInstalled(async () => {
    await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
    // An earlier publication advanced the generation; nothing has absorbed it yet.
    await publish("1.0.1", STREAMS);
    assert.deepEqual(queued(), { columns: [], search: [] }, "a level connection skips");

    await publish("1.0.2", STREAMS);
    assert.deepEqual(
      queued(),
      { columns: ["messages", "notes", "plain"], search: ["messages", "notes"] },
      "the lagging connection is not skipped: its earlier repair may have been lost"
    );

    // Once the sweep's recount brings the evidence level, the skip applies again.
    clearQueues();
    await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
    await publish("1.0.3", STREAMS);
    assert.deepEqual(queued(), { columns: [], search: [] });
  });
});

test("a connection with no summary evidence row is not skipped: nothing proves an earlier publication was absorbed", async () => {
  await withInstalled(async () => {
    assert.equal(
      getDb()
        .prepare("DELETE FROM connector_summary_evidence WHERE connector_instance_id = ?")
        .run(INSTANCE_ID).changes,
      1,
      "the seeded connection had an evidence row, now removed"
    );
    await publish("1.0.1", STREAMS);
    assert.deepEqual(
      queued(),
      { columns: ["messages", "notes", "plain"], search: ["messages", "notes"] },
      "a missing evidence row counts as lagging, so the publication repairs as it did before the skip"
    );

    // Once the sweep writes the row at the current generation, the skip applies again.
    clearQueues();
    await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
    await publish("1.0.2", STREAMS);
    assert.deepEqual(queued(), { columns: [], search: [] });
  });
});

test("a semantic index built by another model is queued even when no field changed; a matching one is not", async () => {
  const backend = makeStubBackend();
  configureSemanticBackend(backend);
  try {
    await withInstalled(async () => {
      const meta = (modelId: string) =>
        getDb()
          .prepare(
            `INSERT OR REPLACE INTO semantic_search_meta(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
             VALUES(?, ?, 'messages', '["body"]', ?, ?, ?, ?)`
          )
          .run(INSTANCE_ID, CONNECTOR_ID, modelId, backend.dimensions(), backend.distanceMetric(), new Date().toISOString());

      meta(backendStorageIdentity(backend));
      await publish("1.0.1", STREAMS);
      assert.deepEqual(queued(), { columns: [], search: [] }, "built by the configured backend: nothing to redo");

      meta("model=some-older-model;dimensions=64;metric=cosine");
      await levelEvidence(); // the sweep has absorbed the first publication
      await publish("1.0.2", STREAMS);
      assert.deepEqual(queued(), { columns: [], search: ["messages"] }, "only the stream built by another model, no record read");
    });
  } finally {
    configureSemanticBackend(null);
  }
});

// Skipping is only right when the stored index metadata says the declared fields were built. A failed or lost
// build leaves a missing or stale metadata row, and a version-only publication used to queue the repair that
// rebuilds it.

async function addRecords(stream: string, count: number) {
  for (let index = 0; index < count; index += 1) {
    await ingestRecord(
      { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID },
      {
        data: { at: "2026-12-01T00:00:00.000Z", body: `body ${index}`, id: `${stream}-${index}`, subject: `subject ${index}` },
        emitted_at: "2026-12-01T00:00:00.000Z",
        key: `${stream}-${index}`,
        stream,
      },
      { deferIndexes: true }
    );
  }
}

const lexicalMeta = (stream: string, fingerprint: string) =>
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO lexical_search_meta(connector_instance_id, connector_id, stream, fields_fingerprint, updated_at)
       VALUES(?, ?, ?, ?, ?)`
    )
    .run(INSTANCE_ID, CONNECTOR_ID, stream, fingerprint, new Date().toISOString());

const semanticMeta = (stream: string, fingerprint: string, backend: ReturnType<typeof makeStubBackend>) =>
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO semantic_search_meta(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      INSTANCE_ID,
      CONNECTOR_ID,
      stream,
      fingerprint,
      backendStorageIdentity(backend),
      backend.dimensions(),
      backend.distanceMetric(),
      new Date().toISOString()
    );

async function withRecords<T>(body: () => Promise<T>): Promise<T> {
  return await withInstalled(async () => {
    await addRecords("messages", 3);
    await addRecords("notes", 3);
    clearQueues();
    return await body();
  });
}

test("a stream with records but no lexical index metadata is queued by a version-only update", async () => {
  await withRecords(async () => {
    lexicalMeta("messages", fingerprintSearchFields(["subject", "body"]));
    // `notes` has records and declares lexical fields, but its index build left no metadata row.
    await publish("1.0.1", STREAMS);
    assert.deepEqual(queued(), { columns: [], search: ["notes"] });
  });
});

test("a stream whose lexical index metadata carries another fields fingerprint is queued by a version-only update", async () => {
  await withRecords(async () => {
    lexicalMeta("messages", fingerprintSearchFields(["subject", "body"]));
    lexicalMeta("notes", fingerprintSearchFields(["body"]));
    await publish("1.0.1", STREAMS);
    assert.deepEqual(queued(), { columns: [], search: ["notes"] });
  });
});

test("matching lexical index metadata still skips, and a stream with no records is not queued for missing metadata", async () => {
  await withRecords(async () => {
    lexicalMeta("messages", fingerprintSearchFields(["subject", "body"]));
    lexicalMeta("notes", fingerprintSearchFields(["subject"]));
    await publish("1.0.1", STREAMS);
    assert.deepEqual(queued(), { columns: [], search: [] });
    await levelEvidence();
    await publish("1.0.2", [...STREAMS, { lexical: ["subject"], name: "empty" }]);
    assert.deepEqual(queued(), { columns: ["empty"], search: ["empty"] }, "only the new stream, as before; the others stay skipped");
  });
});

test("with a semantic backend, missing or stale semantic metadata is queued and a matching row is not", async () => {
  const backend = makeStubBackend();
  configureSemanticBackend(backend);
  try {
    await withRecords(async () => {
      lexicalMeta("messages", fingerprintSearchFields(["subject", "body"]));
      lexicalMeta("notes", fingerprintSearchFields(["subject"]));

      await publish("1.0.1", STREAMS);
      assert.deepEqual(queued(), { columns: [], search: ["messages"] }, "records, semantic fields declared, no semantic metadata row");

      clearQueues();
      semanticMeta("messages", fingerprintSearchFields(["subject"]), backend);
      await levelEvidence();
      await publish("1.0.2", STREAMS);
      assert.deepEqual(queued(), { columns: [], search: ["messages"] }, "the model matches but the fields fingerprint is stale");

      clearQueues();
      semanticMeta("messages", fingerprintSearchFields(["body"]), backend);
      await levelEvidence();
      await publish("1.0.3", STREAMS);
      assert.deepEqual(queued(), { columns: [], search: [] }, "built by the configured backend for these fields: nothing to redo");
    });
  } finally {
    configureSemanticBackend(null);
  }
});

test("without a semantic backend, absent semantic metadata is expected and queues nothing", async () => {
  await withRecords(async () => {
    lexicalMeta("messages", fingerprintSearchFields(["subject", "body"]));
    lexicalMeta("notes", fingerprintSearchFields(["subject"]));
    await publish("1.0.1", STREAMS);
    assert.deepEqual(queued(), { columns: [], search: [] });
  });
});
