// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Postgres counterpart of retired-connector-id-migration.test.ts: the boot
 * migration renames stored retired connector ids once, behind a receipt, and a
 * collision it cannot resolve leaves every row as it was and the receipt
 * `blocked`. Requires `PDPP_TEST_POSTGRES_URL`; skipped, and declared as
 * skipped, when unset.
 */

import { observationScenarios, seedObservationScenario, assertObservationScenario, collisionTables, seedCollision, assertCollision, bindingScenarios, seedBindingScenario, assertBindingScenario, key } from "./helpers/rename-collision-fixtures.ts";
import { createPostgresAcquisitionBatchStore } from "../server/stores/acquisition-batch-store.ts";
import { LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID } from "../server/postgres-migration-ledger.ts";
import assert from "node:assert/strict";
import test from "node:test";

import {
  CONNECTOR_ID_RENAME_MIGRATION_ID,
  describeConnectorIdRename,
  migrateRenamedConnectorIdsPostgres,
} from "../server/connector-id-rename-migration.ts";
import {
  bootstrapPostgresSchema,
  closePostgresStorage,
  getPostgresPool,
  initPostgresStorage,
} from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const NOW = "2026-11-14T00:00:00.000Z";

type Pool = ReturnType<typeof getPostgresPool>;

let tempCounter = 0;
async function withTempDb(baseUrl: string, fn: (url: string) => Promise<void>): Promise<void> {
  tempCounter += 1;
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: baseUrl,
      databaseName: `retired_ids_${process.pid}_${tempCounter}`,
    },
    fn
  );
}

async function seedConnector(pool: Pool, connectorId: string): Promise<void> {
  await pool.query("INSERT INTO connectors (connector_id, manifest, created_at) VALUES ($1, $2, $3)", [
    connectorId,
    JSON.stringify({ connector_id: connectorId, display_name: connectorId, streams: [] }),
    NOW,
  ]);
}

async function seedInstance(pool: Pool, instanceId: string, connectorId: string, binding: string): Promise<void> {
  await pool.query(
    `INSERT INTO connector_instances
       (connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
     VALUES ($1, 'owner_local', $2, $2, 'local_device', $3, $4, $4)`,
    [instanceId, connectorId, binding, NOW]
  );
}

async function ids(pool: Pool, table: string): Promise<string[]> {
  const result = await pool.query<{ connector_id: string }>(`SELECT connector_id FROM ${table} ORDER BY connector_id`);
  return result.rows.map((row) => row.connector_id);
}

async function receiptStatus(pool: Pool): Promise<string | undefined> {
  const result = await pool.query<{ status: string }>(
    "SELECT status FROM storage_migration_ledger WHERE migration_id = $1",
    [CONNECTOR_ID_RENAME_MIGRATION_ID]
  );
  return result.rows[0]?.status;
}

async function rearm(pool: Pool): Promise<void> {
  await pool.query("DELETE FROM storage_migration_ledger WHERE migration_id = $1", [CONNECTOR_ID_RENAME_MIGRATION_ID]);
}

