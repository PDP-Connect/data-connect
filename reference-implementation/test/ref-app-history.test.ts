// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { mountRefAppHistory } from "../server/routes/ref-app-history.ts";
import type { HistoryHandler } from "../server/routes/ref-sync-history.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
test("app history uses the owner gate and rejects invalid UTC distances before reading", async () => {
  const gate = () => undefined;
  let handlers: unknown[] = [];
  const errors: number[] = [];
  mountRefAppHistory({ get: (path, ...args) => { if (path === "/_ref/app-history") { handlers = args; } } }, {
    requireOwnerSession: gate, ownerSubjectId: () => "owner",
    pdppError: (_res, status) => { errors.push(status); },
    handleError: (_res, error) => { throw error; },
  });
  assert.equal(handlers[0], gate);
  await (handlers[1] as HistoryHandler)({ query: { first: "2026-11-25", last: "2026-11-25", offset: "10000" } }, { json: () => undefined });
  assert.deepEqual(errors, [400]);
});

type Write = (sql: string, values: unknown[]) => Promise<unknown>;

async function checkRecentReads(write: Write) {
  await write("INSERT INTO connectors(connector_id, manifest) VALUES ('notes', '{}')", []);
  const connection = `INSERT INTO connector_instances
    (connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
    VALUES (?, ?, 'notes', ?, 'account', ?, '2026-12-01', '2026-12-01')`;
  await Promise.all([
    write(connection, ["private-one", "owner-one", "Field journal", "one"]),
    write(connection, ["private-two", "owner-two", "Private notebook", "two"]),
  ]);
  const insert = `INSERT INTO spine_events
    (event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,actor_type,actor_id,subject_id,object_type,object_id,status,client_id,grant_id,data_json,version)
    VALUES (?, ?, 'disclosure.served', ?, ?, 'test', 'trace', 'client', 'app', ?, 'query', 'q', 'succeeded', 'app', ?, ?, '1')`;
  const first = { connection_id: "private-one", stream: "notes", record_id: "first" };
  const second = { ...first, record_id: "second" };
  const foreign = { ...first, connection_id: "private-two", record_id: "foreign" };
  const event = (sequence: number, owner: string, grant: string, sample: unknown[]) => {
    const date = `2026-12-01T00:00:0${sequence}.000Z`;
    return write(insert, [`event-${sequence}`, sequence, date, date, owner, grant, JSON.stringify({
      query_shape: "search", record_count: sample.length, records_sample: sample,
    })]);
  };
  await Promise.all([
    event(1, "owner-one", "old-grant", [first, second]),
    event(2, "owner-one", "new-grant", [second]),
    event(3, "owner-two", "foreign-grant", [foreign]),
    event(4, "owner-one", "new-grant", []),
  ]);

  const gate = () => undefined;
  let handlers: unknown[] = [];
  mountRefAppHistory({ get: (path, ...args) => { if (path.endsWith("/records")) { handlers = args; } } }, {
    requireOwnerSession: gate,
    ownerSubjectId: () => "owner-one",
    pdppError: (_res, status) => assert.fail(`Unexpected status ${status}`),
    handleError: (_res, error) => { throw error; },
  });
  assert.equal(handlers[0], gate);
  const request = async (query: Record<string, string>) => {
    let response: unknown;
    await (handlers[1] as HistoryHandler)({ query }, { json: value => { response = value; } });
    return response;
  };
  const latest = { count: 1, source_names: ["Field journal"], records_sample: [second] };
  assert.deepEqual(await request({ client_ids: "app" }), { latest, records_sample: [second, first] });
  assert.deepEqual(await request({ grant_ids: "new-grant" }), { latest, records_sample: [second] });
  assert.deepEqual(await request({ grant_ids: "foreign-grant" }), { latest: null, records_sample: [] });
}

test("SQLite recent app reads are owner scoped, deduplicated, and newer reads win", async () => {
  initDb();
  try {
    await checkRecentReads((sql, values) => Promise.resolve(getDb().prepare(sql).run(...values)));
  } finally {
    closeDb();
  }
});

test("Postgres recent app reads match the owner-scoped SQLite response", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  if (!configuredPostgresTestUrl) {
    assert.fail("The PostgreSQL test needs a private database");
  }
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl,
    databaseName: `dc_app_records_test_${randomUUID().replaceAll("-", "")}`,
    closeConnections: closePostgresStorage,
  }, async databaseUrl => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    await checkRecentReads((sql, values) => {
      let index = 0;
      const statement = sql.replaceAll("?", () => {
        index += 1;
        return `$${index}`;
      });
      return postgresQuery(statement, values);
    });
  });
});
