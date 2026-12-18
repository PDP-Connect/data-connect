// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Polyfill manifest reconciliation must invalidate prior-shape records on
 * the narrow seed/reference-fixture → polyfill transition, and MUST preserve
 * records on every other manifest evolution. The trust contract is at
 * openspec/changes/reconcile-invalidates-stale-records/.
 *
 * The motivating bug: `pdpp seed` registers reference fixture manifests
 * under the same connector_id as the shipped polyfill manifests and emits
 * seed-fake records (Taylor Swift, Adele, etc.). Without invalidation, the
 * next reference startup overwrites the persisted manifest with the
 * polyfill version but leaves the seed-fake records sitting in the RS,
 * where the dashboard advertises them as fresh real data.
 *
 * The opposite failure mode is just as bad: deleting an owner's real
 * records on every ordinary manifest update (semantic_fields, descriptions,
 * range filters, view additions). The fingerprint-gated transition keeps
 * the destructive path narrow.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  getConnectorManifest as getConnectorManifestUntyped,
  registerConnector as registerConnectorUntyped,
} from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { reconcilePolyfillManifests } from "../server/polyfill-manifest-reconcile.ts";
import {
  deleteAllRecordsForConnector as deleteAllRecordsForConnectorUntyped,
  ingestRecord as ingestRecordUntyped,
} from "../server/records.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { installCollectionProfiles, readCollectionProfileFixture } from "./helpers/installed-collection-profiles.ts";

const REGEXP_1 = /seed-flip/;
const REGEXP_2 = /2 record/;
const REGEXP_3 = /seed-flip/;

// server/auth.ts (registerConnector, getConnectorManifest) and
// server/records.js (ingestRecord) are untyped JS (allowJs,
// checkJs:false). This suite's manifests are deep, deliberately-mutated
// fixture literals (see referenceFixtureManifest/shippedPolyfillManifest
// below) so `Manifest` is intentionally loose (`[key: string]: unknown`)
// rather than mirroring the full protocol schema.
interface Manifest {
  capabilities?: {
    public_listing?: { tier?: "supported" | "preview" | "development" };
    [key: string]: unknown;
  };
  connector_id: string;
  streams: { name: string; query?: Record<string, unknown>; [key: string]: unknown }[];
  [key: string]: unknown;
}

const registerConnector = registerConnectorUntyped as (
  manifest: Manifest,
  options?: { backfillRetrievalIndexes?: boolean }
) => Promise<unknown>;
const getConnectorManifest = getConnectorManifestUntyped as (connectorId: string) => Promise<Manifest | null>;
const ingestRecord = ingestRecordUntyped as (
  connectorId: string,
  record: { stream: string; key: string; data: Record<string, unknown>; emitted_at: string }
) => Promise<unknown>;
const ingestRecordForInstance = ingestRecordUntyped as (
  storageTarget: { connector_id: string; connector_instance_id: string },
  record: { stream: string; key: string; data: Record<string, unknown>; emitted_at: string }
) => Promise<unknown>;

const deleteAllRecordsForConnector = deleteAllRecordsForConnectorUntyped as (
  connectorId: string
) => Promise<{ deletedCount: number; streams: string[] }>;

const CONNECTOR_ID = "seed-flip";

/**
 * Seed one stream's full lexical+semantic projection footprint under BOTH
 * semantic index kinds: lexical index/meta, semantic meta/backfill, a blob
 * row, a rowid+vec pair, and a vec-only orphan with no rowid sidecar.
 */
function seedSearchProjectionRows(instanceId: string, stream: string): void {
  const db = getDb();
  const scopeKey = JSON.stringify([stream, "name"]);
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS semantic_search_vec USING vec0(
       connector_instance_id TEXT PARTITION KEY,
       connector_id TEXT,
       scope_key TEXT,
       +record_key TEXT,
       embedding FLOAT[3] distance_metric=cosine
     )`
  );
  db.prepare(
    `INSERT INTO lexical_search_index (connector_id, connector_instance_id, stream, record_key, field, text)
     VALUES (?, ?, ?, 'gone:1', 'name', 'stale')`
  ).run(CONNECTOR_ID, instanceId, stream);
  db.prepare(
    `INSERT INTO lexical_search_meta (connector_id, connector_instance_id, stream, fields_fingerprint)
     VALUES (?, ?, ?, 'fp') ON CONFLICT DO NOTHING`
  ).run(CONNECTOR_ID, instanceId, stream);
  for (const table of ["semantic_search_meta", "semantic_search_backfill_progress"]) {
    db.prepare(
      `INSERT INTO ${table} (connector_id, connector_instance_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
       VALUES (?, ?, ?, 'fp', 'model', 3, 'cosine', '2026-06-01T00:00:00Z') ON CONFLICT DO NOTHING`
    ).run(CONNECTOR_ID, instanceId, stream);
  }
  db.prepare(
    `INSERT INTO semantic_search_blob (connector_instance_id, connector_id, scope_key, record_key, embedding)
     VALUES (?, ?, ?, 'gone:1', ?) ON CONFLICT DO NOTHING`
  ).run(instanceId, CONNECTOR_ID, scopeKey, Buffer.from(new Float32Array([1, 0, 0]).buffer));
  const vecCount = (
    db
      .prepare("SELECT COUNT(*) AS n FROM semantic_search_vec WHERE connector_instance_id = ? AND scope_key = ?")
      .get(instanceId, scopeKey) as { n: number }
  ).n;
  if (vecCount === 0) {
    const info = db
      .prepare(
        "INSERT INTO semantic_search_vec (connector_instance_id, connector_id, scope_key, record_key, embedding) VALUES (?, ?, ?, 'gone:1', ?)"
      )
      .run(instanceId, CONNECTOR_ID, scopeKey, Buffer.from(new Float32Array([1, 0, 0]).buffer));
    db.prepare(
      `INSERT INTO semantic_search_rowid (connector_instance_id, connector_id, scope_key, record_key, rowid)
       VALUES (?, ?, ?, 'gone:1', ?) ON CONFLICT DO NOTHING`
    ).run(instanceId, CONNECTOR_ID, scopeKey, Number(info.lastInsertRowid));
    // Vec-only orphan: no rowid sidecar row names it.
    db.prepare(
      "INSERT INTO semantic_search_vec (connector_instance_id, connector_id, scope_key, record_key, embedding) VALUES (?, ?, ?, 'orphan:1', ?)"
    ).run(instanceId, CONNECTOR_ID, scopeKey, Buffer.from(new Float32Array([0, 1, 0]).buffer));
  }
}

function searchProjectionRowCount(instanceId: string): number {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM lexical_search_index WHERE connector_instance_id = ?)
            + (SELECT COUNT(*) FROM lexical_search_meta WHERE connector_instance_id = ?)
            + (SELECT COUNT(*) FROM semantic_search_meta WHERE connector_instance_id = ?)
            + (SELECT COUNT(*) FROM semantic_search_backfill_progress WHERE connector_instance_id = ?)
            + (SELECT COUNT(*) FROM semantic_search_blob WHERE connector_instance_id = ?)
            + (SELECT COUNT(*) FROM semantic_search_rowid WHERE connector_instance_id = ?)
            + (SELECT COUNT(*) FROM semantic_search_vec WHERE connector_instance_id = ?) AS n`
    )
    .get(instanceId, instanceId, instanceId, instanceId, instanceId, instanceId, instanceId) as { n: number };
  return row.n;
}

