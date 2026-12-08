// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";

import {
  computePostgresSchemaCatalogDigest,
  dropPostgresTestTemplate,
  ensurePostgresTestTemplate,
} from "../scripts/postgres-test-template.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;

function adminUrl(connectionString) {
  const url = new URL(connectionString);
  url.pathname = "/postgres";
  return url.toString();
}

async function assertDatabaseDropped(targetDatabaseName) {
  const admin = new Pool({ connectionString: adminUrl(POSTGRES_URL) });
  try {
    const result = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [targetDatabaseName]);
    assert.equal(result.rowCount, 0);
  } finally {
    await admin.end();
  }
}

async function databaseShape(connectionString, pools) {
  const pool = new Pool({ connectionString });
  pools.push(pool);
  const database = await pool.query(
    `SELECT pg_encoding_to_char(encoding) AS encoding, datcollate, datctype
       FROM pg_database
      WHERE datname = current_database()`
  );
  const extensions = await pool.query("SELECT extname, extversion FROM pg_extension ORDER BY extname");
  const migrations = await pool.query("SELECT migration_id FROM storage_migration_ledger ORDER BY migration_id");
  return {
    collation: database.rows[0],
    extensions: extensions.rows,
    migrations: migrations.rows.map((row) => row.migration_id),
    schemaVersion: await computePostgresSchemaCatalogDigest(connectionString),
  };
}

async function closePools(pools) {
  await Promise.all(pools.map((pool) => pool.end()));
}

function databaseName(suffix) {
  return `pdpp_test_temp_helper_${suffix}_${randomBytes(4).toString("hex")}_0`;
}

if (POSTGRES_URL) {
  test("temporary Postgres clones match cold bootstrap and keep changes isolated", async () => {
    const runnerId = randomBytes(16).toString("hex");
    const { identityDigest, templateName } = await ensurePostgresTestTemplate(POSTGRES_URL, runnerId);
    const coldDatabase = databaseName("cold_equivalence");
    const firstClone = databaseName("clone_isolation_a");
    const secondClone = databaseName("clone_isolation_b");

    try {
      const coldPools = [];
      const coldShape = await withTemporaryPostgresDatabase(
        {
          closeConnections: async () => {
            await closePostgresStorage();
            await closePools(coldPools);
          },
          connectionString: POSTGRES_URL,
          databaseName: coldDatabase,
          templateName: null,
        },
        async (connectionString) => {
          await initPostgresStorage({ backend: "postgres", databaseUrl: connectionString });
          return databaseShape(connectionString, coldPools);
        }
      );
      let firstCloneShape;
      const firstClonePools = [];
      await withTemporaryPostgresDatabase(
        {
          closeConnections: () => closePools(firstClonePools),
          connectionString: POSTGRES_URL,
          databaseName: firstClone,
          templateName,
          templateIdentity: identityDigest,
        },
        async (connectionString) => {
          firstCloneShape = await databaseShape(connectionString, firstClonePools);
          const pool = new Pool({ connectionString });
          firstClonePools.push(pool);
          await pool.query("CREATE TABLE clone_isolation_probe (value text NOT NULL)");
          await pool.query("INSERT INTO clone_isolation_probe VALUES ('first clone only')");
        }
      );
      let secondCloneProbe;
      const secondClonePools = [];
      await withTemporaryPostgresDatabase(
        {
          closeConnections: () => closePools(secondClonePools),
          connectionString: POSTGRES_URL,
          databaseName: secondClone,
          templateName,
          templateIdentity: identityDigest,
        },
        async (connectionString) => {
          const pool = new Pool({ connectionString });
          secondClonePools.push(pool);
          const { rows } = await pool.query("SELECT to_regclass('public.clone_isolation_probe') AS relation");
          secondCloneProbe = rows[0]?.relation;
        }
      );

      assert.deepEqual(firstCloneShape, coldShape);
      assert.equal(secondCloneProbe, null, "writes to one clone must not appear in a later clone");
    } finally {
      await closePostgresStorage();
      await dropPostgresTestTemplate(POSTGRES_URL, templateName);
    }
  });

  test("temporary Postgres database helper closes connections before dropping the database", async () => {
    const temporaryDatabase = databaseName("close");
    let temporaryPool;
    let closed = false;

    await withTemporaryPostgresDatabase(
      {
        closeConnections: async () => {
          await temporaryPool.end();
          closed = true;
        },
        connectionString: POSTGRES_URL,
        databaseName: temporaryDatabase,
      },
      async (connectionString) => {
        temporaryPool = new Pool({ connectionString });
        const result = await temporaryPool.query("SELECT current_database() AS database_name");
        assert.equal(result.rows[0]?.database_name, temporaryDatabase);
      }
    );

    assert.equal(closed, true);

    await assertDatabaseDropped(temporaryDatabase);
  });

  test("temporary Postgres database helper preserves a callback failure", async () => {
    const temporaryDatabase = databaseName("callback");
    const callbackError = new Error("callback failed");

    await assert.rejects(
      withTemporaryPostgresDatabase({ connectionString: POSTGRES_URL, databaseName: temporaryDatabase }, () => {
        throw callbackError;
      }),
      (error) => error === callbackError
    );

    await assertDatabaseDropped(temporaryDatabase);
  });

  test("temporary Postgres database helper reports a cleanup failure after dropping the database", async () => {
    const temporaryDatabase = databaseName("cleanup");
    const cleanupError = new Error("cleanup failed");

    await assert.rejects(
      withTemporaryPostgresDatabase(
        {
          closeConnections: () => {
            throw cleanupError;
          },
          connectionString: POSTGRES_URL,
          databaseName: temporaryDatabase,
        },
        () => undefined
      ),
      (error) => error === cleanupError
    );

    await assertDatabaseDropped(temporaryDatabase);
  });

  test("temporary Postgres database helper preserves callback and cleanup failures", async () => {
    const temporaryDatabase = databaseName("combined");
    const callbackError = new Error("callback failed");
    const cleanupError = new Error("cleanup failed");

    await assert.rejects(
      withTemporaryPostgresDatabase(
        {
          closeConnections: () => {
            throw cleanupError;
          },
          connectionString: POSTGRES_URL,
          databaseName: temporaryDatabase,
        },
        () => {
          throw callbackError;
        }
      ),
      (error) =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        error.errors[0] === callbackError &&
        error.errors[1] === cleanupError
    );

    await assertDatabaseDropped(temporaryDatabase);
  });

  test("temporary Postgres database helper refuses database options together with a template", async () => {
    // A clone keeps the template's collation, so options given with a template would be dropped without a word.
    const temporaryDatabase = databaseName("optsplustemplate");
    let called = false;
    await assert.rejects(
      withTemporaryPostgresDatabase(
        {
          connectionString: POSTGRES_URL,
          databaseName: temporaryDatabase,
          databaseOptions: "TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'",
          templateName: "some_template",
        },
        () => {
          called = true;
        }
      ),
      /databaseOptions cannot be combined with a template/
    );
    assert.equal(called, false);
    await assertDatabaseDropped(temporaryDatabase);
  });
} else {
  test("temporary Postgres database helper (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => undefined);
}
