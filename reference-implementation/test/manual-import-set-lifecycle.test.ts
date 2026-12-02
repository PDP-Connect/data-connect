// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { setTimeout } from "node:timers/promises";
import { CONNECTOR_ID_RENAME_MIGRATION_ID, migrateRenamedConnectorIdsPostgres, migrateRenamedConnectorIdsSqlite } from "../server/connector-id-rename-migration.ts";
import { closeDb, initDb } from "../server/db.ts";
import { manualImportSetRenameRankSql } from "../server/manual-import-set-evidence.ts";
import { bootstrapPostgresSchema, closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { cleanExpiredManualUploadStaging, cleanRetryableManualImportSets } from "../server/routes/ref-manual-upload-draft-connection.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { createPostgresManualUploadArtifactStore, createSqliteManualUploadArtifactStore } from "../server/stores/manual-upload-artifact-store.ts";
import { getManualImportSetForRun, manualImportSetDirectory } from "../server/stores/manual-import-set-store.ts";
import { seedCollision, type Query } from "./helpers/rename-collision-fixtures.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const purge = {
  deleteRecordRejectionsPostgres: async () => 0,
  deleteRecordRejectionsSqlite: () => 0,
  deleteRecordRowsPostgres: async () => 0,
  deleteRecordRowsSqlite: () => 0,
  enumerateStreams: async () => ({ connectorId: "", connectorInstanceId: "", streams: [] }),
  teardownProjection: async () => {},
};