function referenceFixtureManifest(overrides: Partial<Manifest> = {}): Manifest {
  return withFixtureSourceDeclaration({
    connector_id: CONNECTOR_ID,
    connector_key: CONNECTOR_ID,
    display_name: "Seed flip fixture (reference shape)",
    manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    runtime_requirements: { bindings: { network: { required: true } } },
    streams: [
      {
        cursor_field: "source_updated_at",
        name: "top_artists",
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            source_updated_at: { format: "date-time", type: "string" },
          },
          required: ["id", "source_updated_at"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
    ...overrides,
  });
}

function shippedPolyfillManifest(overrides: Partial<Manifest> = {}): Manifest {
  // Same connector_id but different (version, sorted-stream-names)
  // fingerprint, matching the real spotify reference→polyfill drift shape.
  return withFixtureSourceDeclaration({
    connector_id: CONNECTOR_ID,
    connector_key: CONNECTOR_ID,
    display_name: "Seed flip fixture (polyfill shape)",
    manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    runtime_requirements: { bindings: { network: { required: true } } },
    streams: [
      {
        cursor_field: "source_updated_at",
        name: "top_artists",
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            source_updated_at: { format: "date-time", type: "string" },
          },
          required: ["id", "source_updated_at"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
      {
        cursor_field: "saved_at",
        name: "saved_tracks",
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            saved_at: { format: "date-time", type: "string" },
          },
          required: ["id", "saved_at"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "0.1.0",
    ...overrides,
  });
}

function withTmpDb(fn: (ctx: { dir: string }) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdpp-reconcile-invalidate-"));
    initDb(join(dir, "pdpp.sqlite"));
    try {
      await fn({ dir });
    } finally {
      closeDb();
      rmSync(dir, { force: true, recursive: true });
    }
  };
}

function writeManifestsDir(rootDir: string, subdir: string, manifests: Record<string, Manifest>): string {
  const dir = join(rootDir, subdir);
  mkdirSync(dir, { recursive: true });
  for (const [filename, manifest] of Object.entries(manifests)) {
    writeFileSync(join(dir, filename), JSON.stringify(manifest, null, 2));
  }
  return dir;
}

function recordCount(connectorId: string): number {
  const row = getDb().prepare("SELECT COUNT(*) AS count FROM records WHERE connector_id = ?").get(connectorId) as {
    count: number;
  };
  return row.count;
}

function recordKeys(connectorId: string): string[] {
  return (
    getDb()
      .prepare("SELECT record_key FROM records WHERE connector_id = ? ORDER BY record_key ASC")
      .all(connectorId) as { record_key: string }[]
  ).map((row) => row.record_key);
}

async function mustGetConnectorManifest(connectorId: string): Promise<Manifest> {
  const persisted = await getConnectorManifest(connectorId);
  assert.ok(persisted, `expected a persisted manifest for ${connectorId}`);
  return persisted;
}

function mustFirstStream(manifest: Manifest): {
  name: string;
  query?: Record<string, unknown>;
  [key: string]: unknown;
} {
  // biome-ignore lint/style/useDestructuring: Indexed access expresses the protocol field position under test.
  const stream = manifest.streams[0];
  assert.ok(stream, `expected at least one stream on ${manifest.connector_id}`);
  return stream;
}

function insertRawConnectorManifest(connectorId: string, manifest: Manifest): void {
  getDb()
    .prepare(
      `INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)
       ON CONFLICT(connector_id) DO UPDATE SET manifest = excluded.manifest`
    )
    .run(connectorId, JSON.stringify(manifest), new Date().toISOString());
}

async function ingestSeedFakeArtists(connectorId: string): Promise<void> {
  // Same fixture identities the real reference seed connector emits.
  const artists = [
    { id: "spotify:artist:0L8ExT028jH3ddEcZwqJJ5", name: "Taylor Swift", source_updated_at: "2026-04-20T00:00:00Z" },
    { id: "spotify:artist:4dpARuHxo51G3z768sgnrY", name: "Adele", source_updated_at: "2026-04-15T00:00:00Z" },
  ];
  for (const data of artists) {
    // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
    await ingestRecord(connectorId, {
      data,
      emitted_at: data.source_updated_at,
      key: data.id,
      stream: "top_artists",
    });
  }
}

async function ingestRealOwnerArtists(connectorId: string): Promise<void> {
  const artists = [
    { id: "spotify:artist:owner-real-1", name: "Real Owner Artist 1", source_updated_at: "2026-04-25T00:00:00Z" },
    { id: "spotify:artist:owner-real-2", name: "Real Owner Artist 2", source_updated_at: "2026-04-25T00:00:00Z" },
    { id: "spotify:artist:owner-real-3", name: "Real Owner Artist 3", source_updated_at: "2026-04-25T00:00:00Z" },
  ];
  for (const data of artists) {
    // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
    await ingestRecord(connectorId, {
      data,
      emitted_at: data.source_updated_at,
      key: data.id,
      stream: "top_artists",
    });
  }
}

test(
  "reconciliation invalidates seed-fake records on the reference-fixture → polyfill transition",
  withTmpDb(async ({ dir }) => {
    // 1. Persist the reference-fixture-shape manifest, then ingest seed-fake
    //    records under it (the `pdpp seed` flow against reference fixtures).
    await registerConnector(referenceFixtureManifest());
    await ingestSeedFakeArtists(CONNECTOR_ID);
    assert.equal(recordCount(CONNECTOR_ID), 2, "baseline: seed-fake records present");
    assert.deepEqual(
      recordKeys(CONNECTOR_ID),
      ["spotify:artist:0L8ExT028jH3ddEcZwqJJ5", "spotify:artist:4dpARuHxo51G3z768sgnrY"],
      "baseline: the two seed-fake artists are persisted"
    );

    // 2. Stand up a shipped-manifests directory with the polyfill-shape
    //    manifest and a reference-fixtures dir containing the fixture manifest.
    //    The reference-fixtures dir is what makes reconciliation recognize
    //    that the persisted manifest fingerprint belongs to the seed flow.
    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": shippedPolyfillManifest() });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {
      "seed-flip.json": referenceFixtureManifest(),
    });

    // 3. Run reconciliation. Persisted matches the reference-fixture
    //    fingerprint → narrow transition → invalidate.
    const lines: string[] = [];
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: (line) => lines.push(line),
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(recordCount(CONNECTOR_ID), 0, "no records remain for the flipped connector");
    assert.equal(summary.invalidatedConnectors, 1, "summary counts the connector as invalidated");
    assert.equal(summary.invalidatedRecords, 2, "summary counts deleted records");
    assert.equal(summary.updated, 1, "manifest was re-registered to the polyfill shape");
    assert.equal(summary.errors, 0, "no reconciliation errors");

    const persisted = await mustGetConnectorManifest(CONNECTOR_ID);
    assert.equal(persisted.version, "0.1.0", "persisted manifest is the shipped polyfill version");
    // biome-ignore lint/suspicious/useArraySortCompare: Fixture values use the runtime default sort semantics under test.
    const streamNames = persisted.streams.map((s) => s.name).sort();
    assert.deepEqual(streamNames, ["saved_tracks", "top_artists"], "persisted manifest is the polyfill shape");

    const invalidationLine = lines.find((line) => line.includes("invalidated"));
    assert.ok(invalidationLine, "reconciliation emits an invalidation log line");
    assert.match(invalidationLine, REGEXP_1);
    assert.match(invalidationLine, REGEXP_2);
  })
);

test(
  "reconciliation preserves owner records when polyfill manifest evolves with new semantic_fields only",
  withTmpDb(async ({ dir }) => {
    // Persist the polyfill manifest and ingest real owner records under it.
    // Then ship an evolution that adds `query.search.semantic_fields` to a
    // stream — a structural diff, but NOT a fixture→polyfill transition.
    // Owner records MUST survive.
    await registerConnector(shippedPolyfillManifest());
    await ingestRealOwnerArtists(CONNECTOR_ID);
    assert.equal(recordCount(CONNECTOR_ID), 3);

    const evolved = shippedPolyfillManifest();
    mustFirstStream(evolved).query = {
      search: { semantic_fields: ["name"] },
    };

    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": evolved });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {
      "seed-flip.json": referenceFixtureManifest(),
    });

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.updated, 1, "manifest evolution still re-registers");
    assert.equal(summary.invalidatedConnectors, 0, "semantic_fields-only update must not invalidate");
    assert.equal(summary.invalidatedRecords, 0);
    assert.equal(recordCount(CONNECTOR_ID), 3, "all owner records survive a semantic_fields update");

    const persisted = await mustGetConnectorManifest(CONNECTOR_ID);
    const persistedQuery = mustFirstStream(persisted).query as { search?: { semantic_fields?: string[] } } | undefined;
    assert.deepEqual(
      persistedQuery?.search?.semantic_fields,
      ["name"],
      "persisted manifest carries the new semantic_fields"
    );
  })
);

test(
  "reconciliation preserves owner records when polyfill manifest evolves with display_name/description only",
  withTmpDb(async ({ dir }) => {
    await registerConnector(shippedPolyfillManifest());
    await ingestRealOwnerArtists(CONNECTOR_ID);
    assert.equal(recordCount(CONNECTOR_ID), 3);

    const evolved = shippedPolyfillManifest({
      display_name: "Seed flip fixture (polyfill, copy revised)",
    });

    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": evolved });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {
      "seed-flip.json": referenceFixtureManifest(),
    });

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.updated, 1);
    assert.equal(summary.invalidatedConnectors, 0, "description-only update must not invalidate");
    assert.equal(summary.invalidatedRecords, 0);
    assert.equal(recordCount(CONNECTOR_ID), 3, "all owner records survive a copy-only update");
  })
);

