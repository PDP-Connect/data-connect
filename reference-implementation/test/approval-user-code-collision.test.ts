// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A person approving an app or a device is shown a short code. Two requests can draw the same code; the second
// insert then breaks a unique constraint, and used to fail the whole request. Old requests were also never
// deleted, so the code space filled for the life of an install.
//
// Risk: a request fails with "UNIQUE constraint failed: ...user_code" on chance alone, and long-dead requests
// keep their codes forever.
// Oracle: the request rows read straight from the database on SQLite and on PostgreSQL. The generator is
// replaced, so a collision is forced, not hoped for. Both tables with a user code (pending_consents,
// owner_device_auth) run the same scenarios.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  __setUserCodeSourceForTest,
  initiateGrant,
  initiateOwnerDeviceAuthorization,
  registerConnector,
  seedPreRegisteredClients,
} from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CLIENT_ID = "user_code_collision_client";
const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const DAY_MS = 24 * 60 * 60 * 1000;

type Table = "pending_consents" | "owner_device_auth";

interface Backend {
  count: (table: Table, userCode: string) => Promise<number>;
  setExpiry: (table: Table, userCode: string, expiresAt: string) => Promise<void>;
  setStatus: (table: Table, userCode: string, status: string) => Promise<void>;
  setSubject: (table: Table, userCode: string, subjectId: string) => Promise<void>;
}

interface Flow {
  /** Whether starting a request also deletes long-expired requests nobody took up. Owner-device requests carry their person from the start, so they are not swept. */
  sweeps: boolean;
  table: Table;
  start: () => Promise<string>;
}

let manifestId = "";

const flows: Flow[] = [
  {
    start: async () => {
      const started = await initiateOwnerDeviceAuthorization(CLIENT_ID, { expiresIn: 300, interval: 1 });
      return String(started.user_code);
    },
    sweeps: false,
    table: "owner_device_auth",
  },
  {
    start: async () => {
      const started = await initiateGrant({
        authorization_details: [
          {
            access_mode: "continuous",
            purpose_code: "https://pdpp.dev/purpose/personalization",
            purpose_description: "user code collision",
            source: { id: manifestId, kind: "connector" },
            streams: [{ name: "top_artists", view: "basic" }],
            type: "https://pdpp.dev/data-access",
          },
        ],
        client_id: CLIENT_ID,
      });
      return String(started.user_code);
    },
    sweeps: true,
    table: "pending_consents",
  },
];

/** Hand out these codes in order, then fail loudly if a request asks for more than the test planned. */
function codesInOrder(codes: string[]): { drawn: () => number } {
  let next = 0;
  __setUserCodeSourceForTest(() => {
    const code = codes[next];
    if (code === undefined) {
      throw new Error(`the test planned ${codes.length} codes and a request asked for another`);
    }
    next += 1;
    return code;
  });
  return { drawn: () => next };
}

