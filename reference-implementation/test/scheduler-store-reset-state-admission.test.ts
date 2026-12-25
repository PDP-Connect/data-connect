// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exec } from "../lib/db.ts";
import { projectRunAutomationPolicy } from "../runtime/run-automation-policy.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { referenceQueries } from "../server/queries/index.ts";
import { getSyncState, putSyncState } from "../server/records.ts";
import {
  type MountOwnerConnectionCollectionScopeContext,
  mountOwnerConnectionCollectionScope,
} from "../server/routes/owner-connection-collection-scope.ts";
import {
  createPostgresConnectorStateStore,
  createSqliteConnectorStateStore,
} from "../server/stores/connector-state-store.ts";
import { createPostgresSchedulerStore, createSqliteSchedulerStore } from "../server/stores/scheduler-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { recordedLaunch } from "./helpers/recorded-launch.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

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
  assert.equal(await scheduler.resetStateAndUpsertActiveRun?.(run), true);
  assert.deepEqual(
    (await state.getState(scope)).state,
    { $collection_scope: { since: "2026-01-01T00:00:00.000Z" } },
    "reset must preserve the owner-declared collection boundary and clear stream cursors"
  );
  assert.equal((await scheduler.getActiveRun(scope.connectorInstanceId))?.run_id, run.run_id);

  await state.putState(scope, { issues: { cursor: "active-run-cursor" } });
  assert.equal(
    await scheduler.resetStateAndUpsertActiveRun?.({ ...run, run_generation: 2, run_id: "run-reset-2" }),
    false
  );
  assert.deepEqual((await state.getState(scope)).state, {
    $collection_scope: { since: "2026-01-01T00:00:00.000Z" },
    issues: { cursor: "active-run-cursor" },
  });
  assert.equal((await scheduler.getActiveRun(scope.connectorInstanceId))?.run_id, run.run_id);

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
        assert.equal(await scheduler.resetStateAndUpsertActiveRun?.(run), true);
        assert.deepEqual((await state.getState(scope)).state, {
          $collection_scope: { since: "2026-01-01T00:00:00.000Z" },
        });
        assert.equal((await scheduler.getActiveRun(scope.connectorInstanceId))?.run_id, run.run_id);

        await state.putState(scope, { issues: { cursor: "active-run-cursor" } });
        assert.equal(
          await scheduler.resetStateAndUpsertActiveRun?.({ ...run, run_generation: 2, run_id: "run-reset-pg-2" }),
          false
        );
        assert.deepEqual((await state.getState(scope)).state, {
          $collection_scope: { since: "2026-01-01T00:00:00.000Z" },
          issues: { cursor: "active-run-cursor" },
        });
        assert.equal((await scheduler.getActiveRun(scope.connectorInstanceId))?.run_id, run.run_id);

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

/** Drives the real start-date route over the real stores of the open database. */
function collectionScopeRoute(scope: { connectorId: string; connectorInstanceId: string }) {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const add = (method: string) => (_path: string, ...args: unknown[]) => {
    handlers.set(method, args.at(-1) as (req: unknown, res: unknown) => Promise<void>);
  };
  const app = { delete: add("DELETE"), get: add("GET"), put: add("PUT") };
  mountOwnerConnectionCollectionScope(
    app as never,
    {
      getOwnerTokenSubjectId: () => "owner-1",
      getSyncState,
      handleError: (_res: unknown, error: unknown) => {
        throw error;
      },
      pdppError: (_res: unknown, _status: number, _code: string, message: string) => assert.fail(message),
      putSyncState,
      referenceLocalDeviceStorageTarget: () => ({
        connector_id: scope.connectorId,
        connector_instance_id: scope.connectorInstanceId,
      }),
      requireOwner: null,
      requireToken: null,
      resolveOwnerConnectorNamespace: () => Promise.resolve(scope),
    } as unknown as MountOwnerConnectionCollectionScopeContext
  );
  const response = { end: () => undefined, json: () => undefined, status: () => response };
  const call = (method: string, body?: unknown) =>
    handlers.get(method)?.(
      { body, params: { connectionId: scope.connectorInstanceId }, tokenInfo: { subject_id: "owner-1" } },
      response
    );
  return { clear: () => call("DELETE"), collectFrom: (since: string) => call("PUT", { since }) };
}