if (POSTGRES_URL) {
  for (const scenario of [...collisionTables, ...bindingScenarios, ...observationScenarios]) {
    test(`startup collision: ${scenario}`, async () => {
      await withTempDb(POSTGRES_URL, async (url) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl: url });
        const pool = getPostgresPool();
        const query = async (sql: string) => (await pool.query(sql)).rows;
        if ((collisionTables as readonly string[]).includes(scenario)) await seedCollision(query, scenario);
        else if ((observationScenarios as readonly string[]).includes(scenario)) await seedObservationScenario(query, scenario);
        else await seedBindingScenario(query, scenario, true);
        await rearm(pool);
        let snapshot: string | undefined;
        for (let boot = 0; boot < 2; boot++) {
          await bootstrapPostgresSchema();
          if ((collisionTables as readonly string[]).includes(scenario)) await assertCollision(query, scenario);
          else if ((observationScenarios as readonly string[]).includes(scenario)) await assertObservationScenario(query, scenario);
          else await assertBindingScenario(query, scenario);
          if (scenario === "acquisition_batches") assert.equal((await createPostgresAcquisitionBatchStore().findByArtifactHash("owner_local", "claude-code", "same-digest"))?.batchId, "batch_new");
          const state = JSON.stringify(await query(`SELECT * FROM ${(observationScenarios as readonly string[]).includes(scenario) ? "connector_observation_runs" : (collisionTables as readonly string[]).includes(scenario) ? scenario : "device_source_instances"} ORDER BY 1, 2, 3`));
          if (snapshot) assert.equal(state, snapshot);
          snapshot = state;
        }
      });
    });
  }
  test("activation evidence rename preserves distinct evidence and deduplicates identical manifests", async () => {
    await withTempDb(POSTGRES_URL, async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = getPostgresPool();
      await pool.query(`INSERT INTO connector_activation_source_identity_evidence VALUES
        ('claude_code', 'same', 'same manifest', $1),
        ('claude-code', 'same', 'same manifest', $1),
        ('claude_code', 'other', 'other manifest', $1)`, [NOW]);
      const client = await pool.connect();
      try {
        const result = await migrateRenamedConnectorIdsPostgres(client);
        assert.equal(result.supersededRows.connector_activation_source_identity_evidence, 1);
        const rows = await client.query("SELECT connector_id,old_activation_id,canonical_manifest_json FROM connector_activation_source_identity_evidence ORDER BY old_activation_id");
        assert.deepEqual(rows.rows, [
          { connector_id: "claude-code", old_activation_id: "other", canonical_manifest_json: "other manifest" },
          { connector_id: "claude-code", old_activation_id: "same", canonical_manifest_json: "same manifest" },
        ]);
        assert.equal((await migrateRenamedConnectorIdsPostgres(client)).changedRows, 0);
      } finally { client.release(); }
    });
  });

  test("conflicting activation evidence blocks rename and preserves both rows", async () => {
    await withTempDb(POSTGRES_URL, async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = getPostgresPool();
      await pool.query(`INSERT INTO connector_activation_source_identity_evidence VALUES
        ('claude_code', 'same', 'old manifest', $1),
        ('claude-code', 'same', 'new manifest', $1)`, [NOW]);
      await rearm(pool);
      await assert.rejects(bootstrapPostgresSchema(), /connector_activation_source_identity_evidence/);
      assert.equal(await receiptStatus(pool), "blocked");
      assert.deepEqual(await ids(pool, "connector_activation_source_identity_evidence"), ["claude-code", "claude_code"]);
    });
  });

  test("binding recovery also survives a pending canonicalization sweep", async () => {
    await withTempDb(POSTGRES_URL, async url => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = getPostgresPool();
      const query = async (sql: string) => (await pool.query(sql)).rows;
      await seedBindingScenario(query, "null-pointer", true);
      await rearm(pool);
      await pool.query("DELETE FROM storage_migration_ledger WHERE migration_id = $1", [LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID]);
      await bootstrapPostgresSchema();
      await assertBindingScenario(query, "null-pointer");
      await bootstrapPostgresSchema();
      await assertBindingScenario(query, "null-pointer");
    });
  });

  test("unexpected unique collisions roll back and block the receipt", async () => {
    await withTempDb(POSTGRES_URL, async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = getPostgresPool();
      await pool.query("CREATE TABLE unexpected_bindings (id TEXT PRIMARY KEY, connector_id TEXT UNIQUE)");
      await pool.query("INSERT INTO unexpected_bindings VALUES ($1, $2), ($3, $4)", ["old", "claude_code", "new", "claude-code"]);
      await seedConnector(pool, "claude_code");
      await rearm(pool);
      await assert.rejects(bootstrapPostgresSchema(), /renamed_connector_ids_v3.*unexpected_bindings/);
      assert.equal(await receiptStatus(pool), "blocked");
      assert.deepEqual(await ids(pool, "unexpected_bindings"), ["claude-code", "claude_code"]);
      assert.deepEqual(await ids(pool, "connectors"), ["claude_code"]);
    });
  });

  test("boot renames retired ids across tables, parents first, and records a complete receipt", async () => {
    await withTempDb(POSTGRES_URL, async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = getPostgresPool();
      assert.equal(await receiptStatus(pool), "complete", "a store with no retired ids still completes the receipt");

      await seedConnector(pool, "claude_code");
      await seedInstance(pool, "inst_cc", "claude_code", "binding-a");
      await pool.query(
        `INSERT INTO connector_state (connector_id, connector_instance_id, stream, state_json, updated_at)
         VALUES ('claude_code', 'inst_cc', 'sessions', '{}', $1)`,
        [NOW]
      );
      await pool.query(
        `INSERT INTO device_enrollment_codes (enrollment_code_id, code_hash, owner_subject_id, connector_id, local_binding_id, created_at, expires_at)
         VALUES ('enc_1', 'h', 'owner_local', 'google_takeout', 'b', $1, $1)`,
        [NOW]
      );
      await rearm(pool);

      await bootstrapPostgresSchema();

      assert.deepEqual(await ids(pool, "connectors"), ["claude-code"]);
      assert.deepEqual(await ids(pool, "connector_instances"), ["claude-code"]);
      assert.deepEqual(await ids(pool, "connector_state"), ["claude-code"]);
      assert.deepEqual(await ids(pool, "device_enrollment_codes"), ["google-takeout"]);
      const manifest = await pool.query<{ manifest: { connector_id: string } }>("SELECT manifest FROM connectors");
      assert.equal(manifest.rows[0]?.manifest.connector_id, "claude-code");
      const label = await pool.query<{ display_name: string }>("SELECT display_name FROM connector_instances");
      assert.equal(label.rows[0]?.display_name, "claude-code", "a placeholder label equal to the old id follows the rename");
      assert.equal(await receiptStatus(pool), "complete");
    });
  });

  test("re-running the rename after it completed changes nothing, with or without the receipt", async () => {
    await withTempDb(POSTGRES_URL, async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = getPostgresPool();
      await seedConnector(pool, "google_messages");
      await seedInstance(pool, "inst_gm", "google_messages", "binding-a");
      await rearm(pool);
      await bootstrapPostgresSchema();
      assert.deepEqual(await ids(pool, "connector_instances"), ["google-messages"]);

      const snapshot = async () =>
        JSON.stringify([
          (await pool.query("SELECT * FROM connectors ORDER BY connector_id")).rows,
          (await pool.query("SELECT * FROM connector_instances ORDER BY connector_instance_id")).rows,
        ]);
      const afterFirstRun = await snapshot();

      // The receipt is gone, so the scan runs again over rows that no longer hold a retired id.
      await rearm(pool);
      await bootstrapPostgresSchema();
      assert.equal(await receiptStatus(pool), "complete");
      assert.equal(await snapshot(), afterFirstRun, "a second scan rewrites nothing");

      const client = await pool.connect();
      try {
        assert.equal(
          (await migrateRenamedConnectorIdsPostgres(client)).changedRows,
          0,
          "the function itself is a no-op on a migrated store"
        );
      } finally {
        client.release();
      }
      assert.equal(await snapshot(), afterFirstRun);
    });
  });

  test("a complete receipt makes later boots skip the scan", async () => {
    await withTempDb(POSTGRES_URL, async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = getPostgresPool();
      await seedConnector(pool, "apple_photos");
      await bootstrapPostgresSchema();
      assert.deepEqual(await ids(pool, "connectors"), ["apple_photos"], "receipt was already complete: no rewrite");
    });
  });

  test("binding collisions preserve instance identities and complete the receipt", async () => {
    await withTempDb(POSTGRES_URL, async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const pool = getPostgresPool();
      await pool.query(
        `INSERT INTO device_exporters
        (device_id, owner_subject_id, display_name, created_at, updated_at)
        VALUES ('dev', 'owner_local', 'device', $1, $1)`,
        [NOW]
      );
      for (const [id, connector] of [
        ["old", "claude_code"],
        ["new", "claude-code"],
      ] as const) {
        await seedConnector(pool, connector);
        await seedInstance(pool, `inst_${id}`, connector, key("binding-a"));
        await pool.query(
          `INSERT INTO records
          (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
          VALUES ($1, $2, 'sessions', 'record', $3, $4, 'record')`,
          [connector, `inst_${id}`, JSON.stringify({ id }), NOW]
        );
        await pool.query(
          `INSERT INTO device_source_instances
          (source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id, created_at, updated_at)
          VALUES ($1, 'dev', $2, $3, 'binding-a', $4, $4)`,
          [`src_${id}`, connector, `inst_${id}`, NOW]
        );
      }
      const currentInstance = (
        await pool.query("SELECT * FROM connector_instances WHERE connector_instance_id = 'inst_new'")
      ).rows;
      const currentSource = (
        await pool.query("SELECT * FROM device_source_instances WHERE source_instance_id = 'src_new'")
      ).rows;
      const client = await pool.connect();
      try {
        const result = await migrateRenamedConnectorIdsPostgres(client);
        assert.deepEqual(result.disambiguatedRows, { connector_instances: 1, device_source_instances: 1 });
        assert.match(describeConnectorIdRename(result)!, /binding collisions disambiguated/);
        assert.deepEqual(
          (await pool.query("SELECT * FROM connector_instances WHERE connector_instance_id = 'inst_new'")).rows,
          currentInstance
        );
        assert.deepEqual(
          (await pool.query("SELECT * FROM device_source_instances WHERE source_instance_id = 'src_new'")).rows,
          currentSource
        );
        assert.equal(
          (
            await pool.query(
              "SELECT source_binding_key FROM connector_instances WHERE connector_instance_id = 'inst_old'"
            )
          ).rows[0].source_binding_key,
          key("binding-a#renamed-from:claude_code")
        );
        assert.equal(
          (
            await pool.query(
              "SELECT local_binding_id FROM device_source_instances WHERE source_instance_id = 'src_old'"
            )
          ).rows[0].local_binding_id,
          "binding-a#renamed-from:claude_code"
        );
        assert.deepEqual(
          (await pool.query("SELECT connector_instance_id FROM records ORDER BY connector_instance_id")).rows,
          [{ connector_instance_id: "inst_new" }, { connector_instance_id: "inst_old" }]
        );
        assert.deepEqual(await ids(pool, "device_source_instances"), ["claude-code", "claude-code"]);
        assert.equal((await migrateRenamedConnectorIdsPostgres(client)).changedRows, 0);
      } finally {
        client.release();
      }
      await rearm(pool);
      await bootstrapPostgresSchema();
      assert.equal(await receiptStatus(pool), "complete");
    });
  });
} else {
  test("retired connector id Postgres migration tests (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => {
    // Declared so a skipped run is visible rather than silently absent.
  });
}

