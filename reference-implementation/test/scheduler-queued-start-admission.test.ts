// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// An automatic run that waits in the browser-surface queue is admitted again
// when it is promoted, in this process and after a restart.
//
// A scheduled run for a managed connector can wait for a browser surface for a
// long time. The scheduler that queued it may be stopped, and the schedule
// disabled or re-enabled, before a surface frees up. The promotion then starts
// the connector through `controller.runNow` with nothing but the persisted lease:
// the scheduler's own checks are long gone. The controller must therefore refuse
// the promoted run unless its schedule is still enabled under the generation the
// run was queued with, and the generation must survive a restart.
//
// Each scenario queues a scheduled run behind a busy surface (cap 1), applies one
// change to the schedule, frees the surface, and counts connector launches.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Database from "./helpers/sqlite-driver.ts";
import {
  type BrowserSurface,
  type BrowserSurfaceAllocator,
  BrowserSurfaceLeaseManager,
  DEFAULT_NEKO_PRIORITY_RANKS,
  // biome-ignore lint/correctness/noUnresolvedImports: workspace package subpath is available to the test runtime.
} from "@opendatalabs/remote-surface/leases";
import { readSyncHistory } from "../lib/sync-history.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import { createScheduler } from "../runtime/scheduler.ts";
import type { RuntimeRunConnectorResult } from "../runtime/index.ts";
import { seedPreRegisteredClients } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS } from "../server/reference-local-defaults.ts";
import { createSqliteBrowserSurfaceLeaseStore } from "../server/stores/browser-surface-lease-store.ts";
import {
  createSqliteSchedulerStore,
  invalidateAdmittedWorkAtBoot,
  type SchedulerStore,
} from "../server/stores/scheduler-store.ts";
import { buildConnectorSchedule, drain, HANG_GUARD } from "./helpers/scheduler-stop-harness.ts";
import { seedBackgroundSafeConnection, seedEnabledSchedule } from "./helpers/seed-enabled-schedule.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const OCCUPANT = "managed";
const QUEUED = "other-managed";
const QUEUED_INSTANCE = "cin_queued_managed";
const OWNER = "owner_local";

const manifest = (profileKey: string, background: boolean) => ({
  capabilities: {
    browser_surface: { profile_key: profileKey },
    ...(background ? { refresh_policy: { background_safe: true, recommended_mode: "automatic" } } : {}),
  },
  streams: [],
  version: "1.0.0",
});

const succeeded = (): RuntimeRunConnectorResult => ({
  checkpoint_summary: null,
  records_emitted: 0,
  state: null,
  status: "succeeded",
});

// One surface, one allocator and one lease table, shared by every "process" in a
// scenario: the second controller of a restart finds the first one's durable state.
async function world(t: TestContext) {
  closeDb();
  const dbPath = makeTemporaryDbPath("pdpp-queued-admission-");
  initDb(dbPath);
  // After a restart the promoted run mints its own owner bearer, as production does.
  await seedPreRegisteredClients(DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS.map((client) => ({ ...client, metadata: { ...client.metadata } })));
  __resetControllerInteractionStateForTests();
  const keepAlive = setInterval(() => undefined, 10);
  t.after(() => {
    clearInterval(keepAlive);
    __resetControllerInteractionStateForTests();
    closeDb();
  });

  let now = new Date("2026-05-12T12:00:00.000Z");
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
  const leaseStore = createSqliteBrowserSurfaceLeaseStore();
  // A store of its own per scenario: a stop whose write failed is remembered in the store's memory.
  const schedulerStore = createSqliteSchedulerStore();
  const launched: string[] = [];
  let releaseOccupant: () => void = () => undefined;

  // A "process": a lease manager rebuilt from the durable lease table, and a
  // controller over it. The run options it was handed in memory die with it.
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
      nextFencingToken: () => ++seq,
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
      logger: { error: () => undefined, warn: (...a: unknown[]) => console.log("WARN", ...a) },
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
    dbPath,
    launched,
    leaseStore,
    releaseOccupant: () => releaseOccupant(),
    schedulerStore,
  };
}

type Change = "disable" | "pause-policy" | "edit" | "none" | "re-enable" | "retire" | "stop";