test(
  "reconciliation preserves owner records when polyfill manifest version bumps but stream set is unchanged",
  withTmpDb(async ({ dir }) => {
    // Polyfill v0.1.0 → v0.2.0 with the same stream set is the common
    // "schema additions / view additions" path. Persisted fingerprint
    // (`v0.1.0`, top_artists+saved_tracks) does not match the reference
    // fixture fingerprint (`v1.0.0`, top_artists). No invalidation.
    await registerConnector(shippedPolyfillManifest());
    await ingestRealOwnerArtists(CONNECTOR_ID);
    assert.equal(recordCount(CONNECTOR_ID), 3);

    const evolved = shippedPolyfillManifest({ version: "0.2.0" });

    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": evolved });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {
      "seed-flip.json": referenceFixtureManifest(),
    });

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.updated, 1);
    assert.equal(summary.invalidatedConnectors, 0, "polyfill version bump alone must not invalidate");
    assert.equal(summary.invalidatedRecords, 0);
    assert.equal(recordCount(CONNECTOR_ID), 3, "all owner records survive a polyfill version bump");
  })
);

test(
  "reconciliation preserves owner records when no reference-fixture manifest exists for the connector_id",
  withTmpDb(async ({ dir }) => {
    // Polyfill-only connectors (no reference-fixture collision) cannot be in
    // the seed→polyfill transition. A manifest diff must never invalidate
    // their records.
    await registerConnector(shippedPolyfillManifest());
    await ingestRealOwnerArtists(CONNECTOR_ID);
    assert.equal(recordCount(CONNECTOR_ID), 3);

    const evolved = shippedPolyfillManifest({ version: "0.2.0" });

    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": evolved });
    // Empty reference-fixtures dir (mimics a polyfill-only connector).
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.updated, 1);
    assert.equal(summary.invalidatedConnectors, 0);
    assert.equal(recordCount(CONNECTOR_ID), 3, "records survive evolution of a polyfill-only connector");
  })
);

// ─── Generic, connector-agnostic record-identity-generation transition ─────
//
// RI holds ZERO connector/provider knowledge. Instead of a hardcoded
// (connectorId, fromVersion, toVersion) allowlist (the prior
// isBreakingIdSchemeTransition design -- see git history for the WhatsApp
// case that motivated this), a connector AUTHOR declares
// `capabilities.record_identity.generation: <integer>` in their OWN
// manifest and bumps it whenever their record_key derivation changes in a
// way that breaks idempotency against previously-emitted records. RI's
// reconcile logic only ever compares two integers -- a shipped manifest's
// declared generation vs. each INSTANCE's own last-reconciled checkpoint
// (`connector_instances.record_identity_generation`) -- with zero
// awareness of what "generation" means for any given connector.
//
// Critically, invalidation is PER INSTANCE, never connector-wide: only
// instances whose checkpoint is behind the shipped generation are touched
// (via deleteAllRecordsForConnector's instanceIdFilter); sibling instances
// of the same connector type that are already caught up are left
// completely untouched, including their data.

const GENERATION_CONNECTOR_ID = "generation-fixture";
const GENERATION_STORAGE_CONNECTOR_ID = "generation-fixture";

function generationManifestV1(overrides: Partial<Manifest> = {}): Manifest {
  const connectorId = overrides.connector_id ?? GENERATION_CONNECTOR_ID;
  return withFixtureSourceDeclaration({
    connector_id: connectorId,
    connector_key: connectorId,
    display_name: "Generation fixture connector",
    manifest_uri: `https://registry.pdpp.dev/connectors/${connectorId}`,
    protocol_version: "0.1.0",
    runtime_requirements: { bindings: { filesystem: { required: true } } },
    streams: [
      {
        name: "items",
        primary_key: ["id"],
        schema: {
          properties: { content: { type: "string" }, id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "append_only",
      },
    ],
    version: "0.1.0",
    ...overrides,
  });
}

function generationManifestV2(overrides: Partial<Manifest> = {}): Manifest {
  return generationManifestV1({
    capabilities: { record_identity: { generation: 1 } },
    version: "0.2.0",
    ...overrides,
  });
}

async function ingestOldGenerationItems(storageTarget: { connector_id: string; connector_instance_id: string }) {
  const items = [
    { content: "first", id: "old-scheme:0" },
    { content: "second", id: "old-scheme:1" },
  ];
  for (const data of items) {
    // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
    await ingestRecordForInstance(storageTarget, {
      data,
      emitted_at: "2026-06-05T09:15:22Z",
      key: data.id,
      stream: "items",
    });
  }
}

function seedGenerationInstance(
  connectorInstanceId: string,
  sourceBindingKey: string,
  connectorId: string = GENERATION_STORAGE_CONNECTOR_ID
): Promise<unknown> {
  const store = createSqliteConnectorInstanceStore();
  return Promise.resolve(
    store.upsert({
      connectorId,
      connectorInstanceId,
      createdAt: "2026-06-01T00:00:00Z",
      displayName: connectorInstanceId,
      ownerSubjectId: "owner-generation-test",
      sourceBinding: { account_hint: sourceBindingKey },
      sourceBindingKey,
      sourceKind: "account",
      status: "active",
      updatedAt: "2026-06-01T00:00:00Z",
    })
  );
}

function recordIdentityGeneration(connectorInstanceId: string): number {
  const row = getDb()
    .prepare("SELECT record_identity_generation AS generation FROM connector_instances WHERE connector_instance_id = ?")
    .get(connectorInstanceId) as { generation: number } | undefined;
  assert.ok(row, `expected a connector_instances row for ${connectorInstanceId}`);
  return row.generation;
}

test("a later identity checkpoint fences a stale invalidation on the same instance", withTmpDb(async () => {
  await registerConnector(generationManifestV1());
  await seedGenerationInstance("cin_gen_guarded", "guarded@example.test");
  const { reconcileInstanceRecordIdentity, setRecordIdentityGeneration } = await import("../server/records.ts");
  await ingestOldGenerationItems({ connector_id: GENERATION_STORAGE_CONNECTOR_ID, connector_instance_id: "cin_gen_guarded" });
  const fromRegistry = `https://registry.pdpp.dev/connectors/${GENERATION_STORAGE_CONNECTOR_ID}`;
  assert.equal((await reconcileInstanceRecordIdentity(fromRegistry, "cin_gen_guarded", 3)).deletedCount, 2);
  assert.equal(recordIdentityGeneration("cin_gen_guarded"), 3);
  await ingestOldGenerationItems({ connector_id: GENERATION_STORAGE_CONNECTOR_ID, connector_instance_id: "cin_gen_guarded" });
  for (const generation of [3, 2]) {
    assert.deepEqual(await reconcileInstanceRecordIdentity(GENERATION_STORAGE_CONNECTOR_ID, "cin_gen_guarded", generation),
      { advanced: false, instanceFound: true, deletedCount: 0, streams: [] });
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 2);
  }
  assert.deepEqual(await reconcileInstanceRecordIdentity("another-connector", "cin_gen_guarded", 4),
    { advanced: false, instanceFound: false, deletedCount: 0, streams: [] });
  await setRecordIdentityGeneration("cin_gen_guarded", 1);
  assert.equal(recordIdentityGeneration("cin_gen_guarded"), 3);
}));

test(
  "reconciliation invalidates prior-generation records for an instance behind the shipped manifest's declared record_identity.generation",
  withTmpDb(async ({ dir }) => {
    await registerConnector(generationManifestV1());
    await seedGenerationInstance("cin_gen_solo", "solo@example.com");
    assert.equal(recordIdentityGeneration("cin_gen_solo"), 0, "baseline: fresh instance checkpoint starts at 0");

    await ingestOldGenerationItems({
      connector_id: GENERATION_STORAGE_CONNECTOR_ID,
      connector_instance_id: "cin_gen_solo",
    });
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 2, "baseline: old-generation items persisted");

    const manifestsDir = writeManifestsDir(dir, "polyfill", { "generation-fixture.json": generationManifestV2() });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const lines: string[] = [];
    const { __setCrashPointHookForTest } = await import("../server/crash-point.ts");
    let attempts = 0;
    __setCrashPointHookForTest(point => {
      if (point === "connector-teardown:before-durable-delete" && ++attempts === 1) {
        throw Object.assign(new Error("fixture SQLite lock contention"), { code: "SQLITE_BUSY_SNAPSHOT" });
      }
    });
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: (line) => lines.push(line),
      manifestsDir,
      referenceFixturesDir,
    }).finally(() => __setCrashPointHookForTest(null));
    assert.equal(attempts, 2, "one failed attempt then one fenced success");
    assert.ok(lines.some(line => line.includes("retrying")), "exercised the real retry branch");

    assert.equal(
      recordCount(GENERATION_STORAGE_CONNECTOR_ID),
      0,
      "old-generation records are invalidated, not left to duplicate"
    );
    assert.equal(summary.invalidatedConnectors, 1);
    assert.equal(summary.invalidatedRecords, 2);
    assert.equal(summary.updated, 1, "manifest was re-registered to v0.2.0");
    assert.equal(summary.errors, 0);
    assert.equal(recordIdentityGeneration("cin_gen_solo"), 1, "instance checkpoint advances to the shipped generation");

    const persisted = await mustGetConnectorManifest(GENERATION_CONNECTOR_ID);
    assert.equal(persisted.version, "0.2.0");

    const invalidationLine = lines.find((line) => line.includes("invalidated"));
    assert.ok(invalidationLine, "reconciliation emits an invalidation log line for the generation transition");
  })
);