async function runScenarios(backend: Backend) {
  for (const { start, sweeps, table } of flows) {
    try {
      // 1. Two requests draw the same code. The second draws again and both are staged under different codes.
      {
        const plan = codesInOrder(["AAA111", "AAA111", "BBB222"]);
        assert.equal(await start(), "AAA111", `${table}: first request`);
        assert.equal(await start(), "BBB222", `${table}: second request retried onto a new code`);
        assert.equal(plan.drawn(), 3);
        assert.equal(await backend.count(table, "AAA111"), 1);
        assert.equal(await backend.count(table, "BBB222"), 1);
      }

      // 2. A code that stays taken does not loop forever: five draws, then the request fails.
      {
        const plan = codesInOrder(Array.from({ length: 5 }, () => "AAA111"));
        await assert.rejects(start(), /user_code/, `${table}: exhausted attempts`);
        assert.equal(plan.drawn(), 5);
        assert.equal(await backend.count(table, "AAA111"), 1);
      }

      if (!sweeps) {
        continue;
      }

      // 3. Requests nobody approved or took up are deleted a day after they expire, and only those.
      {
        codesInOrder(["OLD111", "OLD222", "OLD333", "OLD444", "NEW111"]);
        await start();
        await start();
        await start();
        await start();
        await backend.setExpiry(table, "OLD111", new Date(Date.now() - 2 * DAY_MS).toISOString());
        await backend.setExpiry(table, "OLD222", new Date(Date.now() - 2 * DAY_MS).toISOString());
        await backend.setStatus(table, "OLD222", "approved");
        await backend.setExpiry(table, "OLD333", new Date(Date.now() - 60 * 60 * 1000).toISOString());
        await backend.setStatus(table, "OLD333", "expired");
        await backend.setExpiry(table, "OLD444", new Date(Date.now() - 2 * DAY_MS).toISOString());
        await backend.setSubject(table, "OLD444", "owner_local");
        await start();
        assert.equal(await backend.count(table, "OLD111"), 0, `${table}: long-expired request is deleted`);
        assert.equal(await backend.count(table, "OLD222"), 1, `${table}: approved request is kept`);
        assert.equal(await backend.count(table, "OLD333"), 1, `${table}: recently expired request is kept`);
        assert.equal(await backend.count(table, "OLD444"), 1, `${table}: request a person took up is kept`);
        assert.equal(await backend.count(table, "NEW111"), 1);
      }

      // 4. A long-expired request frees its code before the insert, so a new request takes it without a retry.
      {
        codesInOrder(["REUSE1"]);
        await start();
        await backend.setExpiry(table, "REUSE1", new Date(Date.now() - 2 * DAY_MS).toISOString());
        const plan = codesInOrder(["REUSE1"]);
        assert.equal(await start(), "REUSE1");
        assert.equal(plan.drawn(), 1);
        assert.equal(await backend.count(table, "REUSE1"), 1);
      }
    } finally {
      __setUserCodeSourceForTest(null);
    }
  }
}

function loadManifest(): Record<string, unknown> & { connector_id: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  return JSON.parse(readFileSync(join(here, "..", "fixtures/seed-manifests/spotify.json"), "utf8"));
}

async function seed() {
  const manifest = loadManifest();
  manifestId = manifest.connector_id;
  await registerConnector(manifest);
  await seedPreRegisteredClients([
    { client_id: CLIENT_ID, metadata: { client_name: "User Code Collision Client", token_endpoint_auth_method: "none" } },
  ]);
}

test("approval user code collisions retry and old requests expire, on SQLite", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-user-code-"));
  try {
    initDb(join(directory, "pdpp.sqlite"));
    await seed();
    const sqlite = getDb();
    await runScenarios({
      count: async (table, userCode) =>
        Number((sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_code = ?`).get(userCode) as { n: number }).n),
      setExpiry: async (table, userCode, expiresAt) => {
        sqlite.prepare(`UPDATE ${table} SET expires_at = ? WHERE user_code = ?`).run(expiresAt, userCode);
      },
      setStatus: async (table, userCode, status) => {
        sqlite.prepare(`UPDATE ${table} SET status = ? WHERE user_code = ?`).run(status, userCode);
      },
      setSubject: async (table, userCode, subjectId) => {
        sqlite.prepare(`UPDATE ${table} SET subject_id = ? WHERE user_code = ?`).run(subjectId, userCode);
      },
    });
  } finally {
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("approval user code collisions retry and old requests expire, on PostgreSQL", {
  skip: TEST_POSTGRES_URL
    ? false
    : "PDPP_TEST_POSTGRES_URL is unset; run with PDPP_TEST_PROFILE=postgres to cover the PostgreSQL backend",
}, async () => {
  assert.ok(TEST_POSTGRES_URL);
  const databaseName = `pdpp_test_user_code_${randomBytes(4).toString("hex")}_1`;
  await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await seed();
      await runScenarios({
        count: async (table, userCode) =>
          Number(
            (await postgresQuery<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${table} WHERE user_code = $1`, [userCode]))
              .rows[0]?.n
          ),
        setExpiry: async (table, userCode, expiresAt) => {
          await postgresQuery(`UPDATE ${table} SET expires_at = $1 WHERE user_code = $2`, [expiresAt, userCode]);
        },
        setStatus: async (table, userCode, status) => {
          await postgresQuery(`UPDATE ${table} SET status = $1 WHERE user_code = $2`, [status, userCode]);
        },
        setSubject: async (table, userCode, subjectId) => {
          await postgresQuery(`UPDATE ${table} SET subject_id = $1 WHERE user_code = $2`, [subjectId, userCode]);
        },
      });
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
});
