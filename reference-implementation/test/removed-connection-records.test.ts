// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Records that outlived a removed connection: list, keep, delete, and the owner
 * route over them. Runs on SQLite, and on Postgres when a test database is
 * configured.
 *
 * Fixture (one database per backend):
 *   amazon  live connection  LIVE        1 record      (never touched)
 *   amazon  removed          GONE_A      2 records     tombstone owner A
 *   amazon  removed          GONE_B      3 records     tombstone owner B
 *   spotify removed          GONE_SPOT   1 record      tombstone owner A
 *   amazon  removed          GONE_OLD    1 record      no tombstone (removed before tombstones existed)
 */

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  isPostgresStorageBackend,
  postgresQuery,
} from "../server/postgres-storage.ts";
import { createRemovedConnectionRecordsService } from "../server/removed-connection-records.ts";
import {
  deleteConnectionRecordRowsPostgres,
  deleteConnectionRecordRowsSqlite,
  enumerateConnectionStreams,
  ingestRecord,
  teardownConnectionSearchProjection,
} from "../server/records.ts";
import { mountOwnerRemovedConnectionRecords } from "../server/routes/owner-removed-connection-records.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const AT = "2026-03-01T12:00:00.000Z";
const OWNER_A = "owner_a";
const OWNER_B = "owner_b";
const LIVE = "cin_live";
const GONE_A = "cin_gone_a";
const GONE_B = "cin_gone_b";
const GONE_SPOT = "cin_gone_spotify";
const GONE_OLD = "cin_gone_old";

function manifest(connectorId: string, name: string) {
  return JSON.stringify({
    connector_id: connectorId,
    display_name: name,
    protocol_version: "0.1.0",
    streams: [{ name: "items", primary_key: "id", schema: { properties: { id: { type: "string" } }, type: "object" } }],
    version: "1.0.0",
  });
}

// One statement for both backends: `?` placeholders for SQLite, `$n` for Postgres.
async function run(sql: string, params: unknown[]): Promise<void> {
  if (isPostgresStorageBackend()) {
    let n = 0;
    await postgresQuery(
      sql.replace(/\?/g, () => {
        n += 1;
        return `$${n}`;
      }),
      params as never[]
    );
  } else {
    getDb()
      .prepare(sql)
      .run(...(params as never[]));
  }
}