test(
  "reconciliation with two instances of the same connector invalidates ONLY the instance behind the declared generation; the caught-up sibling and its data survive untouched",
  withTmpDb(async ({ dir }) => {
    // cin_gen_behind is created under manifest v1 (declared generation 0
    // implicitly) and ingests data under the OLD scheme.
    await registerConnector(generationManifestV1());
    await seedGenerationInstance("cin_gen_behind", "behind@example.com");
    await ingestOldGenerationItems({
      connector_id: GENERATION_STORAGE_CONNECTOR_ID,
      connector_instance_id: "cin_gen_behind",
    });

    // The connector's manifest is bumped to v2 (generation 1) and
    // reconciled once, invalidating cin_gen_behind and advancing its
    // checkpoint to 1.
    const manifestsDirV2 = writeManifestsDir(dir, "polyfill-v2", {
      "generation-fixture.json": generationManifestV2(),
    });
    await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir: manifestsDirV2,
      referenceFixturesDir: writeManifestsDir(dir, "reference-v2", {}),
    });
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 0, "cin_gen_behind's old-generation data is gone");
    assert.equal(recordIdentityGeneration("cin_gen_behind"), 1);

    // cin_gen_caught_up is created AFTER the manifest is already at
    // generation 1 -- its checkpoint is seeded to 1 at creation time (see
    // insert.sql), NOT left at the column default of 0. It ingests real
    // data under the CURRENT (generation-1) scheme.
    await seedGenerationInstance("cin_gen_caught_up", "caught-up@example.com");
    assert.equal(
      recordIdentityGeneration("cin_gen_caught_up"),
      1,
      "an instance created after the manifest already declared generation 1 is seeded at 1, not 0"
    );
    await ingestRecordForInstance(
      { connector_id: GENERATION_STORAGE_CONNECTOR_ID, connector_instance_id: "cin_gen_caught_up" },
      {
        data: { content: "current-scheme", id: "current-scheme:0" },
        emitted_at: "2026-06-06T09:15:22Z",
        key: "current-scheme:0",
        stream: "items",
      }
    );
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 1, "baseline: only the caught-up instance has data");

    // An UNRELATED manifest edit (a new description) bumps content but not
    // the declared generation. Reconciliation fires (manifest changed) and
    // must find zero instances behind generation 1 -- the caught-up
    // instance is not touched, and cin_gen_behind (already at 1) is not
    // touched again either.
    const evolved = generationManifestV2({ display_name: "Generation fixture connector (v2, copy revised)" });
    const manifestsDirV3 = writeManifestsDir(dir, "polyfill-v3", { "generation-fixture.json": evolved });
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir: manifestsDirV3,
      referenceFixturesDir: writeManifestsDir(dir, "reference-v3", {}),
    });

    assert.equal(summary.updated, 1, "manifest copy edit still re-registers");
    assert.equal(
      summary.invalidatedConnectors,
      0,
      "no instance is behind generation 1 -- the caught-up sibling must NOT be invalidated"
    );
    assert.equal(summary.invalidatedRecords, 0);
    assert.equal(
      recordCount(GENERATION_STORAGE_CONNECTOR_ID),
      1,
      "the caught-up instance's current-generation record survives untouched"
    );
    assert.equal(recordIdentityGeneration("cin_gen_behind"), 1, "already-reconciled sibling checkpoint is unchanged");
    assert.equal(recordIdentityGeneration("cin_gen_caught_up"), 1, "caught-up instance checkpoint is unchanged");

    // Prove the sibling is not just present in the DB but genuinely still
    // collectable (not left in some half-torn-down state).
    await ingestRecordForInstance(
      { connector_id: GENERATION_STORAGE_CONNECTOR_ID, connector_instance_id: "cin_gen_caught_up" },
      {
        data: { content: "still collectable", id: "current-scheme:1" },
        emitted_at: "2026-06-07T09:15:22Z",
        key: "current-scheme:1",
        stream: "items",
      }
    );
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 2, "caught-up instance remains fully collectable");
  })
);

test(
  "reconciliation does NOT invalidate an unrelated connector's records when a different connector declares record_identity.generation",
  withTmpDb(async ({ dir }) => {
    const otherConnectorId = "some-other-connector";
    await registerConnector(generationManifestV1({ connector_id: otherConnectorId, connector_key: otherConnectorId }));
    await seedGenerationInstance("cin_other", "other@example.com", otherConnectorId);
    await ingestRecordForInstance(
      { connector_id: otherConnectorId, connector_instance_id: "cin_other" },
      {
        data: { content: "hi", id: "unrelated:0" },
        emitted_at: "2026-06-05T09:15:22Z",
        key: "unrelated:0",
        stream: "items",
      }
    );
    assert.equal(recordCount(otherConnectorId), 1);

    // A DIFFERENT connector (generation-fixture) declares generation 1 in
    // this same reconcile pass; the unrelated connector's own manifest is
    // untouched (still generation 0 implicitly) and must not be affected.
    const manifestsDir = writeManifestsDir(dir, "polyfill", {
      "generation-fixture.json": generationManifestV2(),
    });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir,
      referenceFixturesDir,
    });

    // generation-fixture.json is unlisted (no capabilities.public_listing),
    // so reconciliation skips auto-registering it rather than updating it
    // -- irrelevant to what this test proves either way.
    assert.equal(summary.skipped, 1, "generation-fixture is unlisted and not yet registered, so it is skipped");
    assert.equal(summary.invalidatedConnectors, 0, "an unrelated connector must not be touched");
    assert.equal(summary.invalidatedRecords, 0);
    assert.equal(recordCount(otherConnectorId), 1, "the unrelated connector's record survives");
  })
);

test(
  "reconciliation preserves records when the persisted manifest content matches the shipped manifest",
  withTmpDb(async ({ dir }) => {
    await registerConnector(shippedPolyfillManifest());
    await ingestRecord(CONNECTOR_ID, {
      data: { id: "spotify:artist:real", name: "Real Artist", source_updated_at: "2026-04-25T00:00:00Z" },
      emitted_at: "2026-04-25T00:00:00Z",
      key: "spotify:artist:real",
      stream: "top_artists",
    });
    assert.equal(recordCount(CONNECTOR_ID), 1, "baseline: one record persisted under polyfill manifest");

    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": shippedPolyfillManifest() });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {
      "seed-flip.json": referenceFixtureManifest(),
    });
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir,
      referenceFixturesDir,
    });
    assert.equal(summary.unchanged, 1, "storage-normalized byte-identical manifests are unchanged");
    assert.equal(summary.updated, 0, "an unchanged manifest does not re-register or backfill records");
    assert.equal(summary.invalidatedConnectors, 0, "no invalidation when fingerprints match");
    assert.equal(summary.invalidatedRecords, 0, "no records counted as invalidated");
    assert.equal(recordCount(CONNECTOR_ID), 1, "records survive a no-op reconciliation");
  })
);

