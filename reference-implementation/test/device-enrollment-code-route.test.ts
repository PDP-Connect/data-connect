// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Repeat presentations of one enrollment code through the real enroll route,
 * on SQLite and PostgreSQL.
 *
 * A computer that lost its first answer presents the same code again and gets
 * the same device with a fresh token. A repeat that names another binding,
 * connector, device, connection or source, or that arrives after the code's
 * person was removed, is refused and changes nothing: the device keeps its
 * current token, and the connection's collection scope stays the one row and
 * the one receipt that the first redemption wrote.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { COLLECTOR_PROTOCOL_VERSION } from "../server/collector-protocol.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { startServer as startServerBase } from "../server/index.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { COLLECTION_SCOPE_INITIALIZED_EVENT } from "../server/stores/device-enrollment-redemption-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import {
  installPostgresEnrollmentScopeWriteLog,
  installSqliteEnrollmentScopeWriteLog,
} from "./helpers/enrollment-scope-write-log.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const PROTOCOL_HEADERS = { "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION };
const DEDICATED_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

type Row = Record<string, unknown>;

interface Storage {
  readonly rows: (sql: string, params?: readonly unknown[]) => Promise<Row[]>;
  readonly run: (sql: string, params?: readonly unknown[]) => Promise<void>;
}

function toPostgres(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    index += 1;
    return `$${index}`;
  });
}

const sqliteStorage: Storage = {
  rows: async (sql, params = []) =>
    getDb()
      .prepare(sql)
      .all(...params) as Row[],
  run: async (sql, params = []) => {
    getDb()
      .prepare(sql)
      .run(...params);
  },
};

const postgresStorage: Storage = {
  rows: async (sql, params = []) => (await postgresQuery(toPostgres(sql), [...params])).rows as Row[],
  run: async (sql, params = []) => {
    await postgresQuery(toPostgres(sql), [...params]);
  },
};

function startServer(
  options: Parameters<typeof startServerBase>[0] & { databaseUrl?: string; storageBackend?: "postgres" }
) {
  return startServerBase(options);
}

async function closeServer(server: Awaited<ReturnType<typeof startServerBase>>): Promise<void> {
  server.abortStartupBackfill("test shutdown");
  server.schedulerManager?.stop?.();
  server.stopBrowserSurfaceLeaseSweep();
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  await Promise.allSettled([
    new Promise((resolve) => server.asServer.close(resolve)),
    new Promise((resolve) => server.rsServer.close(resolve)),
    server.controller.drainActiveRuns(5000),
    server.startupBackfillDone,
    server.startupSummaryEvidenceSweepDone,
    server.stopClientEventDeliveryWorker(),
  ]);
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    body: JSON.stringify(body),
    headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
    method: "POST",
  });
  return { body: (await response.json().catch(() => ({}))) as Record<string, unknown>, status: response.status };
}

