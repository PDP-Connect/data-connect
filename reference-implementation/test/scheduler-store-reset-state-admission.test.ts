// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exec } from "../lib/db.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  isPostgresStorageBackend,
  postgresQuery,
} from "../server/postgres-storage.ts";
import { referenceQueries } from "../server/queries/index.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import {
  createConnectorStateStore,
  createPostgresConnectorStateStore,
  createSqliteConnectorStateStore,
} from "../server/stores/connector-state-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import {
  createPostgresSchedulerStore,
  createSchedulerStore,
  createSqliteSchedulerStore,
  postgresResetCursorsStatement,
  sqliteResetCursorsStatement,
} from "../server/stores/scheduler-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const OWNER_SCOPE = personScopeFromCheckedSubject("owner_local", "owner_session");

test("reset clears state and admits one run atomically, preserving state on refusal", async (t) => {
  closeDb();
  const dir = mkdtempSync(join(tmpdir(), "pdpp-reset-run-admission-"));
  t.after(() => {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  });
  initDb(join(dir, "pdpp.sqlite"));

  const state = createSqliteConnectorStateStore();
  const scheduler = createSqliteSchedulerStore();
  const scope = { connectorId: "github", connectorInstanceId: "source-1" };
  const run = {
    connector_id: scope.connectorId,
    connector_instance_id: scope.connectorInstanceId,
    run_generation: 1,
    run_id: "run-reset-1",
    scenario_id: "scenario-1",
    started_at: new Date().toISOString(),
    trace_id: "trace-1",
  };

  await state.putState(scope, { issues: { cursor: "old-cursor" } });
  await state.putState(scope, { $collection_scope: { since: "2026-01-01T00:00:00.000Z" } });
  assert.equal(await scheduler.resetStateAndUpsertActiveRun?.(OWNER_SCOPE, run), true);
  assert.deepEqual(
    (await state.getState(scope)).state,
    { $collection_scope: { since: "2026-01-01T00:00:00.000Z" } },
    "reset must preserve the owner-declared collection boundary and clear stream cursors"
  );
  assert.equal((await scheduler.getActiveRun(OWNER_SCOPE, scope.connectorInstanceId))?.run_id, run.run_id);

  await state.putState(scope, { issues: { cursor: "active-run-cursor" } });
  assert.equal(
    await scheduler.resetStateAndUpsertActiveRun?.(OWNER_SCOPE, { ...run, run_generation: 2, run_id: "run-reset-2" }),
    false
  );
  assert.deepEqual((await state.getState(scope)).state, {
    $collection_scope: { since: "2026-01-01T00:00:00.000Z" },
    issues: { cursor: "active-run-cursor" },
  });
  assert.equal((await scheduler.getActiveRun(OWNER_SCOPE, scope.connectorInstanceId))?.run_id, run.run_id);

  exec(referenceQueries.connectorInstancesDeleteConnectorStateByInstance, [scope.connectorInstanceId]);
  assert.deepEqual((await state.getState(scope)).state, {}, "connection deletion still clears every cursor row");
});

test("Postgres reset preserves $collection_scope and rolls state deletion back on admission conflict", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
}, async () => {
  assert.ok(POSTGRES_URL, "dedicated local PostgreSQL test URL is configured");
  const databaseName = `pdpp_test_scheduler_reset_${process.pid}_${Date.now().toString(36)}`;

  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      try {
        const state = createPostgresConnectorStateStore();
        const scheduler = createPostgresSchedulerStore();
        const scope = { connectorId: "github", connectorInstanceId: "source-pg-1" };
        const run = {
          connector_id: scope.connectorId,
          connector_instance_id: scope.connectorInstanceId,
          run_generation: 1,
          run_id: "run-reset-pg-1",
          scenario_id: "scenario-pg-1",
          started_at: new Date().toISOString(),
          trace_id: "trace-pg-1",
        };

        await state.putState(scope, { issues: { cursor: "old-cursor" } });
        await state.putState(scope, { $collection_scope: { since: "2026-01-01T00:00:00.000Z" } });
        assert.equal(await scheduler.resetStateAndUpsertActiveRun?.(OWNER_SCOPE, run), true);
        assert.deepEqual((await state.getState(scope)).state, {
          $collection_scope: { since: "2026-01-01T00:00:00.000Z" },
        });
        assert.equal((await scheduler.getActiveRun(OWNER_SCOPE, scope.connectorInstanceId))?.run_id, run.run_id);

        await state.putState(scope, { issues: { cursor: "active-run-cursor" } });
        assert.equal(
          await scheduler.resetStateAndUpsertActiveRun?.(OWNER_SCOPE, {
            ...run,
            run_generation: 2,
            run_id: "run-reset-pg-2",
          }),
          false
        );
        assert.deepEqual((await state.getState(scope)).state, {
          $collection_scope: { since: "2026-01-01T00:00:00.000Z" },
          issues: { cursor: "active-run-cursor" },
        });
        assert.equal((await scheduler.getActiveRun(OWNER_SCOPE, scope.connectorInstanceId))?.run_id, run.run_id);

        await postgresQuery("DELETE FROM connector_state WHERE connector_instance_id = $1", [
          scope.connectorInstanceId,
        ]);
        assert.deepEqual((await state.getState(scope)).state, {}, "connection deletion still clears every cursor row");
      } finally {
        await closePostgresStorage();
      }
    }
  );
});