test(
  "reconciliation repairs an invalid persisted first-party manifest without deleting records",
  withTmpDb(async ({ dir }) => {
    await registerConnector(shippedPolyfillManifest());
    await ingestRecord(CONNECTOR_ID, {
      data: { id: "spotify:artist:real", name: "Real Artist", source_updated_at: "2026-04-25T00:00:00Z" },
      emitted_at: "2026-04-25T00:00:00Z",
      key: "spotify:artist:real",
      stream: "top_artists",
    });
    const invalidPersisted = shippedPolyfillManifest();
    mustFirstStream(invalidPersisted).query = {
      aggregations: {
        count: true,
        time_bucket: ["source_updated_at"],
      },
    };
    insertRawConnectorManifest(CONNECTOR_ID, invalidPersisted);
    assert.equal(recordCount(CONNECTOR_ID), 1, "baseline: owner record persisted under stale manifest row");

    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": shippedPolyfillManifest() });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {
      "seed-flip.json": referenceFixtureManifest(),
    });
    const lines: string[] = [];

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: (line) => lines.push(line),
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.updated, 1, "invalid stale manifest row is overwritten by the shipped manifest");
    assert.equal(summary.errors, 0, "repairable stale manifest is not counted as a reconciliation error");
    assert.equal(summary.invalidatedConnectors, 0, "invalid stale manifest repair must not invalidate records");
    assert.equal(summary.invalidatedRecords, 0);
    assert.equal(recordCount(CONNECTOR_ID), 1, "owner record survives stale manifest repair");

    const persisted = await mustGetConnectorManifest(CONNECTOR_ID);
    assert.equal(persisted.version, "0.1.0");
    const persistedQuery = mustFirstStream(persisted).query as { aggregations?: { time_bucket?: unknown } } | undefined;
    assert.equal(persistedQuery?.aggregations?.time_bucket, undefined);
    assert.ok(
      lines.some((line) => line.includes("lookup failed")),
      "repair logs the invalid persisted lookup"
    );
    assert.ok(
      lines.some((line) => line.includes("updated")),
      "repair logs the shipped manifest update"
    );
  })
);

test(
  "a direct registerConnector call with a different manifest does not delete records",
  withTmpDb(async () => {
    await registerConnector(referenceFixtureManifest());
    await ingestSeedFakeArtists(CONNECTOR_ID);
    assert.equal(recordCount(CONNECTOR_ID), 2);

    await registerConnector(shippedPolyfillManifest());
    assert.equal(
      recordCount(CONNECTOR_ID),
      2,
      "records survive a direct re-register (only reconciliation invalidates)"
    );
  })
);

test(
  "reconciliation skips unlisted connectors that are not yet registered (no record invalidation, no auto-seed)",
  withTmpDb(async ({ dir }) => {
    // The shipped fixture used here does not declare
    // `capabilities.public_listing.tier: "supported"`, so reconciliation MUST
    // NOT auto-seed it. This preserves the long-standing "don't surprise
    // owners with a custom-looking connector_id" guarantee for unlisted /
    // unproven manifests and keeps the destructive invalidation path
    // unreachable on first registration.
    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": shippedPolyfillManifest() });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {
      "seed-flip.json": referenceFixtureManifest(),
    });
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.skipped, 1, "unlisted connector with no persisted manifest is skipped");
    assert.equal(summary.registered, 0, "unlisted manifests are not auto-registered");
    assert.equal(summary.updated, 0);
    assert.equal(summary.invalidatedConnectors, 0);
    assert.equal(summary.invalidatedRecords, 0);

    const persisted = await getConnectorManifest(CONNECTOR_ID);
    assert.equal(persisted, null, "no connectors row is created for an unlisted shipped manifest");
  })
);

test(
  "reconciliation auto-registers listed=true first-party manifests so the operator catalog can show them on a fresh DB",
  withTmpDb(async ({ dir }) => {
    // Catalog completeness: a first-party manifest that declares
    // `capabilities.public_listing.tier: "supported"` must be present in the
    // connectors table on startup so `GET /_ref/connectors` and the
    // reference dashboard can surface it before the first schedule or run
    // row exists. See
    // openspec/changes/add-connector-public-listing-honesty/.
    const listedManifest = shippedPolyfillManifest({
      capabilities: {
        public_listing: { tier: "supported" },
        refresh_policy: {
          background_safe: false,
          rationale: "Listed first-party manifest must be visible on the operator catalog even with no schedule.",
          recommended_mode: "manual",
        },
      },
    });
    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": listedManifest });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const lines: string[] = [];
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: (line) => lines.push(line),
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.registered, 1, "listed first-party manifest is auto-registered");
    assert.equal(summary.skipped, 0, "not skipped — the listed gate fires");
    assert.equal(summary.updated, 0, "registration is not an update");
    assert.equal(summary.invalidatedConnectors, 0, "first-time registration must not invalidate records");
    assert.equal(summary.invalidatedRecords, 0);
    assert.equal(summary.errors, 0);

    const persisted = await mustGetConnectorManifest(CONNECTOR_ID);
    assert.ok(persisted, "connector is persisted in the DB after reconciliation");
    assert.equal(persisted.connector_id, CONNECTOR_ID);
    assert.equal(persisted.capabilities?.public_listing?.tier, "supported");

    const registeredLine = lines.find((line) => line.includes("registered listed first-party manifest"));
    assert.ok(registeredLine, "reconciliation emits a register log line");
    assert.match(registeredLine, REGEXP_3);
  })
);

test(
  "explicit UAT reconciliation registers an unlisted shipped manifest without changing the default",
  withTmpDb(async ({ dir }) => {
    const manifestsDir = writeManifestsDir(dir, "polyfill", {
      "seed-flip.json": shippedPolyfillManifest({
        capabilities: { public_listing: { tier: "development" } },
      }),
    });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      includeUnlisted: true,
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.registered, 1);
    assert.equal(summary.skipped, 0);
    assert.ok(await getConnectorManifest(CONNECTOR_ID));
  })
);

test(
  "explicit UAT reconciliation registers any valid Development manifest",
  withTmpDb(async ({ dir }) => {
    const manifestsDir = writeManifestsDir(dir, "polyfill", {
      "seed-flip.json": shippedPolyfillManifest({
        capabilities: { public_listing: { tier: "development" } },
      }),
    });
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      includeUnlisted: true,
      manifestsDir,
      referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
    });

    assert.equal(summary.registered, 1);
    assert.equal(summary.skipped, 0);
    assert.ok(await getConnectorManifest(CONNECTOR_ID));
  })
);

test(
  "reconciliation does not auto-register hidden manifests even when the file is shipped",
  withTmpDb(async ({ dir }) => {
    // The hidden/unproven half of the catalog-completeness rule: a manifest
    // shipped under packages/polyfill-connectors/manifests/ with
    // listed=false stays invisible to the operator catalog on a fresh DB.
    const hiddenManifest = shippedPolyfillManifest({
      capabilities: {
        public_listing: { tier: "development" },
        refresh_policy: {
          background_safe: false,
          rationale: "Unproven; hidden from the operator catalog until a credentialed run.",
          recommended_mode: "manual",
        },
      },
    });
    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": hiddenManifest });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.registered, 0, "hidden manifest is not auto-registered");
    assert.equal(summary.skipped, 1, "hidden manifest is skipped");
    const persisted = await getConnectorManifest(CONNECTOR_ID);
    assert.equal(persisted, null, "no connectors row is created for a hidden shipped manifest");
  })
);

test(
  "reconciliation disabled by options logs and reports disabled_reason instead of silently scanning nothing",
  withTmpDb(async ({ dir }) => {
    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": shippedPolyfillManifest() });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const lines: string[] = [];
    const summary = await reconcilePolyfillManifests({
      enabled: false,
      log: (line) => lines.push(line),
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.scanned, 0, "a disabled run scans nothing");
    assert.equal(summary.disabled_reason, "disabled_by_options", "summary explains why nothing was scanned");
    assert.ok(
      lines.some((line) => line.includes("disabled by options")),
      "a disabled-by-options run logs through the log option instead of staying silent"
    );
  })
);

test(
  "reconciliation skipped via PDPP_SKIP_MANIFEST_RECONCILE logs and reports disabled_reason",
  withTmpDb(async ({ dir }) => {
    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": shippedPolyfillManifest() });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const prior = process.env.PDPP_SKIP_MANIFEST_RECONCILE;
    process.env.PDPP_SKIP_MANIFEST_RECONCILE = "1";
    const lines: string[] = [];
    // biome-ignore lint/suspicious/noEvolvingTypes: Accumulator evolves through deliberately heterogeneous fixture data.
    // biome-ignore lint/suspicious/noImplicitAnyLet: Fixture accumulator is intentionally inferred from runtime test data.
    let summary;
    try {
      summary = await reconcilePolyfillManifests({
        enabled: true,
        log: (line) => lines.push(line),
        manifestsDir,
        referenceFixturesDir,
      });
    } finally {
      if (prior === undefined) {
        delete process.env.PDPP_SKIP_MANIFEST_RECONCILE;
      } else {
        process.env.PDPP_SKIP_MANIFEST_RECONCILE = prior;
      }
    }

    assert.equal(summary.scanned, 0, "an env-skipped run scans nothing");
    assert.equal(summary.disabled_reason, "env_skip", "summary explains why nothing was scanned");
    assert.ok(
      lines.some((line) => line.includes("PDPP_SKIP_MANIFEST_RECONCILE=1")),
      "an env-skipped run logs through the log option instead of staying silent"
    );
  })
);

test(
  "reconciliation with an unavailable manifests dir logs and reports disabled_reason",
  withTmpDb(async ({ dir }) => {
    const manifestsDir = join(dir, "does-not-exist");
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const lines: string[] = [];
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: (line) => lines.push(line),
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.scanned, 0, "a run against a missing manifests dir scans nothing");
    assert.equal(summary.disabled_reason, "manifests_dir_unavailable", "summary explains why nothing was scanned");
    assert.ok(
      lines.some((line) => line.includes("manifests dir unavailable")),
      "a missing-manifests-dir run logs through the log option (pre-existing behavior)"
    );
  })
);