// Queues a scheduled run for QUEUED_INSTANCE behind a busy surface, as the
// scheduler does: under the generation the schedule has now.
async function queueScheduledRun(w: Awaited<ReturnType<typeof world>>, controller: Awaited<ReturnType<typeof w.boot>>["controller"], beforeScheduledStart?: () => Promise<boolean>) {
  // After a restart `runNow` finds the connector's manifest in the database, not in
  // the options the first process was handed.
  seedBackgroundSafeConnection(QUEUED, QUEUED_INSTANCE, OWNER);
  const row = getDb().prepare("SELECT manifest FROM connectors WHERE connector_id = ?").get(QUEUED) as { manifest: string };
  const seeded = JSON.parse(row.manifest) as { capabilities: Record<string, unknown> };
  seeded.capabilities.browser_surface = { profile_key: "queued-profile" };
  getDb().prepare("UPDATE connectors SET manifest = ? WHERE connector_id = ?").run(JSON.stringify(seeded), QUEUED);
  await seedEnabledSchedule(w.schedulerStore, QUEUED, QUEUED_INSTANCE);
  const generation = (await w.schedulerStore.getSchedule(QUEUED_INSTANCE))?.generation;
  await controller.runNow(OCCUPANT, { manifest: manifest("managed-profile", false), ownerToken: "t", runId: "run_occupant" });
  const queued = await controller.runNow(QUEUED, {
    connectorInstanceId: QUEUED_INSTANCE,
    manifest: manifest("queued-profile", true),
    ownerSubjectId: OWNER,
    ownerToken: "t",
    priorityClass: "background",
    runId: "run_queued",
    ...(beforeScheduledStart ? { beforeScheduledStart } : {}),
    triggerKind: "scheduled",
    ...(generation === undefined ? {} : { scheduleGeneration: generation }),
  });
  assert.equal(queued.status, "waiting_for_browser_surface", "the scheduled run waits behind the busy surface");
  assert.deepEqual(w.launched, ["run_occupant"]);
}

// The one change a scenario applies to the schedule while its run waits.
async function applyChange(w: Awaited<ReturnType<typeof world>>, change: Change) {
  const at = () => new Date().toISOString();
  if (change === "disable" || change === "re-enable") {
    await w.schedulerStore.setScheduleEnabled(QUEUED_INSTANCE, false, at());
  }
  if (change === "re-enable") {
    await w.schedulerStore.setScheduleEnabled(QUEUED_INSTANCE, true, at());
  }
  if (change === "pause-policy") {
    // The schedule generation is unchanged. The connector now forbids automatic starts.
    getDb().prepare(`UPDATE connectors SET manifest = json_set(manifest,
      '$.capabilities.refresh_policy.recommended_mode', 'paused') WHERE connector_id = ?`).run(QUEUED);
  }
  if (change === "edit") {
    await w.schedulerStore.updateSchedule(QUEUED_INSTANCE, { enabled: true, interval_seconds: 7200, jitter_seconds: 0, updated_at: at() });
  }
  if (change === "stop" || change === "retire") {
    // A scheduler over this schedule is started, then either stopped (a fresh
    // generation for its schedules) or retired (replaced by another over the same
    // schedules, as on a refresh: what it queued stays valid). The schedule stays
    // enabled throughout.
    const scheduler = createScheduler({
      admitRunConnection: async (input) => ({
        connectorId: input.connectorId,
        connectorInstanceId: input.connectorInstanceId ?? input.connectorId,
        ownerSubjectId: input.ownerSubjectId ?? OWNER,
      }),
      connectors: [buildConnectorSchedule("/nonexistent/connector.mjs", { connectorId: QUEUED, connectorInstanceId: QUEUED_INSTANCE })],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      readinessChecker: async () => ({ ready: false, reason: "not used" }),
      rsUrl: "http://localhost.invalid",
      schedulerStore: w.schedulerStore,
    });
    scheduler.start();
    await drain();
    if (change === "stop") {
      await scheduler.stop();
    } else {
      scheduler.retire();
    }
    await drain();
  }
}

// Frees the busy surface: the occupant has finished, its idle surface is reclaimed,
// and the waiting run is promoted onto a new one. Resolves once the promoted run
// has either launched or had its lease released.
async function promoteQueuedRun(w: Awaited<ReturnType<typeof world>>, controller: Awaited<ReturnType<typeof w.boot>>["controller"]) {
  w.advance(600_001);
  await controller.cleanupIdleBrowserSurfaces();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const lease = (await w.leaseStore.listLeases()).find((candidate) => candidate.run_id === "run_queued");
    if (w.launched.includes("run_queued") || lease?.status === "released") {
      break;
    }
    // biome-ignore lint/performance/noAwaitInLoops: polling must be sequential until the promotion settles.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await controller.drainActiveRuns(1000);
}

// A new process, as `startServer` makes one: a store with no memory of the dead
// process, and the boot step that gives every schedule a fresh generation before
// anything is promoted from the queue.
async function restartProcess(w: Awaited<ReturnType<typeof world>>) {
  const store = createSqliteSchedulerStore();
  await invalidateAdmittedWorkAtBoot(store);
  return w.boot(store);
}