test("PostgreSQL connector rename never transfers origin to an existing definition", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set",
}, async () => {
  assert.ok(POSTGRES_URL);
  await withTempDb(POSTGRES_URL, async (url) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl: url });
    const pool = getPostgresPool();
    for (const id of [
      "apple_photos",
      "claude_code", "claude-code",
      "google_messages", "google-messages",
      "google_takeout", "google-takeout",
    ]) await seedConnector(pool, id);
    await pool.query(`INSERT INTO connector_definition_origins (connector_id, origin) VALUES
      ('apple_photos', 'added_on_server'),
      ('claude_code', 'added_on_server'), ('claude-code', 'shipped'),
      ('google_messages', 'shipped'), ('google-messages', 'added_on_server'),
      ('google_takeout', 'added_on_server')`);
    const client = await pool.connect();
    try {
      await migrateRenamedConnectorIdsPostgres(client);
      const { rows } = await client.query(
        `SELECT c.connector_id, o.origin FROM connectors c
         LEFT JOIN connector_definition_origins o USING (connector_id) ORDER BY c.connector_id`
      );
      assert.deepEqual(rows, [
        { connector_id: "apple-photos", origin: "added_on_server" },
        { connector_id: "claude-code", origin: "shipped" },
        { connector_id: "google-messages", origin: "added_on_server" },
        { connector_id: "google-takeout", origin: null },
      ]);
      assert.equal((await migrateRenamedConnectorIdsPostgres(client)).changedRows, 0);
    } finally {
      client.release();
    }
  });
});