test(
  "reconciliation that actually scans reports disabled_reason: null",
  withTmpDb(async ({ dir }) => {
    const manifestsDir = writeManifestsDir(dir, "polyfill", { "seed-flip.json": shippedPolyfillManifest() });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {
        /* intentionally empty */
      },
      manifestsDir,
      referenceFixturesDir,
    });

    assert.equal(summary.scanned, 1, "the manifest file was scanned");
    assert.equal(summary.disabled_reason, null, "a real scan carries no disabled_reason");
  })
);

test(
  "reconciliation from the install store repairs a persisted manifest that drifted from the installed profile",
  withTmpDb(async ({ dir }) => {
    const installed = readCollectionProfileFixture("gmail") as unknown as Manifest;
    const { store } = await installCollectionProfiles(join(dir, "installs"), [installed as Record<string, unknown>]);
    await registerConnector({ ...installed, display_name: "Stale persisted name" });

    const summary = await reconcilePolyfillManifests({
      enabled: true,
      installStore: store,
      log: () => {
        /* intentionally empty */
      },
      referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
    });

    assert.equal(summary.scanned, 1);
    assert.equal(summary.updated, 1, "the drifted row is re-registered from the verified install");
    assert.equal((await getConnectorManifest(installed.connector_id))?.display_name, installed.display_name);
  })
);

test(
  "reconciliation from the install store skips an install whose bytes changed",
  withTmpDb(async ({ dir }) => {
    const { records, store } = await installCollectionProfiles(join(dir, "installs"), [
      readCollectionProfileFixture("gmail"),
    ]);
    writeFileSync(join(records[0]?.root ?? "", "dist", "collection-profile.mjs"), "tampered\n");

    const lines: string[] = [];
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      installStore: store,
      log: (line) => lines.push(line),
      referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
    });

    assert.equal(summary.scanned, 1);
    assert.equal(summary.errors, 1, "an unverified install counts as an error");
    assert.equal(summary.registered, 0, "an unverified install's manifest is never registered");
    assert.ok(lines.some((line) => line.includes("skipping unverified install gmail")));
  })
);

test(
  "reconciliation skips a shipped manifest that repeats an object key instead of registering its last value",
  withTmpDb(async ({ dir }) => {
    const manifestsDir = join(dir, "polyfill");
    mkdirSync(manifestsDir, { recursive: true });
    // Two `version` members: JSON.parse would keep the second and hide the first.
    const text = JSON.stringify(shippedPolyfillManifest(), null, 2).replace(
      '"version"',
      '"version": "9.9.9",\n  "version"'
    );
    assert.match(text, /"version": "9\.9\.9"/);
    writeFileSync(join(manifestsDir, "seed-flip.json"), text);

    const lines: string[] = [];
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: (line) => lines.push(line),
      manifestsDir,
      referenceFixturesDir: join(dir, "absent"),
    });

    assert.equal(await getConnectorManifest(CONNECTOR_ID), null, "the ambiguous manifest was not registered");
    assert.equal(summary.updated, 0);
    assert.ok(
      lines.some((line) => line.includes("skipping malformed manifest") && line.includes("duplicate_json_key")),
      `the skip names the duplicate key: ${lines.join(" | ")}`
    );
  })
);

// ─── Reconcile redesign scenarios (behind-checkpoint on every path) ─────────

function pendingTeardown(connectorInstanceId: string): string | null {
  const row = getDb()
    .prepare("SELECT record_identity_pending_teardown AS marker FROM connector_instances WHERE connector_instance_id = ?")
    .get(connectorInstanceId) as { marker: string | null } | undefined;
  assert.ok(row, `expected a connector_instances row for ${connectorInstanceId}`);
  return row.marker;
}

test("an unlisted missing manifest leaves its old records and checkpoint alone", withTmpDb(async ({ dir }) => {
  await registerConnector(generationManifestV1());
  const id = "cin_gen_unlisted_missing";
  await seedGenerationInstance(id, "unlisted@example.test");
  await ingestOldGenerationItems({ connector_id: GENERATION_STORAGE_CONNECTOR_ID, connector_instance_id: id });
  // Model a restored instance whose records and manifest row were restored separately.
  getDb().exec("PRAGMA foreign_keys = OFF");
  try {
    getDb().prepare("DELETE FROM connectors WHERE connector_id = ?").run(GENERATION_STORAGE_CONNECTOR_ID);
  } finally {
    getDb().exec("PRAGMA foreign_keys = ON");
  }
  assert.equal(await getConnectorManifest(GENERATION_STORAGE_CONNECTOR_ID), null);
  assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 2);
  const shipped = generationManifestV2({
    capabilities: { record_identity: { generation: 1 }, public_listing: { tier: "development" } },
  });
  const summary = await reconcilePolyfillManifests({
    manifestsDir: writeManifestsDir(dir, "polyfill", { "generation-fixture.json": shipped }),
    referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
  });
  assert.equal(summary.skipped, 1);
  assert.equal(summary.invalidatedRecords, 0);
  assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 2);
  assert.equal(recordIdentityGeneration(id), 0);
  assert.equal(pendingTeardown(id), null);
}));

test("failed registration of an invalid persisted manifest does not reset generation data", withTmpDb(async ({ dir }) => {
  await registerConnector(generationManifestV1());
  const id = "cin_gen_registration_failure";
  await seedGenerationInstance(id, "registration-failure@example.test");
  await ingestOldGenerationItems({ connector_id: GENERATION_STORAGE_CONNECTOR_ID, connector_instance_id: id });
  const invalid = generationManifestV1();
  mustFirstStream(invalid).query = { aggregations: { count: true, time_bucket: ["source_updated_at"] } };
  insertRawConnectorManifest(GENERATION_STORAGE_CONNECTOR_ID, invalid);
  assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 2);
  const lines: string[] = [];
  getDb().exec(`
    CREATE TRIGGER fail_generation_connector_registration
      BEFORE INSERT ON connectors
      WHEN NEW.connector_id = 'generation-fixture'
      BEGIN SELECT RAISE(ABORT, 'fixture registration failure'); END;
    CREATE TRIGGER fail_generation_connector_update
      BEFORE UPDATE OF manifest ON connectors
      WHEN NEW.connector_id = 'generation-fixture'
      BEGIN SELECT RAISE(ABORT, 'fixture registration failure'); END;
  `);
  const summary = await reconcilePolyfillManifests({
    log: (line) => lines.push(line),
    manifestsDir: writeManifestsDir(dir, "polyfill", { "generation-fixture.json": generationManifestV2() }),
    referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
  });
  assert.ok(lines.some((line) => line.includes("lookup failed")), lines.join("\n"));
  assert.ok(lines.some((line) => line.includes("fixture registration failure")), lines.join("\n"));
  assert.equal(summary.errors, 1);
  assert.equal(summary.invalidatedRecords, 0);
  assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 2);
  assert.equal(recordIdentityGeneration(id), 0);
  assert.equal(pendingTeardown(id), null);
}));

for (const [label, marker] of [
  ["invalid JSON", "{"],
  ["invalid shape", '{"streams":["items",7],"deletedCount":2}'],
  ["empty text", ""],
] as const) {
  test(`a pending teardown with ${label} is reported and kept`, withTmpDb(async ({ dir }) => {
    const manifest = generationManifestV2();
    const id = "cin_gen_bad_pending";
    await registerConnector(manifest);
    await seedGenerationInstance(id, "bad-pending@example.test");
    getDb().prepare(
      "UPDATE connector_instances SET record_identity_pending_teardown = ? WHERE connector_instance_id = ?"
    ).run(marker, id);
    const lines: string[] = [];
    const summary = await reconcilePolyfillManifests({
      log: (line) => lines.push(line),
      manifestsDir: writeManifestsDir(dir, "polyfill", { "generation-fixture.json": manifest }),
      referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
    });
    assert.equal(summary.errors, 1);
    assert.ok(lines.some((line) => line.includes("Malformed pending record identity teardown marker")));
    assert.equal(pendingTeardown(id), marker);
    assert.equal(recordIdentityGeneration(id), 1);
  }));
}