eachBackend("person B's reset of person A's connection deletes none of A's cursors and admits no run", async () => {
  const personA = personScopeFromCheckedSubject("person_a", "owner_session");
  const personB = personScopeFromCheckedSubject("person_b", "owner_session");
  const scope = { connectorId: "github", connectorInstanceId: "cin_reset_person_a" };
  await createPeopleStore().adoptInstallOwner(personA.personId);
  const insertConnector =
    "INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING";
  const manifest = JSON.stringify({ connector_id: scope.connectorId, name: "GitHub", streams: [], version: "1.0.0" });
  if (isPostgresStorageBackend()) {
    await postgresQuery(insertConnector.replace("?, ?", "$1, $2"), [scope.connectorId, manifest]);
  } else {
    getDb().prepare(insertConnector).run(scope.connectorId, manifest);
  }
  await createRequestConnectorInstanceStore().upsert({
    connectorId: scope.connectorId,
    connectorInstanceId: scope.connectorInstanceId,
    createdAt: "2026-12-08T00:00:00.000Z",
    displayName: "A's GitHub",
    ownerSubjectId: personA.personId,
    sourceBinding: {},
    sourceBindingKey: scope.connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: "2026-12-08T00:00:00.000Z",
  });
  const state = createConnectorStateStore();
  const scheduler = createSchedulerStore();
  await state.putState(scope, { issues: { cursor: "a-cursor" } });

  assert.equal(
    await scheduler.resetStateAndUpsertActiveRun?.(personB, {
      connector_id: scope.connectorId,
      connector_instance_id: scope.connectorInstanceId,
      run_generation: 1,
      run_id: "run-reset-by-b",
      scenario_id: "scenario-reset-by-b",
      started_at: new Date().toISOString(),
      trace_id: "trace-reset-by-b",
    }),
    false
  );
  assert.deepEqual((await state.getState(scope)).state, { issues: { cursor: "a-cursor" } }, "A's cursor is kept");
  assert.equal(
    await scheduler.getActiveRun(personA, scope.connectorInstanceId),
    null,
    "no run admitted on A's connection"
  );

  // Inside the reset, the refused claim rolls the cursor delete back, so the delete's own owner filter is checked
  // alone: the same statement, run with B's scope, deletes none of A's cursors; run with A's, it deletes them.
  await state.putState(scope, { $collection_scope: { since: "2026-01-01T00:00:00.000Z" } });
  const resetCursors = async (person: typeof personA) => {
    if (isPostgresStorageBackend()) {
      const statement = postgresResetCursorsStatement(person, scope.connectorInstanceId);
      await postgresQuery(statement.sql, [...statement.params]);
    } else {
      const statement = sqliteResetCursorsStatement(person, scope.connectorInstanceId);
      getDb()
        .prepare(statement.sql)
        .run(...statement.binds);
    }
  };
  await resetCursors(personB);
  assert.deepEqual(
    (await state.getState(scope)).state,
    { $collection_scope: { since: "2026-01-01T00:00:00.000Z" }, issues: { cursor: "a-cursor" } },
    "B's cursor delete leaves A's cursor"
  );
  await resetCursors(personA);
  assert.deepEqual(
    (await state.getState(scope)).state,
    { $collection_scope: { since: "2026-01-01T00:00:00.000Z" } },
    "A's own cursor delete clears A's cursor and keeps the collection boundary"
  );
});