async function assertEarlierDateReadsFromTheStart(
  state: ReturnType<typeof createSqliteConnectorStateStore>,
  scheduler: ReturnType<typeof createSqliteSchedulerStore>,
  saveManifest: (connectorId: string, manifest: string) => unknown
): Promise<void> {
  await saveManifest("github", "{}");
  await saveManifest("handles-it", JSON.stringify({ capabilities: { handles_moved_start_date: true } }));
  const scope = { connectorId: "github", connectorInstanceId: "source-earlier-date" };
  const other = { connectorId: "github", connectorInstanceId: "source-other" };
  const { clear, collectFrom } = collectionScopeRoute(scope);
  const position = { issues: { cursor: "2026-12-20" } };
  const positions = async (of = scope) =>
    Object.fromEntries(Object.entries((await state.getState(of)).state).filter(([key]) => !key.startsWith("$")));
  await state.putState(other, position);

  await state.putState(scope, position);
  await collectFrom("2026-01-01T00:00:00Z");
  assert.deepEqual(await positions(), position, "a first date asks for nothing older");
  await collectFrom("2026-06-01T00:00:00Z");
  assert.deepEqual(await positions(), position, "a later date asks for nothing older");
  await collectFrom("2026-06-01T02:00:00+02:00");
  assert.deepEqual(await positions(), position, "the same instant in another zone is not earlier");

  await collectFrom("2020-01-01T00:00:00Z");
  assert.deepEqual(await positions(), {}, "an earlier date must bring the older records");
  await state.putState(scope, position);
  await clear();
  assert.deepEqual(await positions(), {}, "no date must bring the older records");
  assert.deepEqual(await positions(other), position, "another source keeps its position");

  await collectFrom("2026-01-01T00:00:00Z");
  await state.putState(scope, position);
  const before = (await state.getState(scope)).state;
  await scheduler.upsertActiveRun({
    connector_id: scope.connectorId,
    connector_instance_id: scope.connectorInstanceId,
    run_generation: 1,
    run_id: "run-now",
    scenario_id: "scenario-now",
    started_at: new Date().toISOString(),
    trace_id: "trace-now",
  });
  await assert.rejects(async () => collectFrom("2020-01-01T00:00:00Z"), {
    active_run_id: "run-now",
    code: "connection_run_active",
  });
  assert.deepEqual((await state.getState(scope)).state, before, "a refused change changes nothing");

  const itself = { connectorId: "handles-it", connectorInstanceId: "source-handles-it" };
  const own = collectionScopeRoute(itself);
  await own.collectFrom("2026-01-01T00:00:00Z");
  await state.putState(itself, position);
  await scheduler.upsertActiveRun({
    connector_id: itself.connectorId,
    connector_instance_id: itself.connectorInstanceId,
    run_generation: 1,
    run_id: "run-itself",
    scenario_id: "scenario-itself",
    started_at: new Date().toISOString(),
    trace_id: "trace-itself",
  });
  await own.collectFrom("2020-01-01T00:00:00Z");
  assert.deepEqual(await positions(itself), position, "its connector handles an earlier date, also during a sync");
  await own.clear();
  assert.deepEqual(await positions(itself), position, "its connector handles a removed date");
}