test("a corrupt generation marker does not block a later connection of the same connector", withTmpDb(async ({ dir }) => {
  const manifest = generationManifestV2();
  const corrupt = "cin_gen_a_corrupt";
  const later = "cin_gen_z_later";
  await registerConnector(manifest);
  await seedGenerationInstance(corrupt, "corrupt@example.test");
  await seedGenerationInstance(later, "later@example.test");
  getDb().prepare(
    "UPDATE connector_instances SET record_identity_generation = 0 WHERE connector_instance_id = ?"
  ).run(later);
  getDb().prepare(
    "UPDATE connector_instances SET record_identity_pending_teardown = ? WHERE connector_instance_id = ?"
  ).run("{", corrupt);
  await ingestOldGenerationItems({ connector_id: GENERATION_STORAGE_CONNECTOR_ID, connector_instance_id: later });
  const logs: string[] = [];
  const summary = await reconcilePolyfillManifests({
    log: (line) => logs.push(line),
    manifestsDir: writeManifestsDir(dir, "polyfill", { "generation-fixture.json": manifest }),
    referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
  });
  assert.equal(summary.errors, 1);
  assert.equal(summary.invalidatedConnectors, 1);
  assert.equal(summary.invalidatedRecords, 2);
  assert.ok(logs.some((line) => line.includes("Malformed pending record identity teardown marker")));
  assert.equal(pendingTeardown(corrupt), "{");
  assert.equal(pendingTeardown(later), null);
  assert.equal(recordIdentityGeneration(later), 1);
  assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 0);
}));

test(
  "unchanged manifest still reconciles an instance left behind the shipped generation",
  withTmpDb(async ({ dir }) => {
    await registerConnector(generationManifestV2());
    await seedGenerationInstance("cin_gen_unchanged_behind", "unchanged-behind@example.com");
    // Simulate an instance restored from backup / left behind by a missed step.
    getDb().prepare("UPDATE connector_instances SET record_identity_generation = 0 WHERE connector_instance_id = ?")
      .run("cin_gen_unchanged_behind");
    await ingestOldGenerationItems({
      connector_id: GENERATION_STORAGE_CONNECTOR_ID,
      connector_instance_id: "cin_gen_unchanged_behind",
    });
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 2);
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {},
      manifestsDir: writeManifestsDir(dir, "polyfill", { "generation-fixture.json": generationManifestV2() }),
      referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
    });
    assert.equal(summary.errors, 0);
    assert.equal(summary.unchanged, 1);
    assert.equal(summary.invalidatedRecords, 2, "behind instance is cleaned up on the unchanged path");
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 0);
    assert.equal(recordIdentityGeneration("cin_gen_unchanged_behind"), 1);
  })
);

test(
  "connector_key spelling wins over a different connector_id when reconciling generation",
  withTmpDb(async ({ dir }) => {
    await registerConnector(generationManifestV1());
    await seedGenerationInstance("cin_gen_key_spelling", "key-spelling@example.com");
    await ingestOldGenerationItems({
      connector_id: GENERATION_STORAGE_CONNECTOR_ID,
      connector_instance_id: "cin_gen_key_spelling",
    });
    // Only the legacy connector_id spelling differs; connector_key (and the
    // manifest_uri / source declaration derived from it) stay canonical.
    const shipped = { ...generationManifestV2(), connector_id: "generation-fixture-legacy" };
    const lines: string[] = [];
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: (line) => lines.push(line),
      manifestsDir: writeManifestsDir(dir, "polyfill", { "generation-fixture.json": shipped }),
      referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
    });
    assert.equal(summary.errors, 0, lines.join("\n"));
    assert.equal(summary.invalidatedRecords, 2, "canonical id finds the behind instance");
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 0);
    assert.equal(recordIdentityGeneration("cin_gen_key_spelling"), 1);
  })
);

test(
  "crash between checkpoint commit and projection teardown is retried on restart",
  withTmpDb(async ({ dir }) => {
    await registerConnector(generationManifestV1());
    await seedGenerationInstance("cin_gen_crash_teardown", "crash-teardown@example.com");
    await ingestOldGenerationItems({
      connector_id: GENERATION_STORAGE_CONNECTOR_ID,
      connector_instance_id: "cin_gen_crash_teardown",
    });
    const manifestsDir = writeManifestsDir(dir, "polyfill", { "generation-fixture.json": generationManifestV2() });
    const referenceFixturesDir = writeManifestsDir(dir, "reference", {});
    const { __setCrashPointHookForTest } = await import("../server/crash-point.ts");
    let crashes = 0;
    __setCrashPointHookForTest((point) => {
      if (point === "connector-teardown:after-checkpoint-commit" && ++crashes === 1) {
        throw new Error("simulated crash after checkpoint commit");
      }
    });
    const first = await reconcilePolyfillManifests({
      enabled: true, log: () => {}, manifestsDir, referenceFixturesDir,
    }).finally(() => __setCrashPointHookForTest(null));
    assert.equal(crashes, 1);
    assert.equal(first.errors, 1);
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 0, "checkpoint transaction deleted the records");
    assert.equal(recordIdentityGeneration("cin_gen_crash_teardown"), 1);
    assert.ok(pendingTeardown("cin_gen_crash_teardown"), "pending-teardown marker survives the crash");
    // Restart: manifest now persisted at v2, so this is the unchanged path;
    // the pending marker must still drive teardown and then clear.
    await registerConnector(generationManifestV2());
    const second = await reconcilePolyfillManifests({
      enabled: true, log: () => {}, manifestsDir, referenceFixturesDir,
    });
    assert.equal(second.errors, 0);
    assert.equal(pendingTeardown("cin_gen_crash_teardown"), null, "teardown retried and marker cleared");
    assert.equal(recordCount(GENERATION_STORAGE_CONNECTOR_ID), 0);
  })
);

test(
  "contention during fixture-transition invalidation is retried, not reported as failure",
  withTmpDb(async ({ dir }) => {
    await registerConnector(referenceFixtureManifest());
    await ingestSeedFakeArtists(CONNECTOR_ID);
    const { __setCrashPointHookForTest } = await import("../server/crash-point.ts");
    let attempts = 0;
    __setCrashPointHookForTest((point) => {
      if (point === "connector-teardown:before-durable-delete" && ++attempts === 1) {
        throw Object.assign(new Error("fixture lock contention"), { code: "connector_instance_busy" });
      }
    });
    const lines: string[] = [];
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: (line) => lines.push(line),
      manifestsDir: writeManifestsDir(dir, "polyfill", { "seed-flip.json": shippedPolyfillManifest() }),
      referenceFixturesDir: writeManifestsDir(dir, "reference", { "seed-flip.json": referenceFixtureManifest() }),
    }).finally(() => __setCrashPointHookForTest(null));
    assert.ok(attempts >= 2, "invalidation was retried after contention");
    assert.ok(lines.some((line) => line.includes("retrying")), "retry is logged");
    assert.equal(summary.errors, 0);
    assert.equal(summary.invalidatedRecords, 2);
    assert.equal(recordCount(CONNECTOR_ID), 0);
  })
);

