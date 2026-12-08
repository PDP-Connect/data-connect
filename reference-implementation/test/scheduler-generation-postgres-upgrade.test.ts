// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The PostgreSQL side of the schedule-generation change, on a database that was
// created by the release before it.
//
// That release has no `connector_schedules.generation` and no
// `browser_surface_leases.schedule_generation`. Starting this release's storage
// on such a database adds both columns, and stamps the leases still waiting for
// a browser surface with `PRE_UPGRADE_SCHEDULE_GENERATION` once, when the column
// is added. The stamped lease must then be refused at promotion and released,
// and the next scheduler tick must admit the work again. These tests run only
// when PDPP_TEST_POSTGRES_URL names the dedicated PostgreSQL test listener.
//
// The previous release's shape is built by starting this release's storage and
// dropping the two new columns, the way test/browser-surface-lease-store.test.ts
// builds its legacy lease table.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  type BrowserSurface,
  type BrowserSurfaceAllocator,
  BrowserSurfaceLeaseManager,
  DEFAULT_NEKO_PRIORITY_RANKS,
  // biome-ignore lint/correctness/noUnresolvedImports: workspace package subpath is available to the test runtime.
} from "@opendatalabs/remote-surface/leases";
import { Pool } from "pg";
import { readSyncHistory } from "../lib/sync-history.ts";
import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import type { RuntimeRunConnectorResult } from "../runtime/index.ts";
import { createScheduler } from "../runtime/scheduler.ts";
import { registerConnector, seedPreRegisteredClients } from "../server/auth.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS } from "../server/reference-local-defaults.ts";
import { PRE_UPGRADE_SCHEDULE_GENERATION } from "../server/schedule-generation.ts";
import { createRunManagedConnectorViaController } from "../server/scheduler-manager-factory.ts";
import { createPostgresBrowserSurfaceLeaseStore } from "../server/stores/browser-surface-lease-store.ts";
import {
  createPostgresSchedulerStore,
  invalidateAdmittedWorkAtBoot,
  type SchedulerStore,
} from "../server/stores/scheduler-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { buildConnectorSchedule, drain, HANG_GUARD } from "./helpers/scheduler-stop-harness.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const SKIP = POSTGRES_URL ? false : "set PDPP_TEST_POSTGRES_URL to the dedicated loopback listener";

const OCCUPANT = "managed";
const QUEUED = "other-managed";
const QUEUED_INSTANCE = "cin_queued_managed";
const OWNER = "owner_local";
const OWNER_SCOPE = personScopeFromCheckedSubject(OWNER, "owner_session");
const NOW = "2026-05-12T12:00:00.000Z";