async function seed() {
  for (const [id, name] of [
    ["amazon", "Amazon"],
    ["spotify", "Spotify"],
  ] as const) {
    await run(
      isPostgresStorageBackend()
        ? "INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?::jsonb, ?)"
        : "INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)",
      [id, manifest(id, name), AT]
    );
  }
  await run(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
       source_kind, source_binding_key, created_at, updated_at)
     VALUES (?, ?, 'amazon', 'Amazon', 'active', 'account', 'live', ?, ?)`,
    [LIVE, OWNER_A, AT, AT]
  );
  for (const [id, owner, connectorId] of [
    [GONE_A, OWNER_A, "amazon"],
    [GONE_B, OWNER_B, "amazon"],
    [GONE_SPOT, OWNER_A, "spotify"],
  ] as const) {
    await run(
      `INSERT INTO connector_instance_tombstones(connector_instance_id, owner_subject_id, connector_id, source_kind,
         source_binding_key, deleted_at) VALUES (?, ?, ?, 'account', ?, ?)`,
      [id, owner, connectorId, id, AT]
    );
  }
  const plan: [string, string, number][] = [
    ["amazon", LIVE, 1],
    ["amazon", GONE_A, 2],
    ["amazon", GONE_B, 3],
    ["spotify", GONE_SPOT, 1],
    ["amazon", GONE_OLD, 1],
  ];
  for (const [connectorId, instance, records] of plan) {
    for (let n = 0; n < records; n += 1) {
      await ingestRecord(
        { connectorId, connectorInstanceId: instance },
        { data: { id: `${instance}_${n}` }, emitted_at: AT, key: `${instance}_${n}`, stream: "items" }
      );
    }
  }
}

async function count(instance: string): Promise<number> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{ n: string }>(
      "SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = $1 AND deleted = FALSE",
      [instance]
    );
    return Number(result.rows[0]?.n ?? 0);
  }
  return (
    getDb()
      .prepare("SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = ? AND deleted = 0")
      .get<{ n: number }>(instance)?.n ?? 0
  );
}

type PurgeOverrides = Partial<Parameters<typeof createRemovedConnectionRecordsService>[0]["purge"]>;

function suite(label: string, setup: () => Promise<void>, teardown: () => Promise<void>) {
  const teardowns: string[] = [];
  const service = (overrides: PurgeOverrides = {}) =>
    createRemovedConnectionRecordsService({
      connectorDisplayName: (id) => Promise.resolve(id === "amazon" ? "Amazon" : null),
      purge: {
        deleteRecordRowsPostgres: (client, id) => deleteConnectionRecordRowsPostgres(client, id),
        deleteRecordRowsSqlite: (id) => deleteConnectionRecordRowsSqlite(id),
        enumerateStreams: (target) => enumerateConnectionStreams(target),
        teardownProjection: async (args) => {
          teardowns.push(args.connectorInstanceId);
          await teardownConnectionSearchProjection(args);
        },
        ...overrides,
      },
    });

  // Tests share one seeded database and run in order: each one reads what the one before left.
  test(`${label}: removed connections are listed per person, grouped per service, live records excluded`, async () => {
    await setup();
    await seed();
    try {
      const a = await service().list(OWNER_A);
      assert.deepEqual(
        a.services.map((s) => [s.connectorId, s.displayName, s.connectionIds, s.recordCount, s.kept]),
        [
          ["amazon", "Amazon", [GONE_A, GONE_OLD].sort(), 3, false],
          ["spotify", null, [GONE_SPOT], 1, false],
        ],
        "owner A: their tombstoned connections plus the unattributed leftover; never owner B's"
      );
      assert.equal(a.recordCount, 4);
      assert.equal(a.connectionCount, 3);

      const b = await service().list(OWNER_B);
      assert.deepEqual(
        b.services.map((s) => [s.connectorId, s.connectionIds, s.recordCount]),
        [["amazon", [GONE_B, GONE_OLD].sort(), 4]],
        "owner B: their own tombstoned connection plus the unattributed leftover; never owner A's"
      );

      // keep: stored per person; the other person's prompt is unchanged; nothing is deleted.
      assert.equal((await service().keep(OWNER_A, "amazon")).keptConnectionCount, 2);
      const afterKeep = await service().list(OWNER_A);
      assert.equal(afterKeep.services.find((s) => s.connectorId === "amazon")?.kept, true);
      assert.equal(afterKeep.services.find((s) => s.connectorId === "spotify")?.kept, false);
      assert.equal((await service().list(OWNER_B)).services.find((s) => s.connectorId === "amazon")?.kept, false);
      assert.equal((await count(GONE_A)) + (await count(GONE_OLD)) + (await count(GONE_B)), 6);

      // delete is one transaction: a failure on the second connection rolls the first back.
      let calls = 0;
      const failing = service({
        deleteRecordRowsPostgres: async (client, id) => {
          calls += 1;
          if (calls === 2) {
            throw new Error("simulated failure on the second removed connection");
          }
          return await deleteConnectionRecordRowsPostgres(client, id);
        },
        deleteRecordRowsSqlite: (id) => {
          calls += 1;
          if (calls === 2) {
            throw new Error("simulated failure on the second removed connection");
          }
          return deleteConnectionRecordRowsSqlite(id);
        },
      });
      await assert.rejects(failing.deleteRecords(OWNER_B, "amazon"), /simulated failure/);
      assert.equal(await count(GONE_B), 3, "the first connection's delete rolled back with the second's failure");
      assert.equal(await count(GONE_OLD), 1);
      assert.equal(teardowns.length, 0, "no search teardown after a rolled-back delete");

      // delete removes only that person's removed connections of that service.
      assert.deepEqual(await service().deleteRecords(OWNER_B, "amazon"), {
        deletedConnectionCount: 2,
        deletedRecordCount: 4,
      });
      assert.equal(await count(GONE_B), 0);
      assert.equal(await count(GONE_OLD), 0);
      assert.equal(await count(GONE_A), 2, "owner A's removed connection is untouched");
      assert.equal(await count(GONE_SPOT), 1, "another service's removed connection is untouched");
      assert.equal(await count(LIVE), 1, "a live connection of the same service is untouched");
      assert.deepEqual([...teardowns].sort(), [GONE_B, GONE_OLD].sort(), "search teardown ran per deleted connection");
      assert.deepEqual((await service().list(OWNER_B)).services, []);
      assert.equal((await service().list(OWNER_A)).recordCount, 3, "owner A lost only the unattributed leftover");

      // a connection that exists again is not a removed connection: not offered, not deleted.
      await run(
        `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
           source_kind, source_binding_key, created_at, updated_at)
         VALUES (?, ?, 'amazon', 'Amazon', 'active', 'account', 'again', ?, ?)`,
        [GONE_A, OWNER_A, AT, AT]
      );
      assert.deepEqual(
        (await service().list(OWNER_A)).services.map((s) => s.connectorId),
        ["spotify"]
      );
      assert.deepEqual(await service().deleteRecords(OWNER_A, "amazon"), {
        deletedConnectionCount: 0,
        deletedRecordCount: 0,
      });
      assert.equal(await count(GONE_A), 2);

      // owner route: reads, keeps and deletes only for the token's person.
      const routes = new Map<string, (...args: never[]) => unknown>();
      const app = {
        get(path: string, ...handlers: unknown[]) {
          routes.set(`GET ${path}`, handlers.at(-1) as never);
          return this;
        },
        post(path: string, ...handlers: unknown[]) {
          routes.set(`POST ${path}`, handlers.at(-1) as never);
          return this;
        },
      };
      mountOwnerRemovedConnectionRecords(app as never, {
        handleError: ((_res: unknown, error: Error) => {
          throw error;
        }) as never,
        ownerSubjectId: (req: { tokenInfo?: { subject_id?: string | null } }) => req.tokenInfo?.subject_id ?? "",
        pdppError: ((res: { status(code: number): unknown }, code: number) => res.status(code)) as never,
        requireOwner: (() => undefined) as never,
        requireToken: (() => undefined) as never,
        service: service(),
      });
      const invoke = async (key: string, req: unknown) => {
        let body: { data: { record_count?: number; services?: { connector_id: string; kept: boolean }[] } } | undefined;
        let status = 200;
        const res = {
          json(value: typeof body) {
            body = value;
            return this;
          },
          status(code: number) {
            status = code;
            return this;
          },
        };
        await routes.get(key)?.(req as never, res as never);
        return { body, status };
      };
      const listed = await invoke("GET /v1/owner/removed-connection-records", { tokenInfo: { subject_id: OWNER_A } });
      assert.deepEqual(
        listed.body?.data.services?.map((s) => s.connector_id),
        ["spotify"]
      );
      const bad = await invoke("POST /v1/owner/removed-connection-records/keep", {
        body: {},
        tokenInfo: { subject_id: OWNER_A },
      });
      assert.equal(bad.status, 400);
      await invoke("POST /v1/owner/removed-connection-records/keep", {
        body: { connectorId: "spotify" },
        tokenInfo: { subject_id: OWNER_A },
      });
      assert.equal(
        (await invoke("GET /v1/owner/removed-connection-records", { tokenInfo: { subject_id: OWNER_A } })).body?.data
          .services?.[0]?.kept,
        true
      );
      const refused = await invoke("POST /v1/owner/removed-connection-records/delete", {
        body: { connectorId: "spotify" },
        tokenInfo: { subject_id: OWNER_B },
      });
      assert.equal(refused.body?.data.record_count, 0, "owner B cannot delete owner A's removed connection");
      assert.equal(await count(GONE_SPOT), 1);
    } finally {
      await teardown();
    }
  });
}

suite(
  "sqlite",
  () => {
    initDb(":memory:");
    return Promise.resolve();
  },
  () => {
    closeDb();
    return Promise.resolve();
  }
);

if (configuredPostgresTestUrl) {
  suite(
    "postgres",
    async () => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl: configuredPostgresTestUrl as string });
    },
    async () => {
      await closePostgresStorage();
      closeDb();
    }
  );
}
