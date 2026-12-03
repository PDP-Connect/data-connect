// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Proof that a process which is not the production server, and not an owner
 * command run on purpose, cannot open a database that lacks the test marker --
 * even when no test environment variable is set.
 *
 * The earlier guard ran only when `PDPP_TEST_POSTGRES_URL` or
 * `PDPP_REQUIRE_TEST_DATABASE` was set, so a scratch script that set neither
 * and called `initPostgresStorage` on the owner's URL was never checked. These
 * tests pin the inverse rule: the caller that declared nothing is refused.
 *
 * Each scenario builds its own throwaway database on the dedicated test
 * listener and never touches a database it did not create.
 */

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  closePostgresStorage,
  initExistingPostgresRepairStorage,
  initPostgresStorage,
  isPostgresStorageBackend,
} from "../server/postgres-storage.ts";
import {
  admitOwnerOperationDatabase,
  clearDeclaredStorageRoleForTest,
  declaredStorageRole,
  declareOwnerOperation,
  declareProductionServerProcess,
  ProductionDatabaseRefusedError,
  provisionTestDatabase,
  testDatabaseAdmissionRequired,
} from "../server/postgres-test-database-guard.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated";
const REFUSAL_PATTERN = /REFUSING to run tests against/;
const TEST_URL_ENV = "PDPP_TEST_POSTGRES_URL";
// At the real-wait ratchet's limit (test/real-wait-ratchet.test.ts), so this poll is not a wait it counts.
const ADMISSION_POLL_MS = 50;
const referenceImplementationRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function withUrlDatabase(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function adminQuery<T extends pg.QueryResultRow>(baseUrl: string, sql: string): Promise<T[]> {
  const client = new pg.Client({
    connectionString: withUrlDatabase(baseUrl, "postgres"),
  });
  await client.connect();
  try {
    return (await client.query<T>(sql)).rows;
  } finally {
    await client.end();
  }
}

/**
 * A database with no marker. By default it also has the production shape: an
 * empty `records` table, so a refused caller's footprint is checkable. Pass
 * `shaped: false` for a caller that must be admitted and bootstrap the schema.
 */
async function withUnmarkedDatabase(body: (url: string, dbName: string) => Promise<void>, shaped = true) {
  assert.ok(POSTGRES_URL);
  const dbName = `pdpp_test_roleproof_${randomBytes(4).toString("hex")}_0`;
  await adminQuery(POSTGRES_URL, `CREATE DATABASE "${dbName}"`);
  const url = withUrlDatabase(POSTGRES_URL, dbName);
  try {
    if (shaped) {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await client.query("CREATE TABLE records (id bigserial PRIMARY KEY, connector_id text NOT NULL)");
      } finally {
        await client.end();
      }
    }
    await body(url, dbName);
  } finally {
    await closePostgresStorage();
    await adminQuery(POSTGRES_URL, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  }
}

/** Every user table and the row count of `records`: what a refused caller must leave untouched. */
async function footprint(url: string): Promise<{ recordRows: number; tables: string[] }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const tables = await client.query<{ table_name: string }>(
      `SELECT table_schema || '.' || table_name AS table_name FROM information_schema.tables
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`,
    );
    const hasRecords = tables.rows.some((row) => row.table_name === "public.records");
    const records = hasRecords
      ? await client.query<{ n: string }>("SELECT count(*)::text AS n FROM public.records")
      : null;
    return {
      recordRows: Number(records?.rows[0]?.n ?? 0),
      tables: tables.rows.map((row) => row.table_name),
    };
  } finally {
    await client.end();
  }
}

/** Run `body` as a process that is not in a test lane: the lane variables are unset. */
async function outsideTestLane<T>(body: () => Promise<T>): Promise<T> {
  const saved = {
    lane: process.env[TEST_URL_ENV],
    require: process.env.PDPP_REQUIRE_TEST_DATABASE,
  };
  delete process.env[TEST_URL_ENV];
  delete process.env.PDPP_REQUIRE_TEST_DATABASE;
  try {
    return await body();
  } finally {
    if (saved.lane !== undefined) process.env[TEST_URL_ENV] = saved.lane;
    if (saved.require !== undefined) process.env.PDPP_REQUIRE_TEST_DATABASE = saved.require;
  }
}

test.beforeEach(() => clearDeclaredStorageRoleForTest());
test.afterEach(async () => {
  clearDeclaredStorageRoleForTest();
  await closePostgresStorage();
});

test("a process that declared nothing needs admission with no test variable set", () => {
  assert.equal(declaredStorageRole(), null);
  assert.equal(testDatabaseAdmissionRequired({}), true);
});

test("the production server and an owner operation are not held to the marker outside a test lane", () => {
  declareProductionServerProcess();
  assert.equal(testDatabaseAdmissionRequired({}), false);
  clearDeclaredStorageRoleForTest();
  declareOwnerOperation("example-operation");
  assert.equal(testDatabaseAdmissionRequired({}), false);
});

test("a declaration never lifts the marker requirement inside a test lane", () => {
  declareProductionServerProcess();
  assert.equal(
    testDatabaseAdmissionRequired({
      PDPP_TEST_POSTGRES_URL: "postgresql://x/y",
    }),
    true,
  );
  assert.equal(testDatabaseAdmissionRequired({ PDPP_REQUIRE_TEST_DATABASE: "1" }), true);
});