test(
  "retried invalidation reports the cumulative deleted count across attempts",
  withTmpDb(async ({ dir }) => {
    await registerConnector(referenceFixtureManifest());
    for (const id of ["cin_cumulative_a", "cin_cumulative_b"]) {
      // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup.
      await createSqliteConnectorInstanceStore().upsert({
        connectorId: CONNECTOR_ID,
        connectorInstanceId: id,
        createdAt: "2026-06-01T00:00:00Z",
        displayName: id,
        ownerSubjectId: "owner-cumulative-test",
        sourceBinding: { account_hint: `${id}@example.com` },
        sourceBindingKey: `${id}@example.com`,
        sourceKind: "account",
        status: "active",
        updatedAt: "2026-06-01T00:00:00Z",
      });
      // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup.
      await ingestRecordForInstance(
        { connector_id: CONNECTOR_ID, connector_instance_id: id },
        {
          data: { id: `artist:${id}`, name: id, source_updated_at: "2026-04-20T00:00:00Z" },
          emitted_at: "2026-04-20T00:00:00Z",
          key: `artist:${id}`,
          stream: "top_artists",
        }
      );
    }
    assert.equal(recordCount(CONNECTOR_ID), 2);
    // Search rows for both instances: the first instance's projection
    // teardown is interrupted after its durable delete commits, so the
    // retry must still tear these down (pending marker + projection
    // discovery), not just report the banked count.
    for (const id of ["cin_cumulative_a", "cin_cumulative_b"]) {
      seedSearchProjectionRows(id, "top_artists");
      assert.ok(searchProjectionRowCount(id) > 0);
    }
    const { __setCrashPointHookForTest } = await import("../server/crash-point.ts");
    let durableDeletes = 0;
    __setCrashPointHookForTest((point) => {
      // First instance's durable delete has committed; contention here
      // forces a retry that only deletes the second instance.
      if (point === "connector-teardown:after-durable-delete" && ++durableDeletes === 1) {
        throw Object.assign(new Error("fixture lock contention"), { code: "connector_instance_busy" });
      }
    });
    const summary = await reconcilePolyfillManifests({
      enabled: true,
      log: () => {},
      manifestsDir: writeManifestsDir(dir, "polyfill", { "seed-flip.json": shippedPolyfillManifest() }),
      referenceFixturesDir: writeManifestsDir(dir, "reference", { "seed-flip.json": referenceFixtureManifest() }),
    }).finally(() => __setCrashPointHookForTest(null));
    assert.equal(summary.errors, 0);
    assert.equal(summary.invalidatedRecords, 2, "count includes the first attempt's committed delete");
    assert.equal(summary.invalidatedConnectors, 1);
    assert.equal(recordCount(CONNECTOR_ID), 0);
    for (const id of ["cin_cumulative_a", "cin_cumulative_b"]) {
      assert.equal(searchProjectionRowCount(id), 0, `no lexical/semantic rows survive for ${id}`);
    }
  })
);

test(
  "unchanged-manifest shipped-origin marking retries through writer contention and still reconciles behind instances",
  withTmpDb(async ({ dir }) => {
    await registerConnector(generationManifestV2());
    await seedGenerationInstance("cin_gen_unchanged_busy", "unchanged-busy@example.com");
    getDb().prepare("UPDATE connector_instances SET record_identity_generation = 0 WHERE connector_instance_id = ?")
      .run("cin_gen_unchanged_busy");
    await ingestOldGenerationItems({
      connector_id: GENERATION_STORAGE_CONNECTOR_ID,
      connector_instance_id: "cin_gen_unchanged_busy",
    });
    // A second connection holding the SQLite write lock, opened through the
    // same driver package so the two actually contend: the unchanged
    // path's marking write meets SQLITE_BUSY and must retry, not fail
    // the pass before generation reconcile runs.
    const { SqliteDriver: Database } = await import("../server/sqlite-driver.ts");
    const sibling = new Database(join(dir, "pdpp.sqlite"), { timeout: 0 });
    const previousBusyTimeout = getDb().pragma("busy_timeout", { simple: true }) as number;
    let held = false;
    try {
      sibling.pragma("busy_timeout = 0");
      sibling.exec("BEGIN IMMEDIATE");
      held = true;
      getDb().pragma("busy_timeout = 0");
      const lines: string[] = [];
      const summary = await reconcilePolyfillManifests({
        enabled: true,
        // Release the lock the moment the marking write reports its retry, so the retry succeeds.
        log: (line) => {
          lines.push(line);
          if (held && line.includes("shipped-origin marking") && line.includes("retrying")) {
            held = false;
            sibling.exec("ROLLBACK");
          }
        },
        manifestsDir: writeManifestsDir(dir, "polyfill", { "generation-fixture.json": generationManifestV2() }),
        referenceFixturesDir: writeManifestsDir(dir, "reference", {}),
      });
      assert.equal(summary.errors, 0, lines.join("\n"));
      assert.equal(summary.unchanged, 1);
      assert.ok(
        lines.some((line) => line.includes("shipped-origin marking") && line.includes("retrying")),
        lines.join("\n")
      );
      assert.equal(summary.invalidatedRecords, 2, "behind instance is still reconciled that pass");
      assert.equal(recordIdentityGeneration("cin_gen_unchanged_busy"), 1);
    } finally {
      // Restore even when the marking write never contended (or the retry
      // log wording changed): a held sibling lock or a zero busy_timeout
      // must not leak into the rest of the test.
      if (held) {
        held = false;
        sibling.exec("ROLLBACK");
      }
      getDb().pragma(`busy_timeout = ${previousBusyTimeout}`);
      sibling.close();
    }
  })
);

test(
  "connector-wide teardown discovers history-only and binding-only streams",
  withTmpDb(async () => {
    await registerConnector(referenceFixtureManifest());
    const instanceId = "cin_history_binding_only";
    await createSqliteConnectorInstanceStore().upsert({
      connectorId: CONNECTOR_ID,
      connectorInstanceId: instanceId,
      createdAt: "2026-06-01T00:00:00Z",
      displayName: instanceId,
      ownerSubjectId: "owner-history-binding-test",
      sourceBinding: { account_hint: "history-binding@example.com" },
      sourceBindingKey: "history-binding@example.com",
      sourceKind: "account",
      status: "active",
      updatedAt: "2026-06-01T00:00:00Z",
    });
    const db = getDb();
    // History-only stream: live records pruned, only record_changes left.
    db.prepare(
      `INSERT INTO record_changes (connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at, deleted)
       VALUES (?, ?, 'history_only', 'gone:1', 1, '{}', '2026-06-01T00:00:00Z', 1)`
    ).run(CONNECTOR_ID, instanceId);
    // Binding-only stream: only a blob binding (and its blob) left.
    db.prepare(
      `INSERT INTO blobs (blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256, data)
       VALUES ('blob_sha256_history_binding', ?, ?, 'binding_only', 'gone:2', 'text/plain', 1, 'history-binding-sha', X'61')`
    ).run(CONNECTOR_ID, instanceId);
    db.prepare(
      `INSERT INTO blob_bindings (blob_id, connector_id, connector_instance_id, stream, record_key)
       VALUES ('blob_sha256_history_binding', ?, ?, 'binding_only', 'gone:2')`
    ).run(CONNECTOR_ID, instanceId);
    // Semantic leftovers on both streams, with no embedding backend
    // configured: teardown must still purge them, under both index kinds
    // (blob and rowid/vec, including a vec-only orphan).
    for (const stream of ["history_only", "binding_only"]) {
      seedSearchProjectionRows(instanceId, stream);
    }
    // Projection-only stream: no record family at all, only search rows.
    // Connector-wide discovery must surface it or they survive.
    seedSearchProjectionRows(instanceId, "projection_only");
    assert.ok(searchProjectionRowCount(instanceId) > 0);
    const count = (sql: string) => (db.prepare(sql).get(instanceId) as { n: number }).n;
    assert.equal(count("SELECT COUNT(*) AS n FROM record_changes WHERE connector_instance_id = ?"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM blob_bindings WHERE connector_instance_id = ?"), 1);

    const result = await deleteAllRecordsForConnector(CONNECTOR_ID);

    assert.deepEqual([...result.streams].sort(), ["binding_only", "history_only", "projection_only"]);
    assert.equal(result.deletedCount, 0, "no live records existed to count");
    assert.equal(count("SELECT COUNT(*) AS n FROM record_changes WHERE connector_instance_id = ?"), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM blob_bindings WHERE connector_instance_id = ?"), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM semantic_search_meta WHERE connector_instance_id = ?"), 0);
    assert.equal(
      searchProjectionRowCount(instanceId),
      0,
      "lexical index/meta and semantic meta/backfill/blob/rowid/vec all purged with no backend configured"
    );
  })
);

test("registration retry is narrowed to the concurrent-insert unique violation", async () => {
  const { isConcurrentRegistrationUniqueViolation } = await import("../server/polyfill-manifest-reconcile.ts");
  assert.equal(
    isConcurrentRegistrationUniqueViolation({ code: "23505", constraint: "connectors_pkey", table: "connectors" }),
    true
  );
  assert.equal(
    isConcurrentRegistrationUniqueViolation({
      code: "23505",
      message: 'duplicate key value violates unique constraint "connector_accepted_declarations_pkey"',
    }),
    true
  );
  assert.equal(
    isConcurrentRegistrationUniqueViolation({
      code: "23505",
      constraint: "source_declarations_source_id_key",
      table: "source_declarations",
    }),
    false,
    "an unrelated unique violation surfaces immediately"
  );
  assert.equal(isConcurrentRegistrationUniqueViolation({ code: "23503", table: "connectors" }), false);
});