test("a browser retry claims its slot only on promotion and refuses a lost claim", HANG_GUARD, async t => {
  const w = await world(t);
  const first = await w.boot();
  let claims = 0;
  await queueScheduledRun(w, first.controller, async () => { claims++; return false; });
  assert.equal(claims, 0);
  w.releaseOccupant();
  await first.controller.drainActiveRuns(1000);
  await promoteQueuedRun(w, first.controller);
  assert.equal(claims, 1);
  assert.deepEqual(w.launched, ["run_occupant"]);
  assert.equal((await w.leaseStore.listLeases()).find(row => row.run_id === "run_queued")?.status, "released");
});

for (const restart of [false, true]) {
  for (const change of ["none", "retire", "disable", "re-enable", "edit", "stop", "pause-policy"] as const) {
    const where = restart ? "after a restart" : "in the same process";
    const outcome = restart
      ? `never starts, whatever happened to its schedule (${change})`
      : change === "none"
        ? "starts while its schedule is unchanged"
        : change === "retire"
          ? "still starts when a refresh retires the scheduler that queued it"
          : `never starts after a schedule ${change}`;
    test(`a queued scheduled run promoted ${where} ${outcome}`, HANG_GUARD, async (t) => {
      const w = await world(t);
      const first = await w.boot();
      await queueScheduledRun(w, first.controller);
      // The occupant finishes before the restart, so only the waiting lease is durable.
      w.releaseOccupant();
      await first.controller.drainActiveRuns(1000);

      await applyChange(w, change);
      const promoting = restart ? await restartProcess(w) : first;
      await promoteQueuedRun(w, promoting.controller);

      const started = w.launched.includes("run_queued");
      const keeps = !restart && (change === "none" || change === "retire");
      assert.equal(started, keeps, `run_queued ${started ? "started" : "did not start"}`);
      if (!keeps) {
        assert.deepEqual(w.launched, ["run_occupant"], "the connector was launched only for the occupant");
        const lease = (await w.leaseStore.listLeases()).find((candidate) => candidate.run_id === "run_queued");
        assert.equal(lease?.status, "released", "the refused run's lease is released");
      }
    });
  }
}

// A stop that cannot reach the database must not look like a stop. The write fails
// while storage is closed; storage then recovers and the run that was queued before
// the stop reaches the front of the queue. It must not start, and the stop must say
// that its invalidation did not land.
test("a queued scheduled run never starts after a stop whose durable write failed and storage then recovered", HANG_GUARD, async (t) => {
  const w = await world(t);
  const first = await w.boot();
  await queueScheduledRun(w, first.controller);
  w.releaseOccupant();
  await first.controller.drainActiveRuns(1000);

  const scheduler = createScheduler({
    admitRunConnection: async (input) => ({
      connectorId: input.connectorId,
      connectorInstanceId: input.connectorInstanceId ?? input.connectorId,
      ownerSubjectId: input.ownerSubjectId ?? OWNER,
    }),
    connectors: [buildConnectorSchedule("/nonexistent/connector.mjs", { connectorId: QUEUED, connectorInstanceId: QUEUED_INSTANCE })],
    onInteraction: async () => ({ accepted: true, status: "cancelled" }),
    readinessChecker: async () => ({ ready: false, reason: "not used" }),
    rsUrl: "http://localhost.invalid",
    schedulerStore: w.schedulerStore,
  });
  scheduler.start();
  await drain();
  closeDb();
  const stopped = await scheduler.stop();
  initDb(w.dbPath);

  await promoteQueuedRun(w, first.controller);
  assert.deepEqual(w.launched, ["run_occupant"], "the run queued before the stop did not start");
  assert.equal((stopped as { invalidated?: boolean } | undefined)?.invalidated, false, "the stop reports that its invalidation failed");
});

// The same stop, but the process then dies before storage recovers. Nothing durable
// records the stop, and the next process's store starts with an empty memory: only
// the boot step keeps the run that was queued before the stop from starting.
test("a queued scheduled run never starts in a new process after a stop whose durable write failed", HANG_GUARD, async (t) => {
  const w = await world(t);
  const first = await w.boot();
  await queueScheduledRun(w, first.controller);
  w.releaseOccupant();
  await first.controller.drainActiveRuns(1000);

  const scheduler = createScheduler({
    admitRunConnection: async (input) => ({
      connectorId: input.connectorId,
      connectorInstanceId: input.connectorInstanceId ?? input.connectorId,
      ownerSubjectId: input.ownerSubjectId ?? OWNER,
    }),
    connectors: [buildConnectorSchedule("/nonexistent/connector.mjs", { connectorId: QUEUED, connectorInstanceId: QUEUED_INSTANCE })],
    onInteraction: async () => ({ accepted: true, status: "cancelled" }),
    readinessChecker: async () => ({ ready: false, reason: "not used" }),
    rsUrl: "http://localhost.invalid",
    schedulerStore: w.schedulerStore,
  });
  scheduler.start();
  await drain();
  closeDb();
  const stopped = await scheduler.stop();
  initDb(w.dbPath);
  assert.equal((stopped as { invalidated?: boolean } | undefined)?.invalidated, false, "the stop did not reach storage");
  assert.equal(
    await w.leaseStore.getRunScheduleGeneration?.("run_queued"),
    (await createSqliteSchedulerStore().getSchedule(QUEUED_INSTANCE))?.generation,
    "nothing durable fences the queued run: its lease still carries the schedule's generation"
  );

  const restarted = await restartProcess(w);
  await promoteQueuedRun(w, restarted.controller);
  assert.deepEqual(w.launched, ["run_occupant"], "the run queued before the stop did not start");
  const lease = (await w.leaseStore.listLeases()).find((candidate) => candidate.run_id === "run_queued");
  assert.equal(lease?.status, "released", "its lease is released");
});