test("an owner operation must be named", () => {
  assert.throws(() => declareOwnerOperation("  "), /needs the operation's name/);
});

test("a scratch caller with no test variable is refused on an unmarked database before any write", {
  skip: POSTGRES_SKIP,
}, async () => {
  await withUnmarkedDatabase(async (url, dbName) => {
    const before = await footprint(url);
    assert.deepEqual(before, { recordRows: 0, tables: ["public.records"] });

    await outsideTestLane(async () => {
      const error = await initPostgresStorage({
        backend: "postgres",
        databaseUrl: url,
      }).then(
        () => null,
        (err: unknown) => err,
      );
      assert.ok(error instanceof ProductionDatabaseRefusedError, `expected a refusal, got: ${String(error)}`);
      assert.match(error.message, REFUSAL_PATTERN);
      // The refusal names the host and the database, and never the password.
      assert.ok(error.message.includes("127.0.0.1"), error.message);
      assert.ok(error.message.includes(dbName), error.message);
      assert.doesNotMatch(error.message, /:[^/@]*@/);
    });

    assert.equal(isPostgresStorageBackend(), false);
    // Zero statements ran against it: no schema bootstrap, no marker, no rows.
    assert.deepEqual(await footprint(url), before);
  });
});

test("the existing-schema repair path refuses an unmarked database the same way", {
  skip: POSTGRES_SKIP,
}, async () => {
  await withUnmarkedDatabase(async (url) => {
    await outsideTestLane(async () => {
      await assert.rejects(
        initExistingPostgresRepairStorage({
          backend: "postgres",
          databaseUrl: url,
        }),
        ProductionDatabaseRefusedError,
      );
    });
    assert.equal(isPostgresStorageBackend(), false);
    assert.deepEqual(await footprint(url), {
      recordRows: 0,
      tables: ["public.records"],
    });
  });
});

test("a scratch caller with no test variable still works on a marked test database", {
  skip: POSTGRES_SKIP,
}, async () => {
  await withUnmarkedDatabase(async (url) => {
    await provisionTestDatabase(url);
    await outsideTestLane(async () => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
    });
    assert.equal(isPostgresStorageBackend(), true);
  }, false);
});

test("the declared production server opens an unmarked database outside a test lane", {
  skip: POSTGRES_SKIP,
}, async () => {
  await withUnmarkedDatabase(async (url) => {
    declareProductionServerProcess();
    await outsideTestLane(async () => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
    });
    assert.equal(isPostgresStorageBackend(), true);
  }, false);
});

test("the declared production server is still refused on an unmarked database inside a test lane", {
  skip: POSTGRES_SKIP,
}, async () => {
  await withUnmarkedDatabase(async (url) => {
    declareProductionServerProcess();
    await assert.rejects(
      initPostgresStorage({ backend: "postgres", databaseUrl: url }),
      ProductionDatabaseRefusedError,
    );
    assert.deepEqual(await footprint(url), {
      recordRows: 0,
      tables: ["public.records"],
    });
  });
});

test("an owner operation declares itself and is checked only inside a test lane", {
  skip: POSTGRES_SKIP,
}, async (t) => {
  await withUnmarkedDatabase(async (url) => {
    // Outside a test lane the declaration is the whole check and no connection is made.
    const connect = t.mock.method(pg.Client.prototype, "connect", () => {
      throw new Error("unexpected PostgreSQL connection attempt");
    });
    await outsideTestLane(() => admitOwnerOperationDatabase("example-operation", url));
    assert.equal(connect.mock.callCount(), 0);
    assert.deepEqual(declaredStorageRole(), {
      kind: "owner-operation",
      name: "example-operation",
    });
    connect.mock.restore();

    // Inside a test lane an unmarked database is refused.
    clearDeclaredStorageRoleForTest();
    await assert.rejects(admitOwnerOperationDatabase("example-operation", url), ProductionDatabaseRefusedError);
    // A marked one is admitted.
    await provisionTestDatabase(url);
    await admitOwnerOperationDatabase("example-operation", url);
  });
});

test("the real server entry point declares itself, so an unmarked database still boots it", {
  skip: POSTGRES_SKIP,
  timeout: 120_000,
}, async () => {
  await withUnmarkedDatabase(async (url, dbName) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // The child is the production server, so it is not in a test lane.
    delete env[TEST_URL_ENV];
    delete env.PDPP_TEST_POSTGRES_RESTORE_URL;
    delete env.PDPP_REQUIRE_TEST_DATABASE;
    delete env.PDPP_TEST_POSTGRES_TEMPLATE;
    Object.assign(env, {
      AS_PORT: "0",
      PDPP_DATABASE_URL: url,
      PDPP_OWNER_PASSWORD: "reference-implementation-ci",
      PDPP_STORAGE_BACKEND: "postgres",
      RS_PORT: "0",
    });
    const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
      cwd: referenceImplementationRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      // Admission precedes the schema bootstrap, and the database starts with
      // no tables, so any table at all proves the server was admitted.
      const deadline = Date.now() + 90_000;
      let admitted = false;
      while (Date.now() < deadline && child.exitCode === null) {
        const { tables } = await footprint(url);
        if (tables.length > 0) {
          admitted = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, ADMISSION_POLL_MS));
      }
      assert.ok(
        admitted,
        `the server entry point did not boot against unmarked ${dbName}; exit=${child.exitCode}\n${output.slice(-2000)}`,
      );
      assert.doesNotMatch(output, REFUSAL_PATTERN);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
      }
      const stopped = await Promise.race([exited, once(child, "exit", { signal: AbortSignal.timeout(15_000) })]).then(
        () => true,
        () => false
      );
      if (!stopped) {
        child.kill("SIGKILL");
        await exited;
      }
    }
  }, false);
});