async function withAdmin<T>(fn: (admin: Pool) => Promise<T>): Promise<T> {
  assert.ok(POSTGRES_URL, "dedicated PostgreSQL URL is configured when this test runs");
  const admin = new Pool({ connectionString: POSTGRES_URL });
  try {
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

async function resetSchema(): Promise<void> {
  await withAdmin(async (admin) => {
    await admin.query("DROP SCHEMA IF EXISTS public CASCADE");
    await admin.query("CREATE SCHEMA public");
  });
}

// The database as the previous release left it: this release's tables, minus the two columns it adds.
async function dropGenerationColumns(): Promise<void> {
  await withAdmin(async (admin) => {
    await admin.query("ALTER TABLE connector_schedules DROP COLUMN generation");
    await admin.query("ALTER TABLE browser_surface_leases DROP COLUMN schedule_generation");
  });
}

async function generationColumns(): Promise<string[]> {
  return await withAdmin(async (admin) => {
    const result = await admin.query(
      `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND ((table_name = 'connector_schedules' AND column_name = 'generation')
           OR (table_name = 'browser_surface_leases' AND column_name = 'schedule_generation'))
       ORDER BY 1`
    );
    return result.rows.map((row) => row.name as string);
  });
}

async function leaseGenerations(): Promise<Record<string, string | null>> {
  return await withAdmin(async (admin) => {
    const result = await admin.query("SELECT run_id, schedule_generation FROM browser_surface_leases ORDER BY run_id");
    return Object.fromEntries(result.rows.map((row) => [row.run_id as string, row.schedule_generation as string | null]));
  });
}

async function insertLease(admin: Pool, runId: string, status: string): Promise<void> {
  await admin.query(
    `INSERT INTO browser_surface_leases(
       lease_id, connector_id, profile_key, run_id, status, priority_class, requested_at, expires_at, fencing_token
     ) VALUES ($1, 'chatgpt', $2, $2, $3, 'background', $4, '2026-05-12T12:30:00Z', 1)`,
    [`lease_${runId}`, runId, status, NOW]
  );
}

test("Postgres upgrade adds the generation columns and stamps leases waiting for a surface exactly once", { ...HANG_GUARD, skip: SKIP }, async (t) => {
  t.after(async () => {
    await closePostgresStorage();
    await resetSchema();
  });
  await resetSchema();
  const databaseUrl = POSTGRES_URL as string;
  await initPostgresStorage({ backend: "postgres", databaseUrl });
  await closePostgresStorage();
  await dropGenerationColumns();
  assert.deepEqual(await generationColumns(), [], "the fixture has the previous release's shape");
  await withAdmin(async (admin) => {
    await admin.query(
      `INSERT INTO connector_schedules(connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, created_at, updated_at)
       VALUES ('cin_old_schedule', 'chatgpt', 3600, 0, TRUE, $1, $1)`,
      [NOW]
    );
    await insertLease(admin, "run_waiting", "waiting_for_browser_surface");
    await insertLease(admin, "run_starting", "starting_surface");
    await insertLease(admin, "run_released", "released");
  });

  await initPostgresStorage({ backend: "postgres", databaseUrl });
  await closePostgresStorage();
  assert.deepEqual(await generationColumns(), ["browser_surface_leases.schedule_generation", "connector_schedules.generation"]);
  assert.deepEqual(
    await leaseGenerations(),
    { run_released: null, run_starting: PRE_UPGRADE_SCHEDULE_GENERATION, run_waiting: PRE_UPGRADE_SCHEDULE_GENERATION },
    "only the leases still waiting for a surface are stamped"
  );
  const schedule = await withAdmin(
    async (admin) => (await admin.query("SELECT generation FROM connector_schedules WHERE connector_instance_id = 'cin_old_schedule'")).rows[0]
  );
  assert.equal(schedule?.generation, "", "an existing schedule keeps a defined generation");

  // A lease that waits after the upgrade is not stamped by a later start.
  await withAdmin((admin) => insertLease(admin, "run_after_upgrade", "waiting_for_browser_surface"));
  await initPostgresStorage({ backend: "postgres", databaseUrl });
  assert.deepEqual(
    await leaseGenerations(),
    {
      run_after_upgrade: null,
      run_released: null,
      run_starting: PRE_UPGRADE_SCHEDULE_GENERATION,
      run_waiting: PRE_UPGRADE_SCHEDULE_GENERATION,
    },
    "a second start does not stamp again"
  );
});

test("Postgres: an upgrade interrupted before its stamp leaves no column, and the next start stamps", { ...HANG_GUARD, skip: SKIP }, async (t) => {
  t.after(async () => {
    await closePostgresStorage();
    await resetSchema();
  });
  await resetSchema();
  const databaseUrl = POSTGRES_URL as string;
  await initPostgresStorage({ backend: "postgres", databaseUrl });
  await closePostgresStorage();
  await dropGenerationColumns();
  await withAdmin(async (admin) => {
    await insertLease(admin, "run_waiting", "waiting_for_browser_surface");
    // Makes the stamp fail, as a crash between the column and the stamp would.
    await admin.query(`
      CREATE FUNCTION stamp_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stamp failed'; END $$;
      CREATE TRIGGER stamp_fails BEFORE UPDATE ON browser_surface_leases FOR EACH ROW EXECUTE FUNCTION stamp_fails();
    `);
  });

  await assert.rejects(initPostgresStorage({ backend: "postgres", databaseUrl }), /stamp failed/);
  await closePostgresStorage();
  assert.deepEqual(await generationColumns(), ["connector_schedules.generation"], "the interrupted upgrade left no lease column behind");
  await withAdmin((admin) => admin.query("DROP TRIGGER stamp_fails ON browser_surface_leases"));

  await initPostgresStorage({ backend: "postgres", databaseUrl });
  assert.deepEqual(await generationColumns(), ["browser_surface_leases.schedule_generation", "connector_schedules.generation"]);
  assert.deepEqual(await leaseGenerations(), { run_waiting: PRE_UPGRADE_SCHEDULE_GENERATION }, "the next start stamps the waiting lease");
});

test("Postgres schedule edits, enabled flips and scheduler stops each give the schedule a fresh generation", { ...HANG_GUARD, skip: SKIP }, async (t) => {
  t.after(async () => {
    await closePostgresStorage();
    await resetSchema();
  });
  await resetSchema();
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
  const store = createPostgresSchedulerStore();
  await store.createSchedule(OWNER_SCOPE, {
    connector_id: QUEUED,
    connector_instance_id: QUEUED_INSTANCE,
    created_at: NOW,
    enabled: true,
    interval_seconds: 600,
    jitter_seconds: 0,
    updated_at: NOW,
  });
  const generation = async () => (await store.getSchedule(OWNER_SCOPE, QUEUED_INSTANCE))?.generation;
  const created = await generation();
  assert.ok(created, "a created schedule has a generation");

  await store.setScheduleEnabled(OWNER_SCOPE, QUEUED_INSTANCE, true, NOW);
  assert.equal(await generation(), created, "writing the flag it already has keeps the generation");

  await store.setScheduleEnabled(OWNER_SCOPE, QUEUED_INSTANCE, false, NOW);
  const disabled = await generation();
  assert.notEqual(disabled, created, "a disable takes a fresh generation");

  await store.setScheduleEnabled(OWNER_SCOPE, QUEUED_INSTANCE, true, NOW);
  const reenabled = await generation();
  assert.ok(reenabled !== created && reenabled !== disabled, "a re-enable takes another fresh generation");

  await store.updateSchedule(OWNER_SCOPE, QUEUED_INSTANCE, { enabled: true, interval_seconds: 7200, jitter_seconds: 0, updated_at: NOW });
  const edited = await generation();
  assert.ok(edited !== reenabled, "an edit takes a fresh generation");
  assert.equal((await store.getSchedule(OWNER_SCOPE, QUEUED_INSTANCE))?.interval_seconds, 7200);

  assert.ok(store.bumpScheduleGenerations, "the store can bump generations");
  await store.bumpScheduleGenerations(OWNER_SCOPE, [QUEUED_INSTANCE]);
  assert.notEqual(await generation(), edited, "a stop takes a fresh generation");
  assert.equal((await store.getSchedule(OWNER_SCOPE, QUEUED_INSTANCE))?.invalidationPending, undefined);

  // A stop whose write cannot reach the database is remembered, and its schedule is not trusted.
  await closePostgresStorage();
  const bump = store.bumpScheduleGenerations;
  assert.ok(bump, "the store can bump generations");
  await assert.rejects(async () => {
    await bump(OWNER_SCOPE, [QUEUED_INSTANCE]);
  });
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
  assert.equal((await store.getSchedule(OWNER_SCOPE, QUEUED_INSTANCE))?.invalidationPending, true, "the failed stop is pending");
  assert.ok(store.reconcileScheduleInvalidations, "the store can retry a failed stop");
  await store.reconcileScheduleInvalidations(systemScope("test: retry a failed stop"));
  assert.equal((await store.getSchedule(OWNER_SCOPE, QUEUED_INSTANCE))?.invalidationPending, undefined, "the retry clears it");
});

const succeeded = (): RuntimeRunConnectorResult => ({
  checkpoint_summary: null,
  records_emitted: 0,
  state: null,
  status: "succeeded",
});

const manifest = (profileKey: string, background: boolean) => ({
  capabilities: {
    browser_surface: { profile_key: profileKey },
    ...(background ? { refresh_policy: { background_safe: true, recommended_mode: "automatic" } } : {}),
  },
  streams: [],
  version: "1.0.0",
});

async function seedConnector(connectorId: string, profileKey: string, background: boolean): Promise<void> {
  const sourceId = `https://test.pdpp.dev/connectors/${connectorId}`;
  await registerConnector(
    withFixtureSourceDeclaration(
      {
        ...manifest(profileKey, background),
        capabilities: {
          browser_surface: { profile_key: profileKey },
          public_listing: { tier: "supported" },
          ...(background
            ? {
                refresh_policy: {
                  background_safe: true,
                  rationale: "Refreshes unattended in the background.",
                  recommended_mode: "automatic",
                },
              }
            : {}),
        },
        connector_id: connectorId,
        display_name: connectorId,
        manifest_uri: sourceId,
        protocol_version: "0.1.0",
        runtime_requirements: { bindings: { network: { required: true } } },
        streams: [
          {
            name: "items",
            primary_key: ["id"],
            schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
            selection: { fields: true, resources: true },
            semantics: "mutable_state",
          },
        ],
      },
      { sourceId }
    )
  );
}

async function seedInstance(connectorId: string, connectorInstanceId: string): Promise<void> {
  await postgresQuery(
    `INSERT INTO connector_instances(
       connector_instance_id, owner_subject_id, connector_id, display_name, status,
       source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
     ) VALUES ($1, $2, $3, $3, 'active', 'account', $1, '{}'::jsonb, $4, $4, NULL)`,
    [connectorInstanceId, OWNER, connectorId, NOW]
  );
}

// One surface allocator and one lease table shared by every "process" of the
// scenario; each `boot()` is a lease manager rebuilt from the durable lease table
// and a controller over it.
async function world(t: TestContext) {
  await resetSchema();
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
  // A promoted run mints its own owner bearer, as production does.
  await seedPreRegisteredClients(
    DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS.map((client) => ({ ...client, metadata: { ...client.metadata } }))
  );
  __resetControllerInteractionStateForTests();
  const keepAlive = setInterval(() => undefined, 10);
  t.after(async () => {
    clearInterval(keepAlive);
    __resetControllerInteractionStateForTests();
    await closePostgresStorage();
    await resetSchema();
  });
  await seedConnector(OCCUPANT, "managed-profile", false);
  await seedConnector(QUEUED, "queued-profile", true);
  await seedInstance(QUEUED, QUEUED_INSTANCE);

  let now = new Date(NOW);
  let seq = 0;
  const surfaces = new Map<string, BrowserSurface>();
  const allocator: BrowserSurfaceAllocator = {
    ensureSurface: (request) => {
      const surface: BrowserSurface = {
        backend: "neko",
        cdp_url: `http://127.0.0.1:9222/${request.surfaceId}`,
        connector_id: request.connectorId,
        created_at: now.toISOString(),
        health: "ready",
        last_used_at: now.toISOString(),
        profile_key: request.profileKey,
        stream_base_url: `http://127.0.0.1:8080/${request.surfaceId}`,
        surface_id: request.surfaceId,
      };
      surfaces.set(request.surfaceId, surface);
      return Promise.resolve(surface);
    },
    getSurfaceStatus: async (surfaceId) => surfaces.get(surfaceId) ?? null,
    listSurfaces: async () => [...surfaces.values()],
    stopSurface: (request) => {
      const surface = surfaces.get(request.surfaceId) ?? null;
      surfaces.delete(request.surfaceId);
      return Promise.resolve(surface);
    },
  };
  const leaseStore = createPostgresBrowserSurfaceLeaseStore();
  const schedulerStore = createPostgresSchedulerStore();
  const launched: string[] = [];
  let releaseOccupant: () => void = () => undefined;

  async function boot(store: SchedulerStore = schedulerStore) {
    const manager = new BrowserSurfaceLeaseManager({
      config: {
        defaultPriorityClass: "background",
        idleTtlMs: 600_000,
        leaseWaitTimeoutMs: 1_800_000,
        managedConnectors: new Set([OCCUPANT, QUEUED]),
        priorityRanks: DEFAULT_NEKO_PRIORITY_RANKS,
        staticCdpHttpUrl: "http://127.0.0.1:9222/json/version",
        staticStreamBaseUrl: "http://127.0.0.1:8080",
        surfaceCap: 1,
        surfaceMode: "dynamic",
      },
      initialLeases: await leaseStore.listNonTerminalLeases(),
      initialSurfaces: await leaseStore.listSurfaces(),
      makeLeaseId: () => `lease_${++seq}`,
      makeSurfaceId: () => `surface_${++seq}`,
      nextFencingToken: () => ++seq + 1000,
      now: () => now,
    });
    const controller = createController({
      admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
        Promise.resolve({
          connectorId,
          connectorInstanceId: connectorInstanceId ?? connectorId,
          ownerSubjectId: ownerSubjectId || OWNER,
        }),
      browserSurfaceAllocator: allocator,
      browserSurfaceLeaseManager: manager,
      browserSurfaceLeaseStore: leaseStore,
      browserSurfaceReclaimRetryDelayMs: 0,
      connectorPathResolver: () => "/tmp/connector.js",
      logger: { error: () => undefined, warn: () => undefined },
      resolveOwnerSubjectIdForConnectorInstance: async () => OWNER,
      runConnectorImpl: async (options) => {
        launched.push(String(options.runId));
        if (options.runId === "run_occupant") {
          await new Promise<void>((resolve) => {
            releaseOccupant = resolve;
          });
        }
        return succeeded();
      },
      schedulerStore: store,
    });
    return { controller, manager };
  }

  return {
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    boot,
    launched,
    leaseStore,
    releaseOccupant: () => releaseOccupant(),
    schedulerStore,
  };
}

async function runLease(w: Awaited<ReturnType<typeof world>>, runId: string) {
  return (await w.leaseStore.listLeases()).find((lease) => lease.run_id === runId);
}

test("Postgres: a run queued before the upgrade is refused and released at promotion, and the next tick runs the work", { ...HANG_GUARD, skip: SKIP }, async (t) => {
  const w = await world(t);
  const first = await w.boot();
  const now = new Date().toISOString();
  await w.schedulerStore.createSchedule(OWNER_SCOPE, {
    connector_id: QUEUED,
    connector_instance_id: QUEUED_INSTANCE,
    created_at: now,
    enabled: true,
    interval_seconds: 3600,
    jitter_seconds: 0,
    updated_at: now,
  });
  const generation = (await w.schedulerStore.getSchedule(OWNER_SCOPE, QUEUED_INSTANCE))?.generation;
  assert.ok(generation, "the schedule has a generation");

  // A scheduled run waits behind a busy surface, as the previous release left it, then the
  // occupant finishes and only the waiting lease stays durable.
  await first.controller.runNow(OCCUPANT, { manifest: manifest("managed-profile", false), ownerToken: "t", runId: "run_occupant", scope: OWNER_SCOPE });
  const queued = await first.controller.runNow(QUEUED, {
    connectorInstanceId: QUEUED_INSTANCE,
    manifest: manifest("queued-profile", true),
    ownerToken: "t",
    priorityClass: "background",
    runId: "run_queued",
    scheduleGeneration: generation,
    scope: OWNER_SCOPE,
    triggerKind: "scheduled",
  });
  assert.equal(queued.status, "waiting_for_browser_surface", "the run waits behind the busy surface");
  w.releaseOccupant();
  await first.controller.drainActiveRuns(1000);
  assert.deepEqual(await leaseGenerationOf("run_queued"), generation, "the lease carries the generation it was admitted under");

  // The upgrade: the database goes back to the previous release's shape, then this release starts on it.
  await closePostgresStorage();
  await dropGenerationColumns();
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
  assert.equal(await leaseGenerationOf("run_queued"), PRE_UPGRADE_SCHEDULE_GENERATION, "the upgrade stamps the waiting lease");

  // The surface frees up and the waiting run is promoted by the restarted process.
  const restarted = await w.boot();
  w.advance(600_001);
  await restarted.controller.cleanupIdleBrowserSurfaces();
  await waitFor("the promoted run is released or launched", async () => (await runLease(w, "run_queued"))?.status === "released" || w.launched.includes("run_queued"));
  await restarted.controller.drainActiveRuns(1000);
  assert.deepEqual(w.launched, ["run_occupant"], "the pre-upgrade lease never started the connector");
  assert.equal((await runLease(w, "run_queued"))?.status, "released", "its lease is released");
  // The run never started and may have been asked for by a person: Sync history says why it did not run.
  await waitFor("the refused run is recorded as not started", async () =>
    (await postgresQuery("SELECT 1 FROM run_history WHERE run_id = 'run_queued'")).rows.length > 0
  );
  const history = await readSyncHistory({ connection_id: QUEUED_INSTANCE, first: "2026-01-01", last: "2099-12-31", offset: 0, run_id: "run_queued", scope: personScopeFromCheckedSubject("owner_local", "owner_session") });
  assert.equal(history.mode, "syncs");
  assert.deepEqual(
    history.data.map((entry) => ({ cause: "cause" in entry ? entry.cause : null, outcome: "outcome" in entry ? entry.outcome : null })),
    [{ cause: "queued_before_upgrade", outcome: "could_not_start" }]
  );

  // The next scheduler tick admits the work again, under the schedule's current generation.
  const scheduler = createScheduler({
    admitRunConnection: async (input) => ({
      connectorId: input.connectorId,
      connectorInstanceId: input.connectorInstanceId ?? input.connectorId,
      ownerSubjectId: input.ownerSubjectId ?? OWNER,
    }),
    connectors: [
      buildConnectorSchedule("/nonexistent/connector.mjs", {
        connectorId: QUEUED,
        connectorInstanceId: QUEUED_INSTANCE,
        manifest: manifest("queued-profile", true),
        scope: OWNER_SCOPE,
      }),
    ],
    isManagedConnector: () => true,
    onInteraction: async () => ({ accepted: true, status: "cancelled" }),
    readinessChecker: async () => ({ ready: true }),
    rsUrl: "http://localhost.invalid",
    runManagedConnectorViaController:
      createRunManagedConnectorViaController(restarted.controller as unknown as Parameters<typeof createRunManagedConnectorViaController>[0]) ?? null,
    schedulerStore: w.schedulerStore,
  });
  t.after(() => scheduler.stop());
  await scheduler.start();
  await waitFor("the tick starts the connector", async () => w.launched.some((id) => id !== "run_occupant"));
  await drain();
  assert.equal(w.launched.length, 2, "the tick started the connector once");
  assert.ok(!w.launched.includes("run_queued"), "under a new run id, not the refused one");
  await scheduler.stop();
  await restarted.controller.drainActiveRuns(1000);
});

test("Postgres: a queued scheduled run never starts in a new process after a stop whose durable write failed", { ...HANG_GUARD, skip: SKIP }, async (t) => {
  const w = await world(t);
  const first = await w.boot();
  const now = new Date().toISOString();
  await w.schedulerStore.createSchedule(OWNER_SCOPE, {
    connector_id: QUEUED,
    connector_instance_id: QUEUED_INSTANCE,
    created_at: now,
    enabled: true,
    interval_seconds: 3600,
    jitter_seconds: 0,
    updated_at: now,
  });
  const generation = (await w.schedulerStore.getSchedule(OWNER_SCOPE, QUEUED_INSTANCE))?.generation;
  assert.ok(generation, "the schedule has a generation");
  await first.controller.runNow(OCCUPANT, { manifest: manifest("managed-profile", false), ownerToken: "t", runId: "run_occupant", scope: OWNER_SCOPE });
  await first.controller.runNow(QUEUED, {
    connectorInstanceId: QUEUED_INSTANCE,
    manifest: manifest("queued-profile", true),
    ownerToken: "t",
    priorityClass: "background",
    runId: "run_queued",
    scheduleGeneration: generation,
    scope: OWNER_SCOPE,
    triggerKind: "scheduled",
  });
  w.releaseOccupant();
  await first.controller.drainActiveRuns(1000);

  // The scheduler that queued it is stopped while storage is unreachable.
  const scheduler = createScheduler({
    admitRunConnection: async (input) => ({
      connectorId: input.connectorId,
      connectorInstanceId: input.connectorInstanceId ?? input.connectorId,
      ownerSubjectId: input.ownerSubjectId ?? OWNER,
    }),
    connectors: [buildConnectorSchedule("/nonexistent/connector.mjs", { connectorId: QUEUED, connectorInstanceId: QUEUED_INSTANCE, scope: OWNER_SCOPE })],
    onInteraction: async () => ({ accepted: true, status: "cancelled" }),
    readinessChecker: async () => ({ ready: false, reason: "not used" }),
    rsUrl: "http://localhost.invalid",
    schedulerStore: w.schedulerStore,
  });
  await scheduler.start();
  await drain();
  await closePostgresStorage();
  const stopped = await scheduler.stop();
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
  assert.equal((stopped as { invalidated?: boolean } | undefined)?.invalidated, false, "the stop did not reach storage");
  assert.equal(
    await leaseGenerationOf("run_queued"),
    (await createPostgresSchedulerStore().getSchedule(OWNER_SCOPE, QUEUED_INSTANCE))?.generation,
    "nothing durable fences the queued run: its lease still carries the schedule's generation"
  );

  // A new process: a store with no memory of the stop, and the boot step.
  const store = createPostgresSchedulerStore();
  await invalidateAdmittedWorkAtBoot(store, systemScope("test: boot step"));
  const restarted = await w.boot(store);
  w.advance(600_001);
  await restarted.controller.cleanupIdleBrowserSurfaces();
  await waitFor("the promoted run is released or launched", async () => (await runLease(w, "run_queued"))?.status === "released" || w.launched.includes("run_queued"));
  await restarted.controller.drainActiveRuns(1000);
  assert.deepEqual(w.launched, ["run_occupant"], "the run queued before the stop did not start");
  assert.equal((await runLease(w, "run_queued"))?.status, "released", "its lease is released");
});

async function leaseGenerationOf(runId: string): Promise<string | null | undefined> {
  return (await leaseGenerations())[runId];
}

async function waitFor(what: string, done: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  // biome-ignore lint/performance/noAwaitInLoops: polling must be sequential until the state settles.
  while (!(await done())) {
    assert.ok(Date.now() < deadline, `never reached: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
