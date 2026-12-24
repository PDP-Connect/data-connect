// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Postgres driver for the generic, connector-agnostic record-identity-
 * generation reconcile mechanism (env-gated on `PDPP_TEST_POSTGRES_URL`).
 *
 * `polyfill-manifest-reconcile-invalidation.test.ts` proves the full set of
 * behaviors — fresh-instance seeding, the per-instance stamp,
 * sibling-connection survival, idempotent repeats — against SQLite only.
 * The PostgreSQL `ADD COLUMN IF NOT EXISTS` migration in `bootstrapPostgresSchema` and the one-statement stamp of a
 * raised generation run here against a real PostgreSQL backend.
 *
 * Target for local runs:
 *   docker run --rm -d --name pg-pilot --log-driver none -p 55463:5432 \
 *     -e POSTGRES_USER=pdpp -e POSTGRES_PASSWORD=pdpp \
 *     -e POSTGRES_DB=pdpp_pilot \
 *     pgvector/pgvector:pg16
 *   PDPP_TEST_POSTGRES_URL=postgres://pdpp:pdpp@localhost:55463/pdpp_pilot \
 *     node --import tsx --test test/polyfill-manifest-reconcile-invalidation-postgres.test.ts
 */

import { FIXTURE_PUBLISHER } from "./helpers/fixture-source-declaration.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector as registerConnectorUntyped } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { reconcilePolyfillManifests } from "../server/polyfill-manifest-reconcile.ts";
import { markAllRenamedRecords } from "../server/records-renamed-notice.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest } from "../server/source-declaration-legacy-collection.ts";
import { ingestRecord as ingestRecordUntyped } from "../server/records.ts";
import { createPostgresConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

/** Reconcile, then date renamed records, in the order startServer does them. */
async function reconcileAtStartUp(options: Parameters<typeof reconcilePolyfillManifests>[0]) {
  const summary = await reconcilePolyfillManifests(options);
  await markAllRenamedRecords();
  return summary;
}

const POSTGRES_URL = configuredPostgresTestUrl;
const DEFAULT_VALUE_ZERO_RE = /0/;

interface Manifest {
  capabilities?: {
    record_identity?: { generation?: number };
    [key: string]: unknown;
  };
  connector_id: string;
  streams: { name: string; [key: string]: unknown }[];
  [key: string]: unknown;
}

const registerConnector = registerConnectorUntyped as (
  manifest: Manifest,
  options?: { backfillRetrievalIndexes?: boolean }
) => Promise<unknown>;
const ingestRecordForInstance = ingestRecordUntyped as (
  storageTarget: { connector_id: string; connector_instance_id: string },
  record: { stream: string; key: string; data: Record<string, unknown>; emitted_at: string }
) => Promise<unknown>;

if (POSTGRES_URL) {
  const databaseUrl: string = POSTGRES_URL;
  const CONNECTOR_ID = "generation-fixture-pg";
  const MANIFEST_URI = "https://registry.pdpp.dev/connectors/generation-fixture-pg";

  function withSourceDeclaration(manifest: Manifest): Manifest {
    return {
      ...manifest,
      source_declaration: snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest(manifest, {
        connectorImplementationId: MANIFEST_URI,
        publisherId: FIXTURE_PUBLISHER,
        sourceId: MANIFEST_URI,
      }),
    };
  }

  function generationManifestV1(overrides: Partial<Manifest> = {}): Manifest {
    return withSourceDeclaration({
      connector_id: CONNECTOR_ID,
      connector_key: CONNECTOR_ID,
      manifest_uri: MANIFEST_URI,
      display_name: "Generation fixture connector (Postgres)",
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
    return withSourceDeclaration({
      ...generationManifestV1(),
      capabilities: { record_identity: { generation: 1 } },
      version: "0.2.0",
      ...overrides,
    });
  }

  async function seedGenerationInstance(connectorInstanceId: string, sourceBindingKey: string): Promise<void> {
    const store = createPostgresConnectorInstanceStore();
    await store.upsert({
      connectorId: CONNECTOR_ID,
      connectorInstanceId,
      createdAt: "2026-06-01T00:00:00Z",
      displayName: connectorInstanceId,
      ownerSubjectId: "owner-generation-pg-test",
      sourceBinding: { account_hint: sourceBindingKey },
      sourceBindingKey,
      sourceKind: "account",
      status: "active",
      updatedAt: "2026-06-01T00:00:00Z",
    });
  }

  async function ingestOldGenerationItems(connectorInstanceId: string): Promise<void> {
    const items = [
      { content: "first", id: "old-scheme:0" },
      { content: "second", id: "old-scheme:1" },
    ];
    for (const data of items) {
      // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
      await ingestRecordForInstance(
        { connector_id: CONNECTOR_ID, connector_instance_id: connectorInstanceId },
        { data, emitted_at: "2026-06-05T09:15:22Z", key: data.id, stream: "items" }
      );
    }
  }

  async function recordCount(connectorInstanceId?: string): Promise<number> {
    const row = connectorInstanceId
      ? (
          await postgresQuery<{ n: string }>(
            "SELECT COUNT(*)::int AS n FROM records WHERE connector_id = $1 AND connector_instance_id = $2 AND deleted = FALSE",
            [CONNECTOR_ID, connectorInstanceId]
          )
        ).rows[0]
      : (
          await postgresQuery<{ n: string }>(
            "SELECT COUNT(*)::int AS n FROM records WHERE connector_id = $1 AND deleted = FALSE",
            [CONNECTOR_ID]
          )
        ).rows[0];
    return Number(row?.n ?? 0);
  }

  async function recordIdentityGeneration(connectorInstanceId: string): Promise<number> {
    const result = await postgresQuery<{ generation: number | string }>(
      "SELECT record_identity_generation AS generation FROM connector_instances WHERE connector_instance_id = $1",
      [connectorInstanceId]
    );
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    const row = result.rows[0];
    assert.ok(row, `expected a connector_instances row for ${connectorInstanceId}`);
    return Number(row.generation);
  }

  function writeManifestsDir(rootDir: string, subdir: string, manifests: Record<string, Manifest>): string {
    const dir = join(rootDir, subdir);
    mkdirSync(dir, { recursive: true });
    for (const [filename, manifest] of Object.entries(manifests)) {
      writeFileSync(join(dir, filename), JSON.stringify(manifest, null, 2));
    }
    return dir;
  }

  async function cleanupFixtureState(): Promise<void> {
    await postgresQuery("DELETE FROM records WHERE connector_id = $1", [CONNECTOR_ID]);
    await postgresQuery("DELETE FROM record_changes WHERE connector_id = $1", [CONNECTOR_ID]);
    await postgresQuery("DELETE FROM blob_bindings WHERE connector_id = $1", [CONNECTOR_ID]);
    await postgresQuery("DELETE FROM version_counter WHERE connector_id = $1", [CONNECTOR_ID]);
    await postgresQuery("DELETE FROM connector_instances WHERE connector_id = $1", [CONNECTOR_ID]);
    await postgresQuery("DELETE FROM connectors WHERE connector_id = $1", [CONNECTOR_ID]);
  }

  function withPostgresFixture(fn: (ctx: { dir: string }) => Promise<void>): () => Promise<void> {
    return async () => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const dir = mkdtempSync(join(tmpdir(), "pdpp-reconcile-invalidate-pg-"));
      try {
        await cleanupFixtureState();
        await fn({ dir });
      } finally {
        await cleanupFixtureState();
        rmSync(dir, { force: true, recursive: true });
        await closePostgresStorage();
        closeDb();
      }
    };
  }

  test(
    "[postgres] fresh schema: bootstrapPostgresSchema adds record_identity_generation as BIGINT NOT NULL DEFAULT 0",
    withPostgresFixture(async () => {
      const result = await postgresQuery<{ data_type: string; column_default: string; is_nullable: string }>(
        `SELECT data_type, column_default, is_nullable FROM information_schema.columns
         WHERE table_name = 'connector_instances' AND column_name = 'record_identity_generation'`
      );
      // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
      const column = result.rows[0];
      assert.ok(column, "record_identity_generation column exists on connector_instances after bootstrap");
      assert.equal(column.data_type, "bigint", "column type matches the documented BIGINT parity with SQLite INTEGER");
      assert.equal(column.is_nullable, "NO", "column is NOT NULL, matching the SQLite arm");
      assert.match(column.column_default, DEFAULT_VALUE_ZERO_RE, "column default is 0, matching the SQLite arm");
    })
  );

  test(
    "[postgres] migration is idempotent: re-running initPostgresStorage against an already-migrated DB does not error or reset data",
    withPostgresFixture(async () => {
      await registerConnector(generationManifestV1());
      await seedGenerationInstance("cin_gen_pg_migration", "migration@example.com");
      await postgresQuery(
        "UPDATE connector_instances SET record_identity_generation = 7 WHERE connector_instance_id = $1",
        ["cin_gen_pg_migration"]
      );

      // Re-run the bootstrap path a second time against the same DB, exactly
      // as a server restart would.
      await initPostgresStorage({ backend: "postgres", databaseUrl });

      assert.equal(
        await recordIdentityGeneration("cin_gen_pg_migration"),
        7,
        "re-running the migration (ADD COLUMN IF NOT EXISTS) must not reset an existing checkpoint"
      );
    })
  );

  test(
    "[postgres] new instance created after the manifest already declares generation 1 is seeded at 1, not 0 (upsert's Postgres COALESCE subquery)",
    withPostgresFixture(async () => {
      await registerConnector(generationManifestV2());
      await seedGenerationInstance("cin_gen_pg_fresh", "fresh@example.com");
      assert.equal(
        await recordIdentityGeneration("cin_gen_pg_fresh"),
        1,
        "the Postgres upsert seeding subquery (manifest #>> '{capabilities,record_identity,generation}') must match the SQLite json_extract arm"
      );
    })
  );

  test(
    "[postgres] a raised record_identity.generation clears nothing and dates the instance behind it",
    withPostgresFixture(async ({ dir }) => {
      await registerConnector(generationManifestV1());
      await seedGenerationInstance("cin_gen_pg_solo", "solo@example.com");
      assert.equal(
        await recordIdentityGeneration("cin_gen_pg_solo"),
        0,
        "baseline: fresh instance checkpoint starts at 0"
      );

      await ingestOldGenerationItems("cin_gen_pg_solo");
      assert.equal(await recordCount(), 2, "baseline: old-generation items persisted");

      const manifestsDir = writeManifestsDir(dir, "polyfill", { "generation-fixture-pg.json": generationManifestV2() });
      const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

      const summary = await reconcileAtStartUp({
        enabled: true,
        log: () => {
          /* intentionally empty */
        },
        manifestsDir,
        referenceFixturesDir,
      });

      assert.equal(await recordCount(), 2, "the earlier records stay");
      assert.equal(summary.invalidatedConnectors, 0);
      assert.equal(summary.invalidatedRecords, 0);
      assert.equal(summary.updated, 1, "manifest was re-registered to v0.2.0");
      assert.equal(summary.errors, 0);
      assert.equal(
        await recordIdentityGeneration("cin_gen_pg_solo"),
        1,
        "instance checkpoint advances to the shipped generation"
      );
    })
  );

  test(
    "[postgres] two instances of the same connector: only the one behind the declared generation is dated; neither loses records",
    withPostgresFixture(async ({ dir }) => {
      await registerConnector(generationManifestV1());
      await seedGenerationInstance("cin_gen_pg_behind", "behind@example.com");
      await ingestOldGenerationItems("cin_gen_pg_behind");

      const manifestsDirV2 = writeManifestsDir(dir, "polyfill-v2", {
        "generation-fixture-pg.json": generationManifestV2(),
      });
      await reconcileAtStartUp({
        enabled: true,
        log: () => {
          /* intentionally empty */
        },
        manifestsDir: manifestsDirV2,
        referenceFixturesDir: writeManifestsDir(dir, "reference-v2", {}),
      });
      assert.equal(await recordCount("cin_gen_pg_behind"), 2, "cin_gen_pg_behind keeps its earlier records");
      assert.equal(await recordIdentityGeneration("cin_gen_pg_behind"), 1);

      // Created AFTER the manifest already declares generation 1: seeded at 1
      // directly by the Postgres upsert subquery, never touched by reconcile.
      await seedGenerationInstance("cin_gen_pg_caught_up", "caught-up@example.com");
      assert.equal(await recordIdentityGeneration("cin_gen_pg_caught_up"), 1);
      await ingestRecordForInstance(
        { connector_id: CONNECTOR_ID, connector_instance_id: "cin_gen_pg_caught_up" },
        {
          data: { content: "current-scheme", id: "current-scheme:0" },
          emitted_at: "2026-06-06T09:15:22Z",
          key: "current-scheme:0",
          stream: "items",
        }
      );
      assert.equal(await recordCount("cin_gen_pg_caught_up"), 1, "baseline: only the caught-up instance has data");

      // An unrelated manifest edit (new description) bumps content but not
      // the declared generation. Reconciliation fires (manifest changed) and
      // must find zero instances behind generation 1.
      const evolved = generationManifestV2({ display_name: "Generation fixture connector (Postgres, copy revised)" });
      const manifestsDirV3 = writeManifestsDir(dir, "polyfill-v3", { "generation-fixture-pg.json": evolved });
      const summary = await reconcileAtStartUp({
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
        await recordCount("cin_gen_pg_caught_up"),
        1,
        "the caught-up instance's current-generation record survives untouched"
      );
      assert.equal(
        await recordIdentityGeneration("cin_gen_pg_behind"),
        1,
        "already-reconciled sibling checkpoint is unchanged"
      );
      assert.equal(
        await recordIdentityGeneration("cin_gen_pg_caught_up"),
        1,
        "caught-up instance checkpoint is unchanged"
      );

      // Prove the sibling is not just present but genuinely still
      // collectable (not left in some half-torn-down state).
      await ingestRecordForInstance(
        { connector_id: CONNECTOR_ID, connector_instance_id: "cin_gen_pg_caught_up" },
        {
          data: { content: "still collectable", id: "current-scheme:1" },
          emitted_at: "2026-06-07T09:15:22Z",
          key: "current-scheme:1",
          stream: "items",
        }
      );
      assert.equal(await recordCount("cin_gen_pg_caught_up"), 2, "caught-up instance remains fully collectable");
    })
  );

  test(
    "[postgres] repeating an already-completed generation reconcile is idempotent: no checkpoint regression, no error",
    withPostgresFixture(async ({ dir }) => {
      await registerConnector(generationManifestV1());
      await seedGenerationInstance("cin_gen_pg_repeat", "repeat@example.com");
      await ingestOldGenerationItems("cin_gen_pg_repeat");

      const manifestsDir = writeManifestsDir(dir, "polyfill", { "generation-fixture-pg.json": generationManifestV2() });
      const referenceFixturesDir = writeManifestsDir(dir, "reference", {});

      const first = await reconcileAtStartUp({
        enabled: true,
        log: () => {
          /* intentionally empty */
        },
        manifestsDir,
        referenceFixturesDir,
      });
      assert.equal(first.invalidatedRecords, 0);
      assert.equal(await recordIdentityGeneration("cin_gen_pg_repeat"), 1);

      // Re-run reconciliation with the SAME shipped manifest content the
      // connector is already registered under -- an ordinary repeat
      // startup, not a further manifest change.
      const second = await reconcileAtStartUp({
        enabled: true,
        log: () => {
          /* intentionally empty */
        },
        manifestsDir,
        referenceFixturesDir,
      });

      assert.equal(second.unchanged, 1, "second pass detects the manifest as unchanged");
      assert.equal(second.invalidatedConnectors, 0, "repeat reconcile must not invalidate again");
      assert.equal(second.invalidatedRecords, 0);
      assert.equal(second.errors, 0);
      assert.equal(
        await recordIdentityGeneration("cin_gen_pg_repeat"),
        1,
        "checkpoint is unchanged (not regressed, not incremented) by the idempotent repeat"
      );
      assert.equal(await recordCount("cin_gen_pg_repeat"), 2, "the earlier records are still there");
    })
  );

}
