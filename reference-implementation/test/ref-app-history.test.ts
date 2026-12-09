// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { buildAsApp } from "../server/index.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { createOwnerSessionController } from "../server/owner-session.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { mountRefAppHistory } from "../server/routes/ref-app-history.ts";
import type { HistoryHandler } from "../server/routes/ref-sync-history.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
test("app history uses the owner gate and rejects invalid UTC distances before reading", async () => {
  const gate = () => undefined;
  let handlers: unknown[] = [];
  const errors: number[] = [];
  mountRefAppHistory({ get: (path, ...args) => { if (path === "/_ref/app-history") { handlers = args; } } }, {
    requireOwnerSession: gate, ownerScope: () => personScopeFromCheckedSubject("owner", "owner_session"),
    pdppError: (_res, status) => { errors.push(status); },
    handleError: (_res, error) => { throw error; },
  });
  assert.equal(handlers[0], gate);
  await (handlers[1] as HistoryHandler)({ query: { first: "2026-11-25", last: "2026-11-25", offset: "10000" } }, { json: () => undefined });
  assert.deepEqual(errors, [400]);
});

test("last-read history uses the owner gate and rejects an invalid date", async () => {
  const gate = () => undefined;
  let handlers: unknown[] = [];
  const errors: number[] = [];
  mountRefAppHistory({ get: (path, ...args) => { if (path === "/_ref/app-history/last-read") handlers = args; } }, {
    requireOwnerSession: gate, ownerScope: () => personScopeFromCheckedSubject("owner", "owner_session"),
    pdppError: (_res, status) => { errors.push(status); },
    handleError: (_res, error) => { throw error; },
  });
  assert.equal(handlers[0],gate);
  await (handlers[1] as HistoryHandler)({query:{first:"invalid",last:"2026-11-25"}}, {json:()=>assert.fail("invalid date returned data")});
  assert.deepEqual(errors,[400]);
});

type Write = (sql: string, values: unknown[]) => Promise<unknown>;
type HistoryRequest = (subject: string, query: Record<string, string>) => Promise<unknown>;

async function checkRecentReads(write: Write, request: HistoryRequest) {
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

  const latest = { count: 1, source_names: ["Field journal"], records_sample: [second] };
  assert.deepEqual(await request("owner-one", { client_ids: "app" }), { latest, records_sample: [second, first] });
  assert.deepEqual(await request("owner-one", { grant_ids: "new-grant" }), { latest, records_sample: [second] });
  assert.deepEqual(await request("owner-one", { grant_ids: "foreign-grant" }), { latest: null, records_sample: [] });
  const otherOwnersHistory = {
    latest: { count: 1, source_names: ["Private notebook"], records_sample: [foreign] },
    records_sample: [foreign],
  };
  assert.deepEqual(await request("owner-two", { client_ids: "app" }), otherOwnersHistory);
  await event(5, "owner-one", "new-grant", [first]);
  assert.deepEqual(await request("owner-two", { client_ids: "app" }), otherOwnersHistory);
  assert.deepEqual(await request("owner-two", { grant_ids: "new-grant" }), { latest: null, records_sample: [] });
}

test("SQLite recent app reads use the signed-in subject and ignore another owner's new reads", async () => {
  initDb();
  // Both subjects sign in, so both are people of the install.
  const people = createPeopleStore();
  await people.adoptInstallOwner("owner-one");
  await people.createPerson({ isAdmin: false, name: "Two", signInName: "two", subjectId: "owner-two", verifier: await createOwnerPasswordVerifier("history-fixture-password-two") });
  const password = "history-fixture-password";
  const app = buildAsApp({ ownerAuthPassword: password, ownerAuthSubjectId: "owner-one", ...TEST_INTROSPECTION_SERVER_OPTS });
  try {
    await app.fastify.ready();
    const cookies = new Map(await Promise.all(["owner-one", "owner-two"].map(async subjectId => {
      const controller = createOwnerSessionController({ password, subjectId, sessionStore: getOwnerSessionStore() });
      const cookie = await controller.issueSessionCookieHeader();
      assert.ok(cookie);
      return [subjectId, cookie.split(";")[0]!] as const;
    })));
    await checkRecentReads((sql, values) => Promise.resolve(getDb().prepare(sql).run(...values)), async (subject, query) => {
      const response = await app.fastify.inject({
        url: `/_ref/app-history/records?${new URLSearchParams(query)}`,
        headers: { cookie: cookies.get(subject)! },
      });
      assert.equal(response.statusCode, 200);
      return response.json();
    });
  } finally {
    await app.fastify.close();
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
    let route: HistoryHandler | undefined;
    let signedInSubject = "";
    mountRefAppHistory({ get: (path, _gate, handler) => {
      if (path.endsWith("/records")) route = handler as HistoryHandler;
    } }, {
      requireOwnerSession: () => undefined,
      ownerScope: () => personScopeFromCheckedSubject(signedInSubject, "owner_session"),
      pdppError: (_res, status) => assert.fail(`Unexpected status ${status}`),
      handleError: (_res, error) => { throw error; },
    });
    const handleHistoryRecords = route;
    assert.ok(handleHistoryRecords);
    await checkRecentReads((sql, values) => {
      let index = 0;
      const statement = sql.replaceAll("?", () => {
        index += 1;
        return `$${index}`;
      });
      return postgresQuery(statement, values);
    }, async (subject, query) => {
      signedInSubject = subject;
      let response: unknown;
      await handleHistoryRecords({ query }, { json: value => { response = value; } });
      return response;
    });
  });
});