test("an earlier or cleared start date starts the positions again", async (t) => {
  closeDb();
  const dir = mkdtempSync(join(tmpdir(), "pdpp-earlier-date-"));
  t.after(() => {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  });
  initDb(join(dir, "pdpp.sqlite"));
  await assertEarlierDateReadsFromTheStart(
    createSqliteConnectorStateStore(),
    createSqliteSchedulerStore(),
    (connectorId, manifest) =>
      getDb().prepare("INSERT INTO connectors(connector_id, manifest) VALUES (?, ?)").run(connectorId, manifest)
  );
});

test("Postgres: an earlier or cleared start date starts the positions again", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
}, async () => {
  assert.ok(POSTGRES_URL, "dedicated local PostgreSQL test URL is configured");
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_test_earlier_date_${process.pid}_${Date.now().toString(36)}`,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      try {
        await assertEarlierDateReadsFromTheStart(
          createPostgresConnectorStateStore(),
          createPostgresSchedulerStore(),
          (connectorId, manifest) =>
            postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ($1, $2::jsonb)", [connectorId, manifest])
        );
      } finally {
        await closePostgresStorage();
      }
    }
  );
});

test("an earlier start date saved between two tries of one sync brings the older records", async (t) => {
  closeDb();
  const dir = mkdtempSync(join(tmpdir(), "pdpp-date-between-tries-"));
  t.after(() => {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  });
  initDb(join(dir, "pdpp.sqlite"));
  getDb().prepare("INSERT INTO connectors(connector_id, manifest) VALUES ('github', '{}')").run();
  const state = createSqliteConnectorStateStore();
  const scope = { connectorId: "github", connectorInstanceId: "source-between-tries" };
  const { collectFrom } = collectionScopeRoute(scope);
  await collectFrom("2026-01-01T00:00:00Z");
  await state.putState(scope, { issues: { cursor: "2026-12-20" } });

  const startedFrom: unknown[] = [];
  const launch = recordedLaunch({
    admitRunConnection: null,
    getState: async () => (await state.getState(scope)).state,
    isManagedConnector: () => false,
    maxRunWallClockMs: 0,
    onInteraction: async () => ({ status: "cancelled" }),
    onRunComplete: () => undefined,
    persistLastRunTime: () => undefined,
    recordAndNotify: (record) => record,
    referenceBaseUrl: null,
    registerRunCancellation: null,
    resolveStaticSecretRunEnv: null,
    retryBackoffForTest: async () => {
      await collectFrom("2020-01-01T00:00:00Z");
    },
    rsUrl: "http://localhost.invalid",
    // The first try meets a server that is briefly away. The second finds nothing new and ends where it started.
    runConnectorImpl: async (call) => {
      startedFrom.push(call.state?.issues ?? null);
      await assert.rejects(async () => collectFrom("2019-01-01T00:00:00Z"), { code: "connection_run_active" });
      if (startedFrom.length === 1) {
        throw Object.assign(new Error("the server is briefly away"), { response_status: 503 });
      }
      return { state: call.state, status: "succeeded" } as never;
    },
    runManagedConnectorViaController: null,
    runtime: { announcedBackoffClass: new Map(), announcedBlockedClass: new Map(), history: [], running: true },
    schedulerStore: createSqliteSchedulerStore(),
    setState: async (_connectorId, next) => {
      await state.putState(scope, next as Record<string, unknown>);
    },
  });
  const record = await launch(
    {
      ...scope,
      connectorPath: "/nonexistent/connector.mjs",
      intervalMs: 60_000,
      manifest: { streams: [{ name: "issues" }] },
      ownerSubjectId: "owner-1",
      ownerToken: "owner-token",
    },
    false,
    projectRunAutomationPolicy({ refreshPolicy: null, triggerKind: "scheduled" })
  );

  assert.equal(record.status, "succeeded");
  assert.deepEqual(startedFrom, [{ cursor: "2026-12-20" }, null], "the second try reads from the new date");
  const saved = (await state.getState(scope)).state;
  assert.equal(saved.issues, undefined, "the old position is not saved back");
  assert.match(JSON.stringify(saved.$collection_scope), /2020-01-01/);
});