for (const backend of ["sqlite", "postgres"] as const) {
  const pg = backend === "postgres";
  const startupSweep = (base: string) => cleanExpiredManualUploadStaging(
    base, pg ? createPostgresManualUploadArtifactStore() : createSqliteManualUploadArtifactStore()
  );

  function withDatabase(
    name: string,
    run: (query: Query, migrate: () => Promise<{ deferred?: true }>, restart: () => Promise<void>) => Promise<void>
  ) {
    const skip = pg && !configuredPostgresTestUrl ? "PDPP_TEST_POSTGRES_URL unset" : false;
    test(`${backend} ${name}`, { skip }, async () => {
      if (pg) {
        await withTemporaryPostgresDatabase({
          connectionString: configuredPostgresTestUrl!,
          databaseName: `pdpp_test_import_lifecycle_${process.pid}_${Date.now()}`,
          closeConnections: closePostgresStorage,
        }, async databaseUrl => {
          await initPostgresStorage({ backend, databaseUrl });
          try {
            await run(async sql => (await postgresQuery(sql)).rows, async () => {
              const client = await getPostgresPool().connect();
              try {
                return await migrateRenamedConnectorIdsPostgres(client);
              } finally {
                client.release();
              }
            }, async () => {
              await closePostgresStorage();
              await initPostgresStorage({ backend, databaseUrl });
            });
          } finally {
            await closePostgresStorage();
          }
        });
      } else {
        const directory = await mkdtemp(join(tmpdir(), "import-lifecycle-db-"));
        const path = join(directory, "vault.db");
        let db = initDb(path);
        try {
          await run(async sql => {
            if (sql.startsWith("SELECT")) return db.prepare(sql).all() as Record<string, unknown>[];
            db.exec(sql);
            return [];
          }, async () => migrateRenamedConnectorIdsSqlite(db), async () => {
            closeDb();
            db = initDb(path);
          });
        } finally {
          closeDb();
          await rm(directory, { recursive: true, force: true });
        }
      }
    });
  }

  for (const survivor of [0, 1]) {
    const label = survivor === 0 ? "old id" : "canonical id";
    withDatabase(`rename defers two running imports, then preserves staging under the ${label}`, async (query, migrate) => {
      const base = await mkdtemp(join(tmpdir(), "rename-staged-"));
      try {
        await seedCollision(query, "manual_import_sets");
        const connectionIds = ["inst_old", "inst_new"];
        const setIds = ["active-done_old", "active-done_new"];
        await query("UPDATE run_history SET completed_at = NULL, status = 'running' WHERE run_id = 'run_active-done_new'");
        for (const id of setIds) {
          const directory = manualImportSetDirectory(base, id);
          await mkdir(directory, { recursive: true });
          await writeFile(join(directory, "export.csv"), id);
        }

        const assertInput = async (side: number) => {
          const id = setIds[side]!;
          assert.equal(await getManualImportSetForRun(connectionIds[side]!, `run_${id}`), id);
          assert.equal(await readFile(join(manualImportSetDirectory(base, id), "export.csv"), "utf8"), id);
        };
        if (pg) {
          await query(`DELETE FROM storage_migration_ledger WHERE migration_id = '${CONNECTOR_ID_RENAME_MIGRATION_ID}'`);
          await bootstrapPostgresSchema();
          assert.deepEqual(
            await query(`SELECT status FROM storage_migration_ledger WHERE migration_id = '${CONNECTOR_ID_RENAME_MIGRATION_ID}'`),
            [{ status: "blocked" }]
          );
        } else {
          assert.equal((await migrate()).deferred, true);
        }
        await cleanRetryableManualImportSets(base);
        await assertInput(0);
        await assertInput(1);
        assert.deepEqual(await query("SELECT connector_id FROM connectors ORDER BY connector_id"), [
          { connector_id: "claude-code" }, { connector_id: "claude_code" },
        ]);

        const completed = 1 - survivor;
        await query(`UPDATE acquisition_batches SET accepted_count = 1 WHERE batch_id = '${setIds[completed]}'`);
        await query(`UPDATE run_history SET completed_at = '2026-12-02', status = 'succeeded' WHERE run_id = 'run_${setIds[completed]}'`);
        if (pg) {
          await bootstrapPostgresSchema();
          assert.deepEqual(
            await query(`SELECT status FROM storage_migration_ledger WHERE migration_id = '${CONNECTOR_ID_RENAME_MIGRATION_ID}'`),
            [{ status: "complete" }]
          );
        } else {
          assert.equal((await migrate()).deferred, undefined);
        }
        await cleanRetryableManualImportSets(base);
        await assertInput(survivor);
        await assert.rejects(readFile(join(manualImportSetDirectory(base, setIds[completed]!), "export.csv")), { code: "ENOENT" });
        assert.equal((await query("SELECT batch_id FROM acquisition_batches WHERE batch_id LIKE 'active-done_%'")).length, 2);
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    });
  }

  if (pg) withDatabase("rename waits for a concurrent run reservation before ranking claims", async (query, migrate) => {
    await seedCollision(query, "manual_import_sets");
    const writer = await getPostgresPool().connect();
    await writer.query("BEGIN");
    let rename: ReturnType<typeof migrate> | undefined;
    try {
      await writer.query("UPDATE manual_import_sets SET run_id = 'run_raced' WHERE set_id = 'set_new'");
      rename = migrate();
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (await query(`SELECT 1 FROM pg_locks WHERE relation = 'manual_import_sets'::regclass
          AND mode = 'ExclusiveLock' AND NOT granted`)).length > 0;
        if (!waiting) await setTimeout(10);
      }
      assert.ok(waiting, "the rename must wait for the claim writer");
      const rank = (await writer.query(`SELECT ${manualImportSetRenameRankSql()} AS rank
        FROM manual_import_sets WHERE set_id = 'set_new'`)).rows[0]?.rank;
      assert.equal(rank, 0, "a run reservation owns staging even before history is written");
      await writer.query("COMMIT");
      assert.equal((await rename).deferred, undefined);
      assert.equal(await getManualImportSetForRun("inst_new", "run_raced"), "set_new");
      assert.deepEqual(await query("SELECT released FROM manual_import_sets WHERE set_id = 'set_old'"), [{ released: 1 }]);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await rename;
    }
  });

  withDatabase("rolled-back source deletion keeps the same files after restart and sweep", async (query, _migrate, restart) => {
    const base = await mkdtemp(join(tmpdir(), "delete-staged-"));
    try {
      await seedCollision(query, "manual_import_sets");
      const store = pg ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
      await query("UPDATE run_history SET completed_at = '2026-12-02' WHERE connector_instance_id = 'inst_old'");
      const file = join(manualImportSetDirectory(base, "set_old"), "export.csv");
      const content = Buffer.from([0, 255, 48, 9, 10]);
      await mkdir(manualImportSetDirectory(base, "set_old"), { recursive: true });
      await writeFile(file, content);
      const remove = () => store.deleteConnection("inst_old", { importBaseDir: base, ownerSubjectId: "owner_local", purge });
      await assert.rejects(remove, { code: "connection_run_active" });

      await query("UPDATE manual_import_sets SET run_id = NULL WHERE connection_id = 'inst_old' AND run_id NOT IN (SELECT run_id FROM run_history)");
      if (pg) {
        await query(`CREATE FUNCTION refuse_source_delete() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'test source delete failure'; END; $$`);
        await query("CREATE TRIGGER refuse_source_delete BEFORE DELETE ON connector_instances FOR EACH ROW EXECUTE FUNCTION refuse_source_delete()");
      } else {
        await query(`CREATE TRIGGER refuse_source_delete BEFORE DELETE ON connector_instances BEGIN
          SELECT RAISE(ABORT, 'test source delete failure'); END;`);
      }
      // A path that cannot be used for pre-commit trash must not prevent the
      // database from reaching the failing DELETE.
      const staging = join(base, "_staging");
      await writeFile(staging, "no pre-commit file movement");
      await assert.rejects(remove, /test source delete failure/);
      await rm(staging);
      await restart();
      await startupSweep(base);
      assert.ok(await store.get("inst_old"));
      const setId = await getManualImportSetForRun("inst_old", "run_imported");
      assert.equal(setId, "set_old");
      assert.deepEqual(await readFile(join(manualImportSetDirectory(base, setId), "export.csv")), content);
      assert.deepEqual(await query("SELECT connector_instance_id FROM connector_instance_tombstones"), []);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  withDatabase("a committed source delete succeeds despite a failed file removal and startup sweeps it", async (query, _migrate, restart) => {
    const base = await mkdtemp(join(tmpdir(), "delete-orphan-"));
    try {
      await seedCollision(query, "manual_import_sets");
      await query("UPDATE run_history SET completed_at = '2026-12-02' WHERE connector_instance_id = 'inst_old'");
      await query("UPDATE manual_import_sets SET run_id = NULL WHERE connection_id = 'inst_old' AND run_id NOT IN (SELECT run_id FROM run_history)");
      const store = pg ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
      const directory = manualImportSetDirectory(base, "set_old");
      const file = join(directory, "export.csv");
      await mkdir(directory, { recursive: true });
      await writeFile(file, "waiting for sweep");
      const otherDirectory = manualImportSetDirectory(base, "unique_old");
      await mkdir(otherDirectory);
      await writeFile(join(otherDirectory, "export.csv"), "removed after commit");
      const originalRm = fs.rm;
      let failedAfterCommit = false;
      const removal = mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
        if (args[0] !== directory) return originalRm(...args);
        failedAfterCommit = (await store.get("inst_old")) === null;
        throw Object.assign(new Error("injected removal failure"), { code: "EACCES" });
      });
      try {
        await store.deleteConnection("inst_old", { importBaseDir: base, ownerSubjectId: "owner_local", purge });
      } finally {
        removal.mock.restore();
      }
      assert.equal(failedAfterCommit, true);
      assert.equal(await store.get("inst_old"), null);
      assert.deepEqual(await query("SELECT set_id FROM manual_import_sets WHERE connection_id = 'inst_old'"), []);
      assert.equal(await readFile(file, "utf8"), "waiting for sweep");
      await assert.rejects(readFile(join(otherDirectory, "export.csv")), { code: "ENOENT" });
      await restart();
      await startupSweep(base);
      await assert.rejects(readFile(file), { code: "ENOENT" });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  withDatabase("startup sweep protects every named set and removes unclaimed and trash directories", async (query, _migrate, restart) => {
    const base = await mkdtemp(join(tmpdir(), "sweep-sets-"));
    try {
      await seedCollision(query, "manual_import_sets");
      await query("UPDATE manual_import_sets SET set_id = 'trash-claimed', released = 1 WHERE set_id = 'tie_new'");
      await query("UPDATE manual_import_sets SET released = 1, cleaned = 1 WHERE set_id = 'tie_old'");
      const claimed = [
        "publishing-done_old", "reserved-done_old", "active-done_old", "set_old",
        "active-failed_new", "set_new", "trash-claimed", "tie_old",
      ];
      const abandoned = [
        manualImportSetDirectory(base, "unclaimed"),
        manualImportSetDirectory(base, "trash-unclaimed"),
        join(base, "_staging", "_deleted_sources", "source-old"),
      ];
      const kept = claimed.map(id => manualImportSetDirectory(base, id));
      for (const directory of [...abandoned, ...kept]) {
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "export.csv"), directory);
      }
      for (const directory of kept) await utimes(directory, new Date(0), new Date(0));
      await restart();
      await startupSweep(base);
      for (const directory of kept) assert.equal(await readFile(join(directory, "export.csv"), "utf8"), directory);
      for (const directory of abandoned) await assert.rejects(readFile(join(directory, "export.csv")), { code: "ENOENT" });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
  withDatabase("startup sweep protects an open upload before publication claims a set", async query => {
    const base = await mkdtemp(join(tmpdir(), "sweep-upload-"));
    try {
      await query("INSERT INTO connectors (connector_id, manifest, created_at) VALUES ('upload-fixture', '{}', '2026-12-02')");
      const artifacts = pg ? createPostgresManualUploadArtifactStore() : createSqliteManualUploadArtifactStore();
      const artifactId = "mua_open";
      const directory = join(base, "_staging", "upload-fixture", artifactId);
      const stagingPath = join(directory, "export.csv");
      await artifacts.insert({
        artifactId, connectorId: "upload-fixture", fileName: "export.csv",
        ownerSubjectId: "owner_local", stagingPath, status: "uploaded",
      });
      assert.deepEqual(await query("SELECT set_id FROM manual_import_sets"), []);
      await mkdir(directory, { recursive: true });
      const handle = await fs.open(stagingPath, "wx");
      try {
        await handle.writeFile("upload still open");
        await utimes(directory, new Date(0), new Date(0));
        await startupSweep(base);
        assert.equal(await readFile(stagingPath, "utf8"), "upload still open");
      } finally {
        await handle.close();
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

}