async function mintCode(asUrl: string, localBindingName: string): Promise<string> {
  const response = await postJson(`${asUrl}/_ref/device-exporters/enrollment-codes`, {
    connector_id: "codex",
    local_binding_name: localBindingName,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.enrollment_code as string;
}

async function enroll(asUrl: string, code: string, extra: Record<string, unknown> = {}) {
  return await postJson(`${asUrl}/_ref/device-exporters/enroll`, { enrollment_code: code, ...extra }, PROTOCOL_HEADERS);
}

async function heartbeat(asUrl: string, deviceId: unknown, token: unknown): Promise<number> {
  const response = await postJson(
    `${asUrl}/_ref/device-exporters/${encodeURIComponent(String(deviceId))}/heartbeat`,
    { status: "healthy" },
    { Authorization: `Bearer ${String(token)}`, ...PROTOCOL_HEADERS }
  );
  return response.status;
}

/** Compare the scope rows, audit receipts and actual writes before and after presenting the code. */
async function scopeRecord(storage: Storage) {
  return {
    receipts: await storage.rows(
      "SELECT object_id, event_type FROM spine_events WHERE event_type = ? ORDER BY object_id",
      [COLLECTION_SCOPE_INITIALIZED_EVENT]
    ),
    scopes: await storage.rows(
      "SELECT connector_instance_id, state_json, updated_at FROM connector_state WHERE stream = '$collection_scope' ORDER BY connector_instance_id"
    ),
    writes: await storage.rows("SELECT connector_instance_id FROM scope_write_log ORDER BY connector_instance_id"),
  };
}

async function activeCredentials(storage: Storage, deviceId: unknown): Promise<Row[]> {
  return await storage.rows(
    "SELECT credential_id FROM device_ingest_credentials WHERE device_id = ? AND status = 'active'",
    [deviceId]
  );
}

function errorParam(body: Record<string, unknown>): unknown {
  return (body.error as Record<string, unknown> | undefined)?.param;
}

async function repeatPresentations(asUrl: string, storage: Storage): Promise<void> {
  const code = await mintCode(asUrl, "route-laptop");
  const first = await enroll(asUrl, code);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const own = {
    connector_instance_id: first.body.connector_instance_id,
    device_id: first.body.device_id,
    source_instance_id: first.body.source_instance_id,
  };

  // Concurrent first presentations of a second code all return its one enrollment.
  const otherCode = await mintCode(asUrl, "route-desktop");
  const [other, ...concurrentRetries] = await Promise.all([
    enroll(asUrl, otherCode),
    enroll(asUrl, otherCode),
    enroll(asUrl, otherCode),
  ] as const);
  for (const presentation of [other, ...concurrentRetries]) {
    assert.equal(presentation.status, 201, JSON.stringify(presentation.body));
    assert.equal(presentation.body.device_id, other.body.device_id);
    assert.equal(presentation.body.connector_instance_id, other.body.connector_instance_id);
    assert.equal(presentation.body.source_instance_id, other.body.source_instance_id);
  }
  assert.notEqual(other.body.connector_instance_id, own.connector_instance_id);

  const written = await scopeRecord(storage);
  const connectionIds = [own.connector_instance_id, other.body.connector_instance_id].sort();
  assert.deepEqual(
    written.scopes.map((row) => row.connector_instance_id),
    connectionIds,
    "one scope row per connection"
  );
  assert.deepEqual(
    written.receipts.map((row) => row.object_id),
    connectionIds,
    "one scope receipt per connection"
  );
  assert.deepEqual(written.writes.map((row) => row.connector_instance_id), connectionIds, "one scope write per code");

  // D2: the plain repeat gets the same device with a fresh token; the old token stops working.
  const repeat = await enroll(asUrl, code);
  assert.equal(repeat.status, 201, JSON.stringify(repeat.body));
  assert.equal(repeat.body.device_id, own.device_id);
  assert.equal(repeat.body.connector_instance_id, own.connector_instance_id);
  assert.equal(repeat.body.source_instance_id, own.source_instance_id);
  assert.notEqual(repeat.body.device_token, first.body.device_token);
  assert.equal(await heartbeat(asUrl, own.device_id, repeat.body.device_token), 200);
  assert.equal(await heartbeat(asUrl, own.device_id, first.body.device_token), 401);

  // A repeat that names exactly its own rows is the same repeat.
  const named = await enroll(asUrl, code, { ...own, local_binding_name: "route-laptop" });
  assert.equal(named.status, 201, JSON.stringify(named.body));
  assert.equal(named.body.device_id, own.device_id);
  const token = named.body.device_token;
  const credential = await activeCredentials(storage, own.device_id);
  assert.equal(credential.length, 1);
  assert.deepEqual(await scopeRecord(storage), written, "a repeat writes no scope and no receipt");

  // A repeat with another binding or row selector is refused and changes nothing.
  const refused: [string, Record<string, unknown>, number, unknown][] = [
    ["a person in the request", { owner_subject_id: "other-person" }, 400, "owner_subject_id"],
    ["another binding", { local_binding_name: "route-desktop" }, 400, "local_binding_name"],
    ["another connector", { connector_id: "claude-code" }, 400, "connector_id"],
    ["another device", { device_id: other.body.device_id }, 400, "device_id"],
    ["another connection", { connector_instance_id: other.body.connector_instance_id }, 400, "enrollment_code"],
    ["another source", { source_instance_id: other.body.source_instance_id }, 400, "enrollment_code"],
    [
      "its own connection with another source",
      { connector_instance_id: own.connector_instance_id, source_instance_id: other.body.source_instance_id },
      400,
      "enrollment_code",
    ],
    ["an unknown connection", { connector_instance_id: "cin_not_a_connection" }, 400, "enrollment_code"],
  ];
  for (const [what, selector, status, param] of refused) {
    const response = await enroll(asUrl, code, selector);
    assert.equal(response.status, status, `${what}: ${JSON.stringify(response.body)}`);
    assert.equal(errorParam(response.body), param, what);
    assert.equal(response.body.device_token, undefined, `${what}: no token`);
    assert.deepEqual(await activeCredentials(storage, own.device_id), credential, `${what}: credential unchanged`);
    assert.equal(await heartbeat(asUrl, own.device_id, token), 200, `${what}: current token still works`);
  }
  assert.deepEqual(await scopeRecord(storage), written, "refused repeats write no scope and no receipt");

  const expiredCredential = await activeCredentials(storage, other.body.device_id);
  assert.equal(expiredCredential.length, 1);
  await storage.run("UPDATE device_enrollment_codes SET expires_at = ? WHERE device_id = ?", [
    "2000-01-01T00:00:00.000Z",
    other.body.device_id,
  ]);
  const expired = await enroll(asUrl, otherCode);
  assert.equal(expired.status, 410, JSON.stringify(expired.body));
  assert.equal(expired.body.device_token, undefined);
  assert.deepEqual(await activeCredentials(storage, other.body.device_id), expiredCredential, "expiry: no rotation");
  assert.deepEqual(await scopeRecord(storage), written, "expiry: no scope write or receipt");

  // A pause or removal prevents even an otherwise valid repeat.
  const [owner] = await storage.rows("SELECT owner_subject_id FROM device_enrollment_codes WHERE device_id = ?", [
    own.device_id,
  ]);
  assert.ok(owner?.owner_subject_id, "the code names its person");
  for (const column of ["paused_at", "removed_at"] as const) {
    await storage.run(`UPDATE people SET ${column} = ? WHERE subject_id = ?`, [Date.now(), owner.owner_subject_id]);
    for (const selector of [{}, own]) {
      const response = await enroll(asUrl, code, selector);
      assert.equal(response.status, 403, JSON.stringify(response.body));
      assert.equal(errorParam(response.body), "enrollment_code");
      assert.equal(response.body.device_token, undefined);
    }
    assert.deepEqual(await activeCredentials(storage, own.device_id), credential, `${column}: no rotation`);
    assert.deepEqual(await scopeRecord(storage), written, `${column}: no scope write or receipt`);
    await storage.run(`UPDATE people SET ${column} = NULL WHERE subject_id = ?`, [owner.owner_subject_id]);
  }
}

test("SQLite: repeats of one enrollment code through the enroll route", async () => {
  const server = await startServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
  try {
    installSqliteEnrollmentScopeWriteLog();
    await repeatPresentations(`http://localhost:${server.asPort}`, sqliteStorage);
  } finally {
    await closeServer(server);
  }
});

test("PostgreSQL: repeats of one enrollment code through the enroll route", {
  skip: DEDICATED_POSTGRES_URL ? false : "set PDPP_TEST_POSTGRES_URL to the dedicated loopback listener",
}, async () => {
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: DEDICATED_POSTGRES_URL ?? "",
      databaseName: `pdpp_enroll_code_route_${process.pid}`,
    },
    async (databaseUrl) => {
      initDb(":memory:");
      const server = await startServer({
        asPort: 0,
        databaseUrl,
        dbPath: ":memory:",
        quiet: true,
        rsPort: 0,
        storageBackend: "postgres",
      });
      await server.startupBackfillDone.catch(() => undefined);
      try {
        await installPostgresEnrollmentScopeWriteLog();
        await repeatPresentations(`http://localhost:${server.asPort}`, postgresStorage);
      } finally {
        await closeServer(server);
        closeDb();
      }
    }
  );
});