// A lease queued before leases recorded where they came from cannot be told apart
// from one a person asked for, and no schedule generation was recorded for it. The
// upgrade must not let it start as if it were unrestricted: it is retired, and a
// fresh tick admits the work again.
test("a scheduled lease queued before the upgrade never starts once its schedule is disabled", HANG_GUARD, async (t) => {
  const w = await world(t);
  const first = await w.boot();
  await queueScheduledRun(w, first.controller);
  w.releaseOccupant();
  await first.controller.drainActiveRuns(1000);
  await applyChange(w, "disable");

  // The database as the previous release left it: no schedule generation on the lease.
  closeDb();
  const legacy = new Database(w.dbPath);
  legacy.exec("ALTER TABLE browser_surface_leases DROP COLUMN schedule_generation");
  legacy.close();
  initDb(w.dbPath);

  const restarted = await w.boot();
  await promoteQueuedRun(w, restarted.controller);
  assert.deepEqual(w.launched, ["run_occupant"], "the pre-upgrade lease did not start");
  const lease = (await w.leaseStore.listLeases()).find((candidate) => candidate.run_id === "run_queued");
  assert.equal(lease?.status, "released", "the retired lease is released");
  // The run never started and may have been asked for by a person: Sync history says why it did not run.
  const history = await readSyncHistory({ connection_id: QUEUED_INSTANCE, first: "2026-01-01", last: "2099-12-31", offset: 0, run_id: "run_queued", scope: personScopeFromCheckedSubject("owner_local", "owner_session") });
  assert.equal(history.mode, "syncs");
  assert.deepEqual(
    history.data.map((entry) => ({ cause: "cause" in entry ? entry.cause : null, outcome: "outcome" in entry ? entry.outcome : null })),
    [{ cause: "queued_before_upgrade", outcome: "could_not_start" }]
  );
});

// The column's presence tells a later start that the stamp is done, so an upgrade
// that dies between adding the column and stamping must leave no column behind.
// The stamp is made to fail; the next start must then add the column and stamp.
test("an upgrade interrupted before its stamp leaves no column, and the next start stamps", HANG_GUARD, (t) => {
  closeDb();
  const dbPath = makeTemporaryDbPath("pdpp-interrupted-upgrade-");
  initDb(dbPath);
  closeDb();
  const legacy = new Database(dbPath);
  legacy.exec(`
    INSERT INTO browser_surface_leases(
      lease_id, connector_id, profile_key, run_id, status, priority_class, requested_at, expires_at, fencing_token
    ) VALUES ('lease_waiting', 'chatgpt', 'chatgpt', 'run_waiting', 'waiting_for_browser_surface', 'background',
      '2026-05-12T12:00:00Z', '2026-05-12T12:30:00Z', 1);
    ALTER TABLE browser_surface_leases DROP COLUMN schedule_generation;
    CREATE TRIGGER stamp_fails BEFORE UPDATE ON browser_surface_leases BEGIN SELECT RAISE(ABORT, 'stamp failed'); END;
  `);
  legacy.close();
  t.after(() => closeDb());

  assert.throws(() => initDb(dbPath), /stamp failed/);
  closeDb();
  const probe = new Database(dbPath);
  const columns = () =>
    (probe.prepare("PRAGMA table_info(browser_surface_leases)").all() as { name: string }[]).map((column) => column.name);
  assert.ok(!columns().includes("schedule_generation"), "the interrupted upgrade left no column behind");
  probe.exec("DROP TRIGGER stamp_fails");

  initDb(dbPath);
  closeDb();
  assert.ok(columns().includes("schedule_generation"), "the next start adds the column");
  assert.deepEqual(
    probe.prepare("SELECT run_id, schedule_generation FROM browser_surface_leases").all(),
    [{ run_id: "run_waiting", schedule_generation: "pre-upgrade" }],
    "and stamps the waiting lease"
  );
  probe.close();
});
