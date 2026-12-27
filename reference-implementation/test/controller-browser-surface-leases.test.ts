// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  type BrowserSurface,
  type BrowserSurfaceAllocator,
  type BrowserSurfaceLease,
  BrowserSurfaceLeaseManager,
  type BrowserSurfaceLeaseManagerOptions,
  DEFAULT_NEKO_PRIORITY_RANKS,
  type EnsureBrowserSurfaceRequest,
  type StopBrowserSurfaceRequest,
  // biome-ignore lint/correctness/noUnresolvedImports: workspace package subpath is available to the test runtime.
} from "@opendatalabs/remote-surface/leases";
import {
  createBrowserSurfaceReplacementLedger,
  type ReplacementReceipt,
} from "../runtime/browser-surface/replacement-receipt-ledger.ts";
import { createBrowserSurfaceManager } from "../runtime/browser-surface/run-coordinator.ts";
import { createTraceContext } from "../lib/spine.ts";
import type { BrowserSurfaceReadinessProbe } from "../runtime/browser-surface-readiness.ts";
import {
  __resetControllerInteractionStateForTests,
  type ConnectorPathResolver,
  createController,
} from "../runtime/controller.ts";
import type { RuntimeRunConnectorOptions, RuntimeRunConnectorResult } from "../runtime/index.ts";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { createHostBrowserSurfaceAllocator } from "../runtime/host-browser-surface-allocator.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import type {
  BrowserSurfaceLeaseStore,
  BrowserSurfaceWithPersistenceMetadata,
} from "../server/stores/browser-surface-lease-store.ts";
import { createSqliteBrowserSurfaceLeaseStore } from "../server/stores/browser-surface-lease-store.ts";
import { getDefaultBrowserSurfaceReplacementReceiptStore } from "../server/stores/browser-surface-replacement-ledger-store.ts";
import type { ActiveRunRecord, SchedulerStore } from "../server/stores/scheduler-store.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const TOP_REGEX_0 = /Connector already has an active run/;

const MANIFEST = {
  capabilities: {
    browser_surface: {
      profile_key: "managed-profile",
    },
  },
  connector_id: "managed",
  name: "Managed",
  streams: [],
  version: "1.0.0",
};

const OTHER_MANAGED_MANIFEST = {
  ...MANIFEST,
  capabilities: {
    browser_surface: {
      profile_key: "managed-profile",
    },
  },
  connector_id: "other-managed",
  name: "Other Managed",
};

const DISTINCT_PROFILE_MANIFEST = {
  ...OTHER_MANAGED_MANIFEST,
  capabilities: {
    browser_surface: {
      profile_key: "other-managed-profile",
    },
  },
};

// A minimal, production-shaped admission fixture. None of this file's
// `runNow` calls pass an explicit `connectorInstanceId`, and the fixtures/
// assertions throughout (profile-key scoping, `getActiveRun(connectorId)`
// lookups, durable-conflict rows keyed by the bare connector id) are written
// against this file's pre-existing single-account convention where the
// default connection's id IS the connector id -- i.e. no `:instanceId`
// suffix is added to the browser-surface profile key (see
// `runtime/browser-surface/profile-key.ts`: it only scopes the key when
// `connectorInstanceId !== connectorId`). Mirrors the same authority shape
// `admitOwnerRunConnection` enforces in production, without a real store.
function fakeAdmitRunConnection(): (input: {
  connectorId: string;
  connectorInstanceId: string | null;
  ownerSubjectId: string | null;
}) => Promise<{ connectorId: string; connectorInstanceId: string; ownerSubjectId: string }> {
  return ({ connectorId, connectorInstanceId, ownerSubjectId: requestedOwnerSubjectId }) => {
    const ownerSubjectId = requestedOwnerSubjectId || "owner_local";
    const exactId = connectorInstanceId ?? connectorId;
    return Promise.resolve({ connectorId, connectorInstanceId: exactId, ownerSubjectId });
  };
}

function tempDbPath(): string {
  return makeTemporaryDbPath("pdpp-controller-bsl-");
}

interface SchedulerStoreCalls {
  persistActiveRun: number;
}

function createSchedulerStore(
  calls: SchedulerStoreCalls,
  initialActiveRuns: readonly ActiveRunRecord[] = []
): SchedulerStore {
  const activeRuns = new Map(initialActiveRuns.map((record) => [record.run_id, record]));
  const store: SchedulerStore = {
    appendRunHistory: () => undefined,
    createSchedule: () => undefined,
    deleteActiveRun: (_connectorId, runId) => {
      activeRuns.delete(runId);
    },
    deleteSchedule: () => undefined,
    getActiveRun: (connectorInstanceId) => activeRuns.get(connectorInstanceId) ?? null,
    getLatestRunHistoryForConnection: () => null,
    getSchedule: () => null,
    listActiveRuns: () => [...activeRuns.values()],
    listLastRunTimes: () => [],
    listRunHistory: () => [],
    listSchedules: () => [],
    setScheduleEnabled: () => undefined,
    updateSchedule: () => undefined,
    upsertActiveRun: (record) => {
      calls.persistActiveRun += 1;
      activeRuns.set(record.run_id, record);
      return true;
    },
    upsertLastRunTime: () => undefined,
  };
  return store;
}

function createDurableConflictSchedulerStore(existingRow: ActiveRunRecord): SchedulerStore {
  return {
    appendRunHistory: () => undefined,
    createSchedule: () => undefined,
    deleteActiveRun: () => undefined,
    deleteSchedule: () => undefined,
    getActiveRun: () => (existingRow ? { ...existingRow } : null),
    getLatestRunHistoryForConnection: () => null,
    getSchedule: () => null,
    listActiveRuns: () => (existingRow ? [{ ...existingRow }] : []),
    listLastRunTimes: () => [],
    listRunHistory: () => [],
    listSchedules: () => [],
    setScheduleEnabled: () => undefined,
    updateSchedule: () => undefined,
    upsertActiveRun: () => false,
    upsertLastRunTime: () => undefined,
  };
}

function createMemoryBrowserSurfaceLeaseStore({
  surfaces = [],
  leases = [],
}: {
  surfaces?: BrowserSurfaceWithPersistenceMetadata[];
  leases?: BrowserSurfaceLease[];
} = {}): BrowserSurfaceLeaseStore & {
  surfaces: Map<string, BrowserSurfaceWithPersistenceMetadata>;
  leases: Map<string, BrowserSurfaceLease>;
} {
  const surfaceRows = new Map(surfaces.map((surface) => [surface.surface_id, surface]));
  const leaseRows = new Map(leases.map((lease) => [lease.lease_id, lease]));
  const terminalStatuses = new Set(["released", "expired", "deferred", "cancelled", "surface_failed"]);
  const store: BrowserSurfaceLeaseStore & {
    surfaces: Map<string, BrowserSurfaceWithPersistenceMetadata>;
    leases: Map<string, BrowserSurfaceLease>;
  } = {
    clearSurfaceActiveLease: (surfaceId) => {
      const surface = surfaceRows.get(surfaceId);
      if (!surface) {
        return Promise.resolve(null);
      }
      const updated: BrowserSurfaceWithPersistenceMetadata = { ...surface };
      surfaceRows.set(surfaceId, updated);
      return Promise.resolve(updated);
    },
    getLease: async (leaseId) => leaseRows.get(leaseId) ?? null,
    getSurface: async (surfaceId) => surfaceRows.get(surfaceId) ?? null,
    leases: leaseRows,
    listLeases: async () => [...leaseRows.values()],
    listNonTerminalLeases: async () => [...leaseRows.values()].filter((lease) => !terminalStatuses.has(lease.status)),
    listSurfaces: async () => [...surfaceRows.values()].sort((a, b) => a.surface_id.localeCompare(b.surface_id)),
    readForConnectionIdentities: async () => new Map(),
    repairStaleSurfaceActiveLeases: () => {
      for (const [surfaceId, surface] of surfaceRows) {
        const activeLeaseId = surface.active_lease_id;
        const activeLease = activeLeaseId ? leaseRows.get(activeLeaseId) : null;
        if (!activeLease || activeLease.surface_id !== surfaceId || terminalStatuses.has(activeLease.status)) {
          const updated: BrowserSurfaceWithPersistenceMetadata = { ...surface };
          surfaceRows.set(surfaceId, updated);
        }
      }
      return Promise.resolve();
    },
    surfaces: surfaceRows,
    updateBrowserGenerationHash: (surfaceId, browserGenerationHash) => {
      const surface = surfaceRows.get(surfaceId);
      if (surface) {
        surfaceRows.set(surfaceId, { ...surface, browser_generation_hash: browserGenerationHash });
      }
      return Promise.resolve();
    },
    updateLeaseTerminal: (leaseId, status, options = {}) => {
      const lease = leaseRows.get(leaseId);
      if (!lease) {
        return Promise.resolve(null);
      }
      const updated = {
        ...lease,
        status,
        ...(options.releasedAt ? { released_at: options.releasedAt } : {}),
        ...(options.waitReason ? { wait_reason: options.waitReason } : {}),
      };
      leaseRows.set(leaseId, updated);
      return Promise.resolve(updated);
    },
    upsertLease: (lease) => {
      leaseRows.set(lease.lease_id, lease);
      return Promise.resolve(lease);
    },
    upsertSurface: (surface) => {
      surfaceRows.set(surface.surface_id, surface);
      return Promise.resolve(surface);
    },
    withLeaseTransaction: async (fn) => fn(store),
    withPersistenceUnitOfWork: () => {
      throw new Error("withPersistenceUnitOfWork is not implemented in this controller test fake");
    },
  };
  return store;
}

interface CreateManagerOptions {
  initialLeases?: BrowserSurfaceLease[];
  initialSurfaces?: BrowserSurface[];
  leaseWaitTimeoutMs?: number;
  managedConnectors?: Set<string>;
  now?: () => Date;
  staticProfileKey?: string | undefined;
  surfaceCap?: number;
}

function createManager(options: CreateManagerOptions = {}): BrowserSurfaceLeaseManager {
  const {
    managedConnectors = new Set(["managed", "other-managed"]),
    surfaceCap = 1,
    leaseWaitTimeoutMs = 300_000,
    now = () => new Date("2026-05-12T12:00:00.000Z"),
  } = options;
  const staticProfileKey = Object.hasOwn(options, "staticProfileKey") ? options.staticProfileKey : "managed-profile";
  let leaseSeq = 0;
  let surfaceSeq = 0;
  let tokenSeq = 0;
  return new BrowserSurfaceLeaseManager({
    config: {
      managedConnectors,
      surfaceCap,
      ...(staticProfileKey === undefined ? {} : { staticProfileKey }),
      defaultPriorityClass: "background",
      idleTtlMs: 600_000,
      leaseWaitTimeoutMs,
      priorityRanks: DEFAULT_NEKO_PRIORITY_RANKS,
      staticCdpHttpUrl: "http://127.0.0.1:9222/json/version",
      staticStreamBaseUrl: "http://127.0.0.1:8080",
      surfaceMode: staticProfileKey ? "static" : "dynamic",
    },
    ...(options.initialLeases ? { initialLeases: options.initialLeases } : {}),
    ...(options.initialSurfaces ? { initialSurfaces: options.initialSurfaces } : {}),
    makeLeaseId: () => {
      leaseSeq += 1;
      return `lease_${leaseSeq}`;
    },
    makeSurfaceId: () => {
      surfaceSeq += 1;
      return `surface_${surfaceSeq}`;
    },
    nextFencingToken: () => {
      tokenSeq += 1;
      return tokenSeq;
    },
    now,
  });
}

function createDynamicManager(options: CreateManagerOptions = {}): BrowserSurfaceLeaseManager {
  return createManager({ ...options, staticProfileKey: undefined });
}

function createReadyAllocator({ withHostSurfaceIds = false }: { withHostSurfaceIds?: boolean } = {}): BrowserSurfaceAllocator & {
  ensureRequests: EnsureBrowserSurfaceRequest[];
  stopRequests: StopBrowserSurfaceRequest[];
} {
  const ensureRequests: EnsureBrowserSurfaceRequest[] = [];
  const stopRequests: StopBrowserSurfaceRequest[] = [];
  const surfaces = new Map<string, BrowserSurface>();
  return {
    ensureRequests,
    ensureSurface: (request) => {
      ensureRequests.push(request);
      const surface: BrowserSurface = {
        ...(withHostSurfaceIds ? { allocator_metadata: { host_surface_id: `host-${request.surfaceId}` } } : {}),
        backend: "neko",
        cdp_url: `http://127.0.0.1:9222/${request.surfaceId}`,
        connector_id: request.connectorId,
        created_at: "2026-05-12T12:00:00.000Z",
        health: "ready",
        last_used_at: "2026-05-12T12:00:00.000Z",
        profile_key: request.profileKey,
        stream_base_url: `http://127.0.0.1:8080/${request.surfaceId}`,
        surface_id: request.surfaceId,
      };
      surfaces.set(request.surfaceId, surface);
      return Promise.resolve(surface);
    },
    getSurfaceStatus: async (surfaceId) => surfaces.get(surfaceId) ?? null,
    listSurfaces: async () => [...surfaces.values()],
    stopRequests,
    stopSurface: (request) => {
      stopRequests.push(request);
      const surface = surfaces.get(request.surfaceId) ?? null;
      surfaces.delete(request.surfaceId);
      return Promise.resolve(surface);
    },
  };
}

function createFailingAllocator(): BrowserSurfaceAllocator {
  return {
    ensureSurface: () => Promise.reject(new Error("allocator failed")),
    getSurfaceStatus: async () => null,
    listSurfaces: async () => [],
    stopSurface: async () => null,
  };
}

function createStopFailingAllocator(): BrowserSurfaceAllocator & {
  ensureRequests: EnsureBrowserSurfaceRequest[];
  stopRequests: StopBrowserSurfaceRequest[];
} {
  const allocator = createReadyAllocator();
  return {
    ...allocator,
    stopSurface: (request) => {
      allocator.stopRequests.push(request);
      return Promise.reject(new Error("allocator stop failed"));
    },
  };
}

function createBlockedAllocator(): { allocator: BrowserSurfaceAllocator; unblock: () => void } {
  let unblock: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  return {
    allocator: {
      ensureSurface: async (request) => {
        await ready;
        return {
          backend: "neko",
          cdp_url: `http://127.0.0.1:9222/${request.surfaceId}`,
          connector_id: request.connectorId,
          created_at: "2026-05-12T12:00:00.000Z",
          health: "ready",
          last_used_at: "2026-05-12T12:00:00.000Z",
          profile_key: request.profileKey,
          stream_base_url: `http://127.0.0.1:8080/${request.surfaceId}`,
          surface_id: request.surfaceId,
        };
      },
      getSurfaceStatus: async (surfaceId) => ({
        backend: "neko",
        cdp_url: `http://127.0.0.1:9222/${surfaceId}`,
        connector_id: "managed",
        created_at: "2026-05-12T12:00:00.000Z",
        health: "ready",
        last_used_at: "2026-05-12T12:00:00.000Z",
        profile_key: "managed-profile",
        stream_base_url: `http://127.0.0.1:8080/${surfaceId}`,
        surface_id: surfaceId,
      }),
      listSurfaces: async () => [],
      stopSurface: async () => null,
    },
    unblock,
  };
}

interface SetupOptions {
  initialActiveRuns?: readonly ActiveRunRecord[];
  beforeBrowserSurfaceLeaseEnsure?: (args: {
    readonly priorityClass: string;
    readonly runId: string;
    readonly surfaceId: string;
  }) => Promise<void> | void;
  beforeBrowserSurfaceLeaseRelease?: (args: { readonly runId: string }) => Promise<void> | void;
  browserSurfaceAllocator?: BrowserSurfaceAllocator;
  browserSurfaceLeaseStore?: BrowserSurfaceLeaseStore;
  browserSurfaceReadinessProbe?: BrowserSurfaceReadinessProbe;
  browserSurfaceReadinessTimeoutMs?: number;
  browserSurfaceReclaimRetryAttempts?: number;
  browserSurfaceReclaimRetryDelayMs?: number;
  connectorPathResolver?: ConnectorPathResolver;
  describeBrowserSurfaceStartFailure?: (args: {
    readonly runId: string;
  }) => { readonly code: string; readonly message: string } | undefined;
  manager?: BrowserSurfaceLeaseManager;
  maxRunWallClockMs?: number;
  runConnectorImpl?: (
    opts: RuntimeRunConnectorOptions
  ) => RuntimeRunConnectorResult | Promise<RuntimeRunConnectorResult>;
}

interface RunCalls {
  clearNonce: number;
  persistActiveRun: number;
  registerNonce: number;
  runConnector: number;
  runConnectorOpts: RuntimeRunConnectorOptions[];
}

function setupIsolatedControllerDb(t: TestContext): void {
  closeDb();
  initDb(tempDbPath());
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
  });
}

function setup(
  t: TestContext,
  {
    beforeBrowserSurfaceLeaseEnsure,
    manager = createManager(),
    initialActiveRuns,
    browserSurfaceAllocator,
    browserSurfaceLeaseStore,
    browserSurfaceReadinessProbe,
    browserSurfaceReadinessTimeoutMs,
    browserSurfaceReclaimRetryAttempts,
    browserSurfaceReclaimRetryDelayMs = 0,
    beforeBrowserSurfaceLeaseRelease,
    describeBrowserSurfaceStartFailure,
    maxRunWallClockMs,
    runConnectorImpl,
    connectorPathResolver = () => "/tmp/connector.js",
  }: SetupOptions = {}
) {
  setupIsolatedControllerDb(t);
  // Keep the event loop alive for this test's duration. Several tests below
  // deliberately leave a lease/interaction promise pending while asserting
  // unrelated state (a pending assist, a queued lease, a sweep in flight),
  // racing it against an unref'd internal timer (e.g. the watchdog or a
  // sweep interval). Without a ref'd handle, Node's test runner can flag
  // that still-pending (but by-design) promise as abandoned before the
  // race actually resolves. Documented upstream pattern for this exact
  // interaction: nodejs/node#52025 / #51381. A 10ms tick, not a longer one:
  // this suite's own custom --test-reporter (an async generator consuming
  // the runner's event stream) adds enough latency that a slow-ticking
  // ref'd timer (tried at 1000ms first) doesn't keep the runner's liveness
  // check satisfied in time -- confirmed directly against
  // `node --test --test-reporter=<this repo's reporter>`.
  const keepAlive = setInterval(() => {}, 10);
  t.after(() => clearInterval(keepAlive));

  const calls: RunCalls = {
    clearNonce: 0,
    persistActiveRun: 0,
    registerNonce: 0,
    runConnector: 0,
    runConnectorOpts: [],
  };
  const schedulerStore = createSchedulerStore(calls, initialActiveRuns);
  const controller = createController({
    admitRunConnection: fakeAdmitRunConnection(),
    // Queued/deferred leases are promoted later without a live caller-supplied
    // `ownerSubjectId` (queueWaitingBrowserSurfaceLaunch only persists it when
    // the original runNow call set one explicitly, which this file's tests
    // never do). Promotion re-derives the owner via this hook -- mirror the
    // fixture's own default owner so promotion can proceed the same way
    // production's real resolver would for the single-account convention.
    resolveOwnerSubjectIdForConnectorInstance: async () => "owner_local",
    ...(browserSurfaceAllocator ? { browserSurfaceAllocator } : {}),
    ...(beforeBrowserSurfaceLeaseEnsure ? { beforeBrowserSurfaceLeaseEnsure } : {}),
    browserSurfaceLeaseManager: manager,
    ...(browserSurfaceLeaseStore ? { browserSurfaceLeaseStore } : {}),
    ...(browserSurfaceReadinessProbe ? { browserSurfaceReadinessProbe } : {}),
    ...(browserSurfaceReadinessTimeoutMs === undefined ? {} : { browserSurfaceReadinessTimeoutMs }),
    ...(beforeBrowserSurfaceLeaseRelease ? { beforeBrowserSurfaceLeaseRelease } : {}),
    ...(describeBrowserSurfaceStartFailure ? { describeBrowserSurfaceStartFailure } : {}),
    ...(browserSurfaceReclaimRetryAttempts === undefined ? {} : { browserSurfaceReclaimRetryAttempts }),
    browserSurfaceReclaimRetryDelayMs,
    connectorPathResolver,
    logger: { error: () => undefined, warn: () => undefined },
    ...(maxRunWallClockMs === undefined ? {} : { maxRunWallClockMs }),
    runConnectorImpl: async (opts) => {
      calls.runConnector += 1;
      calls.runConnectorOpts.push(opts);
      return runConnectorImpl
        ? await runConnectorImpl(opts)
        : { checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" };
    },
    schedulerStore,
    streamingTargetNonceHooks: {
      clearNonce: () => {
        calls.clearNonce += 1;
      },
      registerNonce: () => {
        calls.registerNonce += 1;
      },
    },
  });
  return { calls, controller, manager, schedulerStore };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    // biome-ignore lint/performance/noAwaitInLoops: polling must be sequential until the predicate flips.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

interface EventTypeRow {
  event_type: string;
}

function listRunEventTypes(runId: string): string[] {
  return (
    getDb()
      .prepare("SELECT event_type FROM spine_events WHERE run_id = ? ORDER BY event_seq")
      .all(runId) as EventTypeRow[]
  ).map((row) => row.event_type);
}

interface RunEventDbRow {
  data_json: string | null;
  event_type: string;
  status: string | null;
}

interface RunEventRow {
  data: Record<string, unknown> | null;
  event_type: string;
  status: string | null;
}

function listRunEvents(runId: string): RunEventRow[] {
  return (
    getDb()
      .prepare("SELECT event_type, status, data_json FROM spine_events WHERE run_id = ? ORDER BY event_seq")
      .all(runId) as RunEventDbRow[]
  ).map((row) => ({
    data: row.data_json ? (JSON.parse(row.data_json) as Record<string, unknown>) : null,
    event_type: row.event_type,
    status: row.status,
  }));
}

test("managed free surface leases and spawns with browser-surface env", async (t) => {
  const { calls, controller, manager } = setup(t);

  const result = await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_free",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(result.run_id, "run_free");
  assert.equal(result.status, "started");
  assert.equal(calls.persistActiveRun, 1);
  assert.equal(calls.registerNonce, 1);
  assert.equal(calls.runConnector, 1);
  const [firstOpts] = calls.runConnectorOpts;
  assert.ok(firstOpts);
  assert.equal(firstOpts.browserSurfaceEnv?.PDPP_BROWSER_SURFACE_REQUIRED, "neko");
  assert.equal(firstOpts.browserSurfaceEnv?.PDPP_BROWSER_SURFACE_LEASE_ID, "lease_1");
  assert.equal(firstOpts.browserSurfaceEnv?.PDPP_BROWSER_SURFACE_PROFILE_KEY, "managed-profile");
  assert.equal(manager.getLease("lease_1")?.status, "released");
});

test("host endpoint failure fails controller admission before connector spawn", async (t) => {
  const hostMethods: string[] = [];
  const hostFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    hostMethods.push(init?.method ?? "GET");
    if (init?.method === "DELETE") {
      return { json: async () => ({}), ok: true, status: 204 } as Response;
    }
    // The host names the failure, so the run fails now with our wording. The code does not say that nothing
    // was created, so the run is released by its id afterwards.
    return {
      json: async () => ({ error: "browser_profile_in_use" }),
      ok: false,
      status: 409,
    } as Response;
  }) as typeof fetch;
  const hostAllocator = createHostBrowserSurfaceAllocator({
    endpoint: "http://127.0.0.1:9916/agent",
    fetchImpl: hostFetch,
    headless: false,
    token: "shared-secret",
  });
  const { calls, controller, manager } = setup(t, {
    beforeBrowserSurfaceLeaseEnsure: (binding) => hostAllocator.bindRunToSurface(binding),
    browserSurfaceAllocator: hostAllocator,
    manager: createDynamicManager(),
  });

  const result = await controller.runNow("managed", {
    manifest: MANIFEST,
    connectorInstanceId: "cin_managed",
    ownerToken: "owner-token",
    runId: "run_host_down",
  });

  assert.equal(result.status, "surface_failed");
  assert.equal(calls.runConnector, 0);
  assert.deepEqual(hostMethods, ["POST", "DELETE"]);
  assert.equal(manager.getLease("lease_1")?.wait_reason, "surface_start_failed");
});

test("host endpoint 500 with a structured sandbox-unavailable body surfaces browser_surface_failure on the RunNowResult", async (t) => {
  const hostMethods: string[] = [];
  const hostFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    hostMethods.push(init?.method ?? "GET");
    if (init?.method === "DELETE") {
      return { json: async () => ({}), ok: true, status: 204 } as Response;
    }
    return {
      json: async () => ({
        error: "browser_sandbox_unavailable",
        message:
          "This Linux distribution blocks the bundled browser's sandbox. Install Google Chrome or Chromium from a .deb package.",
      }),
      ok: false,
      status: 500,
    } as Response;
  }) as typeof fetch;
  const hostAllocator = createHostBrowserSurfaceAllocator({
    endpoint: "http://127.0.0.1:9916/agent",
    fetchImpl: hostFetch,
    headless: false,
    token: "shared-secret",
  });
  const { calls, controller, manager } = setup(t, {
    beforeBrowserSurfaceLeaseEnsure: (binding) => hostAllocator.bindRunToSurface(binding),
    browserSurfaceAllocator: hostAllocator,
    describeBrowserSurfaceStartFailure: (args) => hostAllocator.lastStartFailure(args.runId),
    manager: createDynamicManager(),
  });

  const result = await controller.runNow("managed", {
    manifest: MANIFEST,
    connectorInstanceId: "cin_managed",
    ownerToken: "owner-token",
    runId: "run_host_sandbox_unavailable",
  });

  assert.equal(result.status, "surface_failed");
  assert.equal(calls.runConnector, 0);
  assert.deepEqual(hostMethods, ["POST", "DELETE"]);
  assert.equal(manager.getLease("lease_1")?.wait_reason, "surface_start_failed");
  assert.equal(result.browser_surface_failure?.code, "browser_sandbox_unavailable");
  assert.match(
    result.browser_surface_failure?.message ?? "",
    /This Linux distribution blocks the bundled browser's sandbox/
  );
});

test("background priority reaches the host preflight; legacy host never receives a start", { timeout: 30_000 }, async (t) => {
  const methods:string[]=[];
  const hostAllocator=createHostBrowserSurfaceAllocator({
    endpoint:"http://127.0.0.1:9916/agent",headless:false,token:"shared-secret",
    fetchImpl:(async (_input,init)=>{
      methods.push(init?.method??"");
      return init?.method==="GET"? new Response(null,{status:404}) : new Response(null,{status:204});
    }) as typeof fetch,
  });
  const { calls,controller,manager }=setup(t,{
    beforeBrowserSurfaceLeaseEnsure:binding=>hostAllocator.bindRunToSurface({...binding,privateDisplay:binding.priorityClass==="background"}),
    browserSurfaceAllocator:hostAllocator,
    describeBrowserSurfaceStartFailure:args=>hostAllocator.lastStartFailure(args.runId),
    manager:createDynamicManager(),
  });
  const result=await controller.runNow("managed",{
    manifest:MANIFEST,connectorInstanceId:"cin_managed",ownerToken:"owner-token",
    runId:"run_background_private",priorityClass:"background",
  });
  assert.equal(result.status,"surface_failed");
  assert.equal(calls.runConnector,0);
  assert.equal(manager.getLease("lease_1")?.priority_class,"background");
  assert.equal(result.browser_surface_failure?.code,"private_display_unavailable");
  assert.match(result.browser_surface_failure?.message??"",/Install Xvfb/);
  assert.deepEqual(getDb().prepare("SELECT status, terminal_reason FROM run_history WHERE run_id = ?").all("run_background_private"),
    [{ status: "surface_failed", terminal_reason: "private_display_unavailable" }]);
  assert.equal(methods[0],"GET");
  assert.ok(!methods.includes("POST"));
});

test("a sandbox failure whose cleanup also failed leaves no child of the run on the host", async (t) => {
  // The host keeps a child of the run when it cannot terminate a browser that failed to start, and still
  // answers the sandbox code. Only a release of the run clears it.
  const outstanding = new Set<string>();
  const hostFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      outstanding.delete(decodeURIComponent(String(input).slice(String(input).lastIndexOf("/") + 1)));
      return { json: async () => ({}), ok: true, status: 204 } as Response;
    }
    outstanding.add((JSON.parse(String(init?.body)) as { run_id: string }).run_id);
    return { json: async () => ({ error: "browser_sandbox_unavailable" }), ok: false, status: 500 } as Response;
  }) as typeof fetch;
  const hostAllocator = createHostBrowserSurfaceAllocator({
    endpoint: "http://127.0.0.1:9916/agent",
    fetchImpl: hostFetch,
    headless: false,
    token: "shared-secret",
  });
  const { calls, controller } = setup(t, {
    beforeBrowserSurfaceLeaseEnsure: (binding) => hostAllocator.bindRunToSurface(binding),
    browserSurfaceAllocator: hostAllocator,
    describeBrowserSurfaceStartFailure: (args) => hostAllocator.lastStartFailure(args.runId),
    manager: createDynamicManager(),
  });

  const result = await controller.runNow("managed", {
    manifest: MANIFEST,
    connectorInstanceId: "cin_managed",
    ownerToken: "owner-token",
    runId: "run_host_cleanup_failed",
  });

  assert.equal(result.status, "surface_failed");
  assert.equal(calls.runConnector, 0);
  assert.equal(result.browser_surface_failure?.code, "browser_sandbox_unavailable");
  assert.equal(outstanding.size, 0, "the failed run released the child the host kept");
});

test("a host start that fails after an unanswered lease POST is released by its run id", async (t) => {
  const hostRequests: [string, string][] = [];
  const hostFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    hostRequests.push([method, String(input)]);
    if (hostRequests.length === 1) {
      // No answer: the runtime gives up on the POST while the host may still be starting.
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    if (method === "POST") {
      // The host's own refusal: the first start still holds this connection's profile.
      return {
        json: async () => ({ error: "browser_profile_in_use" }),
        ok: false,
        status: 409,
      } as Response;
    }
    return { json: async () => ({}), ok: true, status: 204 } as Response;
  }) as typeof fetch;
  const hostAllocator = createHostBrowserSurfaceAllocator({
    endpoint: "http://127.0.0.1:9916/agent",
    fetchImpl: hostFetch,
    headless: false,
    requestTimeoutMs: 1,
    token: "shared-secret",
  });
  const { calls, controller } = setup(t, {
    beforeBrowserSurfaceLeaseEnsure: (binding) => hostAllocator.bindRunToSurface(binding),
    browserSurfaceAllocator: hostAllocator,
    manager: createDynamicManager(),
  });

  const result = await controller.runNow("managed", {
    manifest: MANIFEST,
    connectorInstanceId: "cin_managed",
    ownerToken: "owner-token",
    runId: "run_host_unanswered",
  });

  assert.equal(result.status, "surface_failed");
  assert.equal(calls.runConnector, 0);
  // The second POST asks about the same run; the failed start is then released by that run id.
  assert.deepEqual(hostRequests, [
    ["POST", "http://127.0.0.1:9916/agent/browser-surface/leases"],
    ["POST", "http://127.0.0.1:9916/agent/browser-surface/leases"],
    ["DELETE", "http://127.0.0.1:9916/agent/browser-surface/runs/run_host_unanswered"],
  ]);
});

test("host lease CDP URL reaches readiness and release uses the owning run identity", async (t) => {
  const hostRequests: { method: string; url: string }[] = [];
  const hostBodies: unknown[] = [];
  const hostFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    hostRequests.push({ method, url });
    if (typeof init?.body === "string") {
      hostBodies.push(JSON.parse(init.body));
    }
    if (method === "POST") {
      return {
        json: async () => ({ cdp_url: "http://127.0.0.1:9222/host-cdp", surface_id: "host-surface-8" }),
        ok: true,
        status: 200,
      } as Response;
    }
    return { json: async () => ({}), ok: true, status: 204 } as Response;
  }) as typeof fetch;
  const hostAllocator = createHostBrowserSurfaceAllocator({
    endpoint: "http://127.0.0.1:9916/agent",
    fetchImpl: hostFetch,
    headless: false,
    token: "shared-secret",
  });
  let probedCdpUrl: string | undefined;
  const { calls, controller } = setup(t, {
    beforeBrowserSurfaceLeaseEnsure: (binding) => hostAllocator.bindRunToSurface(binding),
    beforeBrowserSurfaceLeaseRelease: (binding) => hostAllocator.releaseRun(binding.runId),
    browserSurfaceAllocator: hostAllocator,
    browserSurfaceReadinessProbe: {
      probe: async (surface) => {
        probedCdpUrl = surface.cdp_url;
        return { ok: true, pageTargetCount: 1 };
      },
    },
    manager: createDynamicManager(),
  });

  const result = await controller.runNow("managed", {
    manifest: MANIFEST,
    connectorInstanceId: "cin_managed",
    ownerToken: "owner-token",
    runId: "run_host_ready",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(result.status, "started");
  assert.equal(probedCdpUrl, "http://127.0.0.1:9222/host-cdp");
  assert.equal(calls.runConnectorOpts[0]?.browserSurfaceEnv?.PDPP_BROWSER_SURFACE_REMOTE_CDP_URL, probedCdpUrl);
  assert.deepEqual(
    hostRequests.map(({ method, url }) => [method, url]),
    [
      ["POST", "http://127.0.0.1:9916/agent/browser-surface/leases"],
      ["DELETE", "http://127.0.0.1:9916/agent/browser-surface/runs/run_host_ready"],
    ]
  );
  // The host keys the browser profile by this connection, never by connector alone.
  assert.equal((hostBodies[0] as { connection_id?: string }).connection_id, "cin_managed");
});

test("a background sync never takes over a window that the host did not confirm closing", async (t) => {
  const requests: string[] = [];
  let hostCloses = false;
  const answer = (status: number, body: unknown = {}) =>
    ({ json: async () => body, ok: status < 400, status }) as unknown as Response;
  const hostFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (method === "GET") {
      return answer(200, { private_display: true, protocol_version: 1 });
    }
    if (method === "DELETE") {
      requests.push(`close ${String(input).split("/").at(-1)} ${hostCloses}`);
      return answer(hostCloses ? 204 : 500);
    }
    requests.push(`open ${body.run_id} ${body.private_display === true ? "private" : "visible"}`);
    return answer(200, { cdp_url: `http://127.0.0.1:9222/${body.run_id}`, surface_id: `host_${body.run_id}` });
  }) as typeof fetch;
  const hostAllocator = createHostBrowserSurfaceAllocator({
    endpoint: "http://127.0.0.1:9916/agent",
    fetchImpl: hostFetch,
    headless: false,
    token: "shared-secret",
  });
  const { calls, controller } = setup(t, {
    beforeBrowserSurfaceLeaseEnsure: (binding) =>
      hostAllocator.bindRunToSurface({ ...binding, privateDisplay: binding.priorityClass === "background" }),
    beforeBrowserSurfaceLeaseRelease: (binding) => hostAllocator.releaseRun(binding.runId),
    browserSurfaceAllocator: hostAllocator,
    // The window is still open, so it answers.
    browserSurfaceReadinessProbe: { probe: async () => ({ ok: true, pageTargetCount: 1 }) },
    manager: createDynamicManager(),
  });
  const sync = async (runId: string, priorityClass: "background" | "interactive") => {
    const result = await controller.runNow("managed", {
      connectorInstanceId: "cin_managed",
      manifest: MANIFEST,
      ownerToken: "owner-token",
      priorityClass,
      runId,
    });
    await controller.drainActiveRuns(1000);
    return result.status;
  };

  assert.equal(await sync("run_person", "interactive"), "started");
  hostCloses = true;
  assert.equal(await sync("run_background", "background"), "started");

  const opened = requests.indexOf("open run_background private");
  assert.ok(opened > requests.indexOf("close run_person true"), requests.join(", "));
  assert.ok(requests.includes("close run_person true"), requests.join(", "));
  assert.equal(
    calls.runConnectorOpts[1]?.browserSurfaceEnv?.PDPP_BROWSER_SURFACE_REMOTE_CDP_URL,
    "http://127.0.0.1:9222/run_background"
  );
});

test("watchdog cleanup keeps a managed lease unavailable until the presentation terminalizer settles", async (t) => {
  let releasePresentation: () => void = () => undefined;
  let terminalizerStarted = false;
  const presentationBarrier = new Promise<void>((resolve) => {
    releasePresentation = resolve;
  });
  const { controller, manager } = setup(t, {
    beforeBrowserSurfaceLeaseRelease: async () => {
      terminalizerStarted = true;
      await presentationBarrier;
    },
    browserSurfaceAllocator: createReadyAllocator(),
    manager: createDynamicManager(),
    maxRunWallClockMs: 10,
    runConnectorImpl: () => new Promise(() => undefined),
  });

  await controller.runNow("managed", { manifest: MANIFEST, ownerToken: "owner-token", runId: "run_watchdog_restore" });
  await waitFor(() => terminalizerStarted, "watchdog cleanup should enter the presentation terminalizer");
  assert.equal(manager.getLease("lease_1")?.status, "leased");

  releasePresentation();
  await waitFor(
    () => manager.getLease("lease_1")?.status === "released",
    "lease releases after presentation terminalizer"
  );
});

test("ordinary connector completion keeps a managed lease unavailable until the presentation terminalizer settles", async (t) => {
  let releasePresentation: () => void = () => undefined;
  let terminalizerStarted = false;
  const presentationBarrier = new Promise<void>((resolve) => {
    releasePresentation = resolve;
  });
  const { controller, manager } = setup(t, {
    beforeBrowserSurfaceLeaseRelease: async () => {
      terminalizerStarted = true;
      await presentationBarrier;
    },
    browserSurfaceAllocator: createReadyAllocator(),
    manager: createDynamicManager(),
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_completion_restore",
  });
  await waitFor(() => terminalizerStarted, "ordinary completion should enter the presentation terminalizer");
  assert.equal(manager.getLease("lease_1")?.status, "leased");

  releasePresentation();
  await waitFor(
    () => manager.getLease("lease_1")?.status === "released",
    "lease releases after ordinary completion terminalizer"
  );
});

test("drain waits for persisted managed lease release after connector completion", async (t) => {
  let releasePresentation: () => void = () => undefined;
  let enterTerminalizer: () => void = () => undefined;
  const presentationBarrier = new Promise<void>((resolve) => {
    releasePresentation = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enterTerminalizer = resolve;
  });
  const browserSurfaceLeaseStore = createMemoryBrowserSurfaceLeaseStore();
  const { controller } = setup(t, {
    beforeBrowserSurfaceLeaseRelease: async () => {
      enterTerminalizer();
      await presentationBarrier;
    },
    browserSurfaceAllocator: createReadyAllocator(),
    browserSurfaceLeaseStore,
    manager: createDynamicManager(),
  });

  try {
    await controller.runNow("managed", {
      manifest: MANIFEST,
      ownerToken: "owner-token",
      runId: "run_drain_persisted_release",
    });
    await entered;
    assert.equal((await browserSurfaceLeaseStore.getLease("lease_1"))?.status, "leased");

    const heldDrain = await controller.drainActiveRuns(200);
    assert.equal(heldDrain.timedOut, 1);
    assert.equal((await browserSurfaceLeaseStore.getLease("lease_1"))?.status, "leased");

    releasePresentation();
    const releasedDrain = await controller.drainActiveRuns(5000);
    assert.equal(releasedDrain.timedOut, 0);
    assert.equal((await browserSurfaceLeaseStore.getLease("lease_1"))?.status, "released");
  } finally {
    releasePresentation();
    await controller.drainActiveRuns(5000);
  }
});

test("ordinary connector failure keeps a managed lease unavailable until the presentation terminalizer settles", async (t) => {
  let releasePresentation: () => void = () => undefined;
  let terminalizerStarted = false;
  const presentationBarrier = new Promise<void>((resolve) => {
    releasePresentation = resolve;
  });
  const { controller, manager } = setup(t, {
    beforeBrowserSurfaceLeaseRelease: async () => {
      terminalizerStarted = true;
      await presentationBarrier;
    },
    browserSurfaceAllocator: createReadyAllocator(),
    manager: createDynamicManager(),
    runConnectorImpl: () => Promise.reject(new Error("connector child exited")),
  });

  await controller.runNow("managed", { manifest: MANIFEST, ownerToken: "owner-token", runId: "run_failure_restore" });
  await waitFor(() => terminalizerStarted, "ordinary child failure should enter the presentation terminalizer");
  assert.equal(manager.getLease("lease_1")?.status, "leased");

  releasePresentation();
  await waitFor(
    () => manager.getLease("lease_1")?.status === "released",
    "lease releases after ordinary failure terminalizer"
  );
});

test("durable active-run row blocks managed manual and recovery admission before browser-surface acquisition", async (t) => {
  setupIsolatedControllerDb(t);

  const allocator = createReadyAllocator();
  const manager = createManager();
  const durableRow: ActiveRunRecord = {
    connector_id: "managed",
    connector_instance_id: "managed",
    run_generation: 1,
    run_id: "run_existing_conflict",
    scenario_id: "scn_existing_conflict",
    started_at: "2026-05-12T12:00:00.000Z",
    trace_id: "trc_existing_conflict",
  };
  let runConnectorCalled = false;
  const controller = createController({
    admitRunConnection: fakeAdmitRunConnection(),
    browserSurfaceAllocator: allocator,
    browserSurfaceLeaseManager: manager,
    connectorPathResolver: () => "/tmp/connector.js",
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: () => {
      runConnectorCalled = true;
      return Promise.resolve({ records_emitted: 0, status: "succeeded" });
    },
    schedulerStore: createDurableConflictSchedulerStore(durableRow),
  });

  await assert.rejects(
    () =>
      controller.runNow("managed", {
        manifest: MANIFEST,
        ownerToken: "owner-token",
        runId: "run_manual_conflict",
        triggerKind: "manual",
      }),
    (err) =>
      (err as { code?: string; runId?: string }).code === "run_already_active" &&
      (err as { code?: string; runId?: string }).runId === "run_existing_conflict"
  );

  await assert.rejects(
    () =>
      controller.runNow("managed", {
        manifest: MANIFEST,
        ownerToken: "owner-token",
        recoveryContinuationDepth: 1,
        recoveryOnly: true,
        runId: "run_recovery_conflict",
        triggerKind: "manual",
      }),
    (err) =>
      (err as { code?: string; runId?: string }).code === "run_already_active" &&
      (err as { code?: string; runId?: string }).runId === "run_existing_conflict"
  );

  assert.equal(runConnectorCalled, false, "durable conflict must block connector launch");
  assert.equal(allocator.ensureRequests.length, 0, "durable conflict must block browser-surface acquisition");
  assert.equal(manager.listLeases().length, 0, "durable conflict must not create a lease");
});

test("canonical-url configured managed connector leases short-id run", async (t) => {
  const manager = createManager({
    managedConnectors: new Set(["https://registry.pdpp.dev/connectors/chatgpt", "chatgpt"]),
    staticProfileKey: "chatgpt",
  });
  const { calls, controller, manager: leases } = setup(t, { manager });
  const manifest = {
    ...MANIFEST,
    capabilities: {},
    connector_id: "chatgpt",
    name: "ChatGPT",
  };

  const result = await controller.runNow("chatgpt", {
    manifest,
    ownerToken: "owner-token",
    runId: "run_canonical_url_short_id",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(result.status, "started");
  assert.equal(calls.runConnector, 1);
  const [firstOpts] = calls.runConnectorOpts;
  assert.ok(firstOpts);
  assert.equal(firstOpts.browserSurfaceEnv?.PDPP_BROWSER_SURFACE_REQUIRED, "neko");
  assert.equal(firstOpts.browserSurfaceEnv?.PDPP_BROWSER_SURFACE_PROFILE_KEY, "chatgpt");
  assert.equal(leases.getLease("lease_1")?.connector_id, "chatgpt");
  assert.ok(listRunEventTypes("run_canonical_url_short_id").includes("run.browser_surface_requested"));
});

test("managed run emits browser-surface requested before starting before leased", async (t) => {
  const { controller } = setup(t);

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_starting_event",
  });
  await controller.drainActiveRuns(1000);
  await waitFor(
    () => listRunEventTypes("run_starting_event").includes("run.browser_surface_leased"),
    "browser-surface leased event should be emitted"
  );

  const eventTypes = listRunEventTypes("run_starting_event");
  assert.ok(eventTypes.includes("run.browser_surface_requested"));
  assert.ok(eventTypes.includes("run.browser_surface_starting"));
  assert.ok(
    eventTypes.indexOf("run.browser_surface_requested") < eventTypes.indexOf("run.browser_surface_starting"),
    "requested event should precede starting event"
  );
  assert.ok(
    eventTypes.indexOf("run.browser_surface_starting") < eventTypes.indexOf("run.browser_surface_leased"),
    "starting event should precede leased event"
  );
  if (eventTypes.includes("run.started")) {
    assert.ok(
      eventTypes.indexOf("run.browser_surface_leased") < eventTypes.indexOf("run.started"),
      "leased event should precede run.started"
    );
  }
});

test("dynamic starting surface does not spawn connector or emit run.started before readiness", async (t) => {
  const manager = createDynamicManager();
  const blocked = createBlockedAllocator();
  const { calls, controller, schedulerStore } = setup(t, {
    browserSurfaceAllocator: blocked.allocator,
    manager,
  });

  const runPromise = controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_dynamic_blocked",
  });
  await waitFor(
    () => listRunEventTypes("run_dynamic_blocked").includes("run.browser_surface_starting"),
    "dynamic run should emit starting before waiting for readiness"
  );

  assert.equal(calls.runConnector, 0);
  assert.equal(calls.persistActiveRun, 1);
  assert.equal((await schedulerStore.listActiveRuns()).length, 1);
  assert.equal(listRunEventTypes("run_dynamic_blocked").includes("run.started"), false);
  assert.equal(listRunEventTypes("run_dynamic_blocked").includes("run.browser_surface_leased"), false);

  blocked.unblock();
  const result = await runPromise;
  await controller.drainActiveRuns(1000);

  assert.equal(result.status, "started");
  assert.equal(calls.runConnector, 1);
  assert.ok(listRunEventTypes("run_dynamic_blocked").includes("run.browser_surface_leased"));
  assert.equal((await schedulerStore.listActiveRuns()).length, 0);
});

test("dynamic immediate-ready allocator leases then starts connector", async (t) => {
  const { calls, controller, manager } = setup(t, {
    browserSurfaceAllocator: createReadyAllocator(),
    manager: createDynamicManager(),
  });

  const result = await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_dynamic_ready",
  });
  await controller.drainActiveRuns(1000);

  const eventTypes = listRunEventTypes("run_dynamic_ready");
  assert.equal(result.status, "started");
  assert.equal(calls.runConnector, 1);
  assert.equal(manager.getLease("lease_1")?.status, "released");
  assert.ok(
    eventTypes.indexOf("run.browser_surface_leased") < eventTypes.indexOf("run.started") ||
      !eventTypes.includes("run.started")
  );
});

test("dynamic managed runs with distinct profile keys allocate separate ready surfaces", async (t) => {
  let releaseFirst: () => void = () => undefined;
  const allocator = createReadyAllocator();
  const manager = createDynamicManager({ surfaceCap: 2 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_distinct_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { calls, controller } = setup(t, { browserSurfaceAllocator: allocator, manager, runConnectorImpl });

  const first = await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_distinct_first",
  });
  const second = await controller.runNow("other-managed", {
    manifest: DISTINCT_PROFILE_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_distinct_second",
  });
  await waitFor(() => calls.runConnector === 2, "both distinct-profile dynamic runs should spawn under cap 2");

  assert.equal(first.status, "started");
  assert.equal(second.status, "started");
  assert.deepEqual(
    allocator.ensureRequests.map((request) => request.profileKey),
    ["managed-profile", "other-managed-profile"]
  );
  assert.equal(new Set(allocator.ensureRequests.map((request) => request.surfaceId)).size, 2);
  const firstEnv = calls.runConnectorOpts[0]?.browserSurfaceEnv;
  const secondEnv = calls.runConnectorOpts[1]?.browserSurfaceEnv;
  assert.ok(firstEnv);
  assert.ok(secondEnv);
  assert.notEqual(firstEnv.PDPP_BROWSER_SURFACE_ID, secondEnv.PDPP_BROWSER_SURFACE_ID);
  assert.deepEqual(
    calls.runConnectorOpts.map((opts) => opts.browserSurfaceEnv?.PDPP_BROWSER_SURFACE_PROFILE_KEY),
    ["managed-profile", "other-managed-profile"]
  );

  releaseFirst();
  await controller.drainActiveRuns(1000);
  assert.equal(manager.getLease("lease_1")?.status, "released");
  assert.equal(manager.getLease("lease_2")?.status, "released");
});

test("dynamic capacity pressure stops an idle surface only while the host lease it was read with still holds it", async (t) => {
  const allocator = createReadyAllocator({ withHostSurfaceIds: true });
  const { controller } = setup(t, {
    browserSurfaceAllocator: allocator,
    browserSurfaceLeaseStore: createMemoryBrowserSurfaceLeaseStore(),
    manager: createDynamicManager({ surfaceCap: 1 }),
  });

  await controller.runNow("managed", { manifest: MANIFEST, ownerToken: "owner-token", runId: "run_owner_first" });
  await controller.drainActiveRuns(1000);
  await controller.runNow("other-managed", {
    manifest: DISTINCT_PROFILE_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_owner_second",
  });
  await controller.drainActiveRuns(1000);

  assert.deepEqual(allocator.stopRequests, [
    { expectedHostSurfaceId: "host-surface_1", reason: "capacity_pressure", surfaceId: "surface_1" },
  ]);
});

test("dynamic capacity pressure stops incompatible idle surface and starts distinct-profile run", async (t) => {
  const allocator = createReadyAllocator();
  const browserSurfaceLeaseStore = createMemoryBrowserSurfaceLeaseStore();
  const { calls, controller, manager } = setup(t, {
    browserSurfaceAllocator: allocator,
    browserSurfaceLeaseStore,
    manager: createDynamicManager({ surfaceCap: 1 }),
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_pressure_first",
  });
  await controller.drainActiveRuns(1000);

  const result = await controller.runNow("other-managed", {
    manifest: DISTINCT_PROFILE_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_pressure_second",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(result.status, "started");
  assert.deepEqual(
    allocator.stopRequests.map((request) => request.reason),
    ["capacity_pressure"]
  );
  assert.deepEqual(
    allocator.stopRequests.map((request) => request.surfaceId),
    ["surface_1"]
  );
  assert.deepEqual(
    allocator.ensureRequests.map((request) => request.profileKey),
    ["managed-profile", "other-managed-profile"]
  );
  assert.equal(calls.runConnector, 2);
  assert.equal(manager.getSurface("surface_1")?.health, "stopping");
  assert.equal(manager.getLease("lease_2")?.status, "released");
  assert.equal((await browserSurfaceLeaseStore.getSurface("surface_1"))?.health, "stopping");
  assert.ok(listRunEventTypes("run_pressure_second").includes("run.browser_surface_starting"));
  assert.ok(listRunEventTypes("run_pressure_second").includes("run.browser_surface_leased"));
});

test("dynamic capacity-pressure stop failure retries a bounded number of times, then leaves distinct-profile run queued", async (t) => {
  const allocator = createStopFailingAllocator();
  const { calls, controller, manager } = setup(t, {
    browserSurfaceAllocator: allocator,
    browserSurfaceReclaimRetryAttempts: 3,
    browserSurfaceReclaimRetryDelayMs: 0,
    manager: createDynamicManager({ surfaceCap: 1 }),
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_stop_failure_first",
  });
  await controller.drainActiveRuns(1000);

  const queued = await controller.runNow("other-managed", {
    manifest: DISTINCT_PROFILE_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_stop_failure_second",
  });

  assert.equal(queued.status, "waiting_for_browser_surface");
  assert.equal(queued.browser_surface?.browser_surface_wait_reason, "capacity_full");
  // Every attempt in the allocator's stop call failed, so the bounded retry
  // exhausts all 3 configured attempts before giving up — a single transient
  // failure alone (the 2026-07-10 incident) must not be the end of the story.
  assert.deepEqual(
    allocator.stopRequests.map((request) => request.reason),
    ["capacity_pressure", "capacity_pressure", "capacity_pressure"]
  );
  assert.equal(allocator.ensureRequests.length, 1);
  assert.equal(calls.runConnector, 1);
  assert.equal(manager.getSurface("surface_1")?.health, "ready");
  assert.equal(manager.getLease("lease_2")?.status, "waiting_for_browser_surface");
  assert.equal(controller.getActiveRun("other-managed"), null);
  assert.equal(listRunEventTypes("run_stop_failure_second").includes("run.started"), false);
  // Two retries were attempted (attempts 2 and 3), each observable as a
  // distinct reclaim-retry event before the reclaim was ultimately abandoned.
  assert.equal(
    listRunEventTypes("run_stop_failure_second").filter((type) => type === "run.browser_surface_reclaim_retry").length,
    2
  );
});

test("dynamic capacity-pressure stop failure recovers on retry and promotes the queued run", async (t) => {
  const allocator = createStopFailingAllocator();
  let attempts = 0;
  const originalStopSurface = allocator.stopSurface.bind(allocator);
  allocator.stopSurface = (request: StopBrowserSurfaceRequest) => {
    attempts += 1;
    if (attempts < 2) {
      return originalStopSurface(request);
    }
    allocator.stopRequests.push(request);
    return Promise.resolve({
      backend: "neko",
      cdp_url: `http://127.0.0.1:9222/${request.surfaceId}`,
      connector_id: "managed",
      created_at: "2026-05-12T12:00:00.000Z",
      health: "stopping",
      last_used_at: "2026-05-12T12:00:00.000Z",
      profile_key: "managed-profile",
      stream_base_url: `http://127.0.0.1:8080/${request.surfaceId}`,
      surface_id: request.surfaceId,
    });
  };
  const { calls, controller, manager } = setup(t, {
    browserSurfaceAllocator: allocator,
    browserSurfaceReclaimRetryAttempts: 3,
    browserSurfaceReclaimRetryDelayMs: 0,
    manager: createDynamicManager({ surfaceCap: 1 }),
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_stop_recovery_first",
  });
  await controller.drainActiveRuns(1000);

  await controller.runNow("other-managed", {
    manifest: DISTINCT_PROFILE_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_stop_recovery_second",
  });

  // First attempt failed, second attempt (the retry) succeeded: the reclaim
  // completed and the queued lease promoted within the same acquire call —
  // no owner intervention, no separate sweep tick needed for this case.
  assert.equal(attempts, 2);
  assert.equal(calls.runConnector, 2);
  assert.equal(manager.getLease("lease_2")?.status, "leased");
  assert.equal(
    listRunEventTypes("run_stop_recovery_second").filter((type) => type === "run.browser_surface_reclaim_retry").length,
    1
  );
});

test("dynamic cap queues distinct-profile managed run, then promotes after incompatible idle cleanup", async (t) => {
  let releaseFirst: () => void = () => undefined;
  let now = new Date("2026-05-12T12:00:00.000Z");
  const allocator = createReadyAllocator();
  const manager = createDynamicManager({ leaseWaitTimeoutMs: 1_800_000, now: () => now, surfaceCap: 1 });
  const browserSurfaceLeaseStore = createMemoryBrowserSurfaceLeaseStore();
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_dynamic_cap_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { calls, controller } = setup(t, {
    browserSurfaceAllocator: allocator,
    browserSurfaceLeaseStore,
    manager,
    runConnectorImpl,
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_dynamic_cap_first",
  });
  const queued = await controller.runNow("other-managed", {
    manifest: DISTINCT_PROFILE_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_dynamic_cap_second",
  });

  assert.equal(queued.status, "waiting_for_browser_surface");
  assert.equal(queued.browser_surface?.browser_surface_wait_reason, "capacity_full");
  assert.equal(calls.runConnector, 1);
  assert.equal(allocator.ensureRequests.length, 1);
  assert.equal(allocator.ensureRequests[0]?.profileKey, "managed-profile");
  assert.equal(controller.getActiveRun("other-managed"), null);
  assert.equal(listRunEventTypes("run_dynamic_cap_second").includes("run.started"), false);

  releaseFirst();
  await controller.drainActiveRuns(1000);

  assert.equal(allocator.ensureRequests.length, 1);
  assert.equal(calls.runConnector, 1);
  assert.equal(manager.getLease("lease_1")?.status, "released");
  assert.equal(manager.getLease("lease_2")?.status, "waiting_for_browser_surface");
  assert.deepEqual(
    manager.listSurfaces().map((surface) => ({
      active: surface.active_lease_id ?? null,
      health: surface.health,
      id: surface.surface_id,
      last: surface.last_used_at,
      profile: surface.profile_key,
    })),
    [
      {
        active: null,
        health: "ready",
        id: "surface_1",
        last: "2026-05-12T12:00:00.000Z",
        profile: "managed-profile",
      },
    ]
  );

  now = new Date("2026-05-12T12:10:01.000Z");
  const promoted = await controller.cleanupIdleBrowserSurfaces();
  assert.deepEqual(
    allocator.stopRequests.map((request) => request.surfaceId),
    ["surface_1"]
  );
  assert.deepEqual(
    manager.listSurfaces().map((surface) => surface.surface_id),
    ["surface_2"]
  );
  assert.deepEqual(
    promoted.map((lease) => lease.pending_run_id),
    ["run_dynamic_cap_second"]
  );
  assert.deepEqual(await browserSurfaceLeaseStore.getSurface("surface_1"), {
    backend: "neko",
    cdp_url: "http://127.0.0.1:9222/surface_1",
    connector_id: "managed",
    created_at: "2026-05-12T12:00:00.000Z",
    health: "stopping",
    last_used_at: "2026-05-12T12:10:01.000Z",
    profile_key: "managed-profile",
    stream_base_url: "http://127.0.0.1:8080/surface_1",
    surface_id: "surface_1",
  });
  assert.equal((await browserSurfaceLeaseStore.getLease("lease_2"))?.status, "starting_surface");
  assert.equal((await browserSurfaceLeaseStore.getSurface("surface_2"))?.health, "starting");

  await waitFor(
    () => allocator.ensureRequests.length === 2,
    "queued dynamic run should allocate after idle cleanup frees cap"
  );
  await waitFor(() => calls.runConnector === 2, "queued dynamic run should spawn after allocator readiness");
  await controller.drainActiveRuns(1000);

  assert.deepEqual(
    allocator.stopRequests.map((request) => request.surfaceId),
    ["surface_1"]
  );
  assert.deepEqual(
    allocator.ensureRequests.map((request) => request.profileKey),
    ["managed-profile", "other-managed-profile"]
  );
  assert.equal(manager.getLease("lease_2")?.status, "released");
  assert.ok(listRunEventTypes("run_dynamic_cap_second").includes("run.browser_surface_starting"));
  assert.ok(listRunEventTypes("run_dynamic_cap_second").includes("run.browser_surface_leased"));
  assert.equal(calls.runConnectorOpts[1]?.runId, "run_dynamic_cap_second");
});

test("persisted stopping dynamic surface does not consume cap after rehydration", async () => {
  const store = createMemoryBrowserSurfaceLeaseStore({
    leases: [
      {
        connector_id: "other-managed",
        expires_at: "2026-05-12T12:40:02.000Z",
        fencing_token: 0,
        lease_id: "lease_waiting",
        priority_class: "interactive",
        profile_key: "other-managed-profile",
        requested_at: "2026-05-12T12:10:02.000Z",
        run_id: "run_after_restart",
        status: "waiting_for_browser_surface",
        wait_reason: "capacity_full",
      },
    ],
    surfaces: [
      {
        backend: "neko",
        cdp_url: "http://127.0.0.1:9222/surface_stopped",
        connector_id: "managed",
        created_at: "2026-05-12T12:00:00.000Z",
        health: "stopping",
        last_used_at: "2026-05-12T12:10:01.000Z",
        profile_key: "managed-profile",
        stream_base_url: "http://127.0.0.1:8080/surface_stopped",
        surface_id: "surface_stopped",
      },
    ],
  });
  const managerOptions: BrowserSurfaceLeaseManagerOptions = {
    config: createDynamicManager({ surfaceCap: 1 }).config,
    initialLeases: await store.listNonTerminalLeases(),
    initialSurfaces: await store.listSurfaces(),
    makeSurfaceId: () => "surface_promoted",
    nextFencingToken: () => 7,
    now: () => new Date("2026-05-12T12:10:03.000Z"),
  };
  const manager = new BrowserSurfaceLeaseManager(managerOptions);

  const promoted = manager.pumpQueuedLeases();

  assert.equal(promoted.length, 1);
  assert.equal(promoted[0]?.lease_id, "lease_waiting");
  assert.equal(promoted[0]?.status, "starting_surface");
  assert.equal(promoted[0]?.surface_id, "surface_promoted");
  assert.deepEqual(
    manager.listSurfaces().map((surface) => ({ health: surface.health, id: surface.surface_id })),
    [
      { health: "stopping", id: "surface_stopped" },
      { health: "starting", id: "surface_promoted" },
    ]
  );
});

test("dynamic allocator failure emits browser-surface failed without spawning connector", async (t) => {
  const { calls, controller, manager, schedulerStore } = setup(t, {
    browserSurfaceAllocator: createFailingAllocator(),
    manager: createDynamicManager(),
  });

  const result = await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_dynamic_failed",
  });

  const events = listRunEvents("run_dynamic_failed");
  assert.equal(result.status, "surface_failed");
  assert.equal(manager.getLease("lease_1")?.status, "surface_failed");
  assert.equal(calls.runConnector, 0);
  assert.equal(calls.persistActiveRun, 1);
  assert.equal(calls.clearNonce, 1);
  assert.equal((await schedulerStore.listActiveRuns()).length, 0);
  assert.ok(events.some((event) => event.event_type === "run.browser_surface_failed"));
  assert.equal(
    events.some((event) => event.event_type === "run.started"),
    false
  );
});

test("dynamic allocator failure clears the reservation and admits the next run", async (t) => {
  const { calls, controller, schedulerStore } = setup(t, {
    browserSurfaceAllocator: createFailingAllocator(),
    manager: createDynamicManager(),
  });

  const failed = await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_allocator_failure",
  });

  assert.equal(failed.status, "surface_failed");
  assert.equal(calls.persistActiveRun, 1);
  assert.equal(calls.clearNonce, 1);
  assert.equal((await schedulerStore.listActiveRuns()).length, 0);
  assert.equal(controller.getActiveRun("managed"), null);

  const recoveryController = createController({
    admitRunConnection: fakeAdmitRunConnection(),
    browserSurfaceAllocator: createReadyAllocator(),
    browserSurfaceLeaseManager: createDynamicManager(),
    connectorPathResolver: () => "/tmp/connector.js",
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: (opts) => {
      calls.runConnector += 1;
      calls.runConnectorOpts.push(opts);
      return Promise.resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
    },
    schedulerStore,
    streamingTargetNonceHooks: {
      clearNonce: () => {
        calls.clearNonce += 1;
      },
      registerNonce: () => {
        calls.registerNonce += 1;
      },
    },
  });

  const admitted = await recoveryController.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_allocator_recovery",
  });
  await recoveryController.drainActiveRuns(1000);

  assert.equal(admitted.status, "started");
  assert.equal(calls.runConnector, 1);
  assert.equal(calls.persistActiveRun, 2);
  assert.equal(calls.clearNonce, 2);
  assert.equal((await schedulerStore.listActiveRuns()).length, 0);
});

test("managed run emits browser-surface cancelled when manual action is cancelled", async (t) => {
  const runConnectorImpl = async (opts: RuntimeRunConnectorOptions): Promise<RuntimeRunConnectorResult> => {
    const response = (await opts.onInteraction?.({
      kind: "manual_action",
      message: "cancel me",
      request_id: "int_cancel_surface",
    })) as { status: RuntimeRunConnectorResult["status"] };
    return { checkpoint_summary: null, records_emitted: 0, state: null, status: response.status };
  };
  const { controller } = setup(t, { runConnectorImpl });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_cancel_event",
  });
  await waitFor(
    () => controller.getPendingInteraction("run_cancel_event")?.interaction_id === "int_cancel_surface",
    "manual action should become pending"
  );
  controller.respondToInteraction("run_cancel_event", {
    interaction_id: "int_cancel_surface",
    status: "cancelled",
  });
  await controller.drainActiveRuns(1000);
  await waitFor(
    () => listRunEventTypes("run_cancel_event").includes("run.browser_surface_cancelled"),
    "browser-surface cancelled event should be emitted"
  );
});

test("managed cap-full second connector queues and clears its transient reservation", async (t) => {
  let releaseFirst: () => void = () => undefined;
  const manager = createManager({ staticProfileKey: "managed-profile", surfaceCap: 1 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { calls, controller, schedulerStore } = setup(t, { manager, runConnectorImpl });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_first",
  });
  const queued = await controller.runNow("other-managed", {
    manifest: OTHER_MANAGED_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_second",
  });

  assert.equal(queued.status, "waiting_for_browser_surface");
  assert.equal(queued.browser_surface?.browser_surface_wait_reason, "capacity_full");
  assert.equal(manager.getLease("lease_2")?.priority_class, "interactive");
  assert.equal(calls.persistActiveRun, 2);
  assert.equal(calls.registerNonce, 2);
  assert.equal(calls.clearNonce, 1);
  assert.equal(calls.runConnector, 1);
  assert.equal(controller.getActiveRun("managed")?.run_id, "run_first");
  assert.equal(controller.getActiveRun("other-managed"), null);
  assert.deepEqual(
    (await schedulerStore.listActiveRuns()).map((row) => row.run_id),
    ["run_first"]
  );
  assert.deepEqual(
    controller.listBrowserSurfaceRunProjections().find((run) => run.pending_run_id === "run_second"),
    {
      browser_surface_lease_id: "lease_2",
      browser_surface_profile_key: "managed-profile",
      browser_surface_status: "waiting_for_browser_surface",
      browser_surface_wait_reason: "capacity_full",
      connector_id: "other-managed",
      pending_run_id: "run_second",
    }
  );

  releaseFirst();
  await waitFor(() => calls.runConnector === 2, "queued browser-surface run should be promoted and spawned");
  await controller.drainActiveRuns(1000);
  assert.equal(manager.getLease("lease_2")?.status, "released");
  assert.equal(controller.getActiveRun("other-managed"), null);
});

test("queued browser-surface cancellation emits event and promotes next waiter", async (t) => {
  let releaseFirst: () => void = () => undefined;
  const manager = createManager({ staticProfileKey: "managed-profile", surfaceCap: 1 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { calls, controller } = setup(t, { manager, runConnectorImpl });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_first",
  });
  await controller.runNow("other-managed", {
    manifest: OTHER_MANAGED_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_cancelled_waiter",
  });

  const cancelled = await controller.cancelBrowserSurfaceRun("run_cancelled_waiter");

  assert.equal(cancelled?.browser_surface_status, "cancelled");
  assert.equal(manager.getLease("lease_2")?.status, "cancelled");
  assert.ok(listRunEventTypes("run_cancelled_waiter").includes("run.browser_surface_cancelled"));

  releaseFirst();
  await controller.drainActiveRuns(1000);
  assert.equal(calls.runConnector, 1);
});

test("queued browser-surface timeout emits deferred event without connector failure", async (t) => {
  let releaseFirst: () => void = () => undefined;
  const manager = createManager({ leaseWaitTimeoutMs: 0, staticProfileKey: "managed-profile", surfaceCap: 1 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { calls, controller } = setup(t, { manager, runConnectorImpl });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_first",
  });
  await controller.runNow("other-managed", {
    manifest: OTHER_MANAGED_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_timed_out_waiter",
  });
  const expired = await controller.expireBrowserSurfaceWaits();

  assert.equal(expired.length, 1);
  assert.equal(expired[0]?.browser_surface_status, "deferred");
  assert.equal(expired[0]?.browser_surface_wait_reason, "lease_wait_timeout");
  const events = listRunEvents("run_timed_out_waiter");
  assert.ok(events.some((event) => event.event_type === "run.browser_surface_deferred"));
  assert.equal(
    events.some((event) => event.event_type === "run.failed"),
    false
  );

  releaseFirst();
  await controller.drainActiveRuns(1000);
  assert.equal(calls.runConnector, 1);
});

test("managed acquisition expires stale queued lease before duplicate detection", async (t) => {
  let releaseFirst: () => void = () => undefined;
  let nowMs = Date.parse("2026-05-12T12:00:00.000Z");
  const manager = createManager({
    leaseWaitTimeoutMs: 1000,
    now: () => new Date(nowMs),
    staticProfileKey: "managed-profile",
    surfaceCap: 1,
  });
  const store = createMemoryBrowserSurfaceLeaseStore();
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { controller } = setup(t, { browserSurfaceLeaseStore: store, manager, runConnectorImpl });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_first",
  });
  const queued = await controller.runNow("other-managed", {
    manifest: OTHER_MANAGED_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_stale_waiter",
  });

  assert.equal(queued.status, "waiting_for_browser_surface");
  assert.equal(manager.getLease("lease_2")?.status, "waiting_for_browser_surface");
  assert.equal(store.leases.get("lease_2")?.status, "waiting_for_browser_surface");

  nowMs += 2000;
  const retry = await controller.runNow("other-managed", {
    manifest: OTHER_MANAGED_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_retry",
  });

  assert.equal(retry.status, "waiting_for_browser_surface");
  assert.equal(retry.browser_surface?.browser_surface_lease_id, "lease_3");
  assert.equal(manager.getLease("lease_2")?.status, "deferred");
  assert.equal(manager.getLease("lease_2")?.wait_reason, "lease_wait_timeout");
  assert.equal(store.leases.get("lease_2")?.status, "deferred");
  assert.equal(store.leases.get("lease_2")?.wait_reason, "lease_wait_timeout");
  assert.ok(listRunEventTypes("run_stale_waiter").includes("run.browser_surface_deferred"));

  releaseFirst();
  await controller.drainActiveRuns(1000);
});

test("promotion precondition failure defers lease instead of recording clean release", async (t) => {
  let releaseFirst: () => void = () => undefined;
  let promotedRunPathResolutions = 0;
  const manager = createManager({ staticProfileKey: "managed-profile", surfaceCap: 1 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { controller } = setup(t, {
    connectorPathResolver: (_connectorId, _manifest, options) => {
      if (options?.runId !== "run_promotion_failure") {
        return "/tmp/connector.js";
      }
      promotedRunPathResolutions += 1;
      return promotedRunPathResolutions > 1 ? null : "/tmp/connector.js";
    },
    manager,
    runConnectorImpl,
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_first",
  });
  await controller.runNow("other-managed", {
    manifest: OTHER_MANAGED_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_promotion_failure",
  });

  releaseFirst();
  await waitFor(
    () => manager.getLease("lease_2")?.status === "deferred",
    "promotion failure should terminally defer the promoted lease"
  );

  const failedLease = manager.getLease("lease_2");
  assert.equal(failedLease?.status, "deferred");
  assert.equal(failedLease?.wait_reason, "launch_precondition_failed");
  const events = listRunEvents("run_promotion_failure");
  assert.ok(events.some((event) => event.event_type === "run.browser_surface_deferred"));
  assert.equal(
    events.some((event) => event.event_type === "run.browser_surface_released"),
    false
  );
});

test("managed connector with active run rejects without acquiring a new lease", async (t) => {
  let releaseFirst: () => void = () => undefined;
  const manager = createDynamicManager({ surfaceCap: 2 });
  const runConnectorImpl = () =>
    new Promise<RuntimeRunConnectorResult>((resolve) => {
      releaseFirst = () => resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
    });
  const { controller } = setup(t, { browserSurfaceAllocator: createReadyAllocator(), manager, runConnectorImpl });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_active",
  });

  await assert.rejects(
    () =>
      controller.runNow("managed", {
        manifest: MANIFEST,
        ownerToken: "owner-token",
        runId: "run_duplicate",
      }),
    TOP_REGEX_0
  );

  assert.equal(manager.listLeases().length, 1);

  releaseFirst();
  await controller.drainActiveRuns(1000);
});

test("duplicate queued managed connector request reports existing pending run", async (t) => {
  let releaseFirst: () => void = () => undefined;
  const manager = createManager({ staticProfileKey: "managed-profile", surfaceCap: 1 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { controller, manager: leases } = setup(t, { manager, runConnectorImpl });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_first",
  });
  await controller.runNow("other-managed", {
    manifest: OTHER_MANAGED_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_waiting",
  });

  await assert.rejects(
    () =>
      controller.runNow("other-managed", {
        manifest: OTHER_MANAGED_MANIFEST,
        ownerToken: "owner-token",
        runId: "run_duplicate_wait",
      }),
    (err) => {
      assert.equal((err as { code?: string }).code, "run_browser_surface_queued");
      assert.equal((err as { runId?: string }).runId, "run_waiting");
      return true;
    }
  );

  assert.equal(leases.listLeases().length, 2);

  releaseFirst();
  await controller.drainActiveRuns(1000);
});

test("incompatible static profile defers and clears its transient reservation", async (t) => {
  const { calls, controller, schedulerStore } = setup(t, {
    manager: createManager({ staticProfileKey: "other-profile" }),
  });

  const result = await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_deferred",
  });

  assert.equal(result.status, "deferred");
  assert.equal(result.browser_surface?.browser_surface_wait_reason, "incompatible_static_profile");
  assert.equal(calls.persistActiveRun, 1);
  assert.equal(calls.registerNonce, 1);
  assert.equal(calls.clearNonce, 1);
  assert.equal(calls.runConnector, 0);
  assert.equal(controller.getActiveRun("managed"), null);
  assert.equal((await schedulerStore.listActiveRuns()).length, 0);
  assert.deepEqual(
    controller.listBrowserSurfaceRunProjections().find((run) => run.pending_run_id === "run_deferred"),
    {
      browser_surface_lease_id: "lease_1",
      browser_surface_profile_key: "managed-profile",
      browser_surface_status: "deferred",
      browser_surface_wait_reason: "incompatible_static_profile",
      connector_id: "managed",
      pending_run_id: "run_deferred",
    }
  );
});

test("release frees the lease for the next managed run", async (t) => {
  const { controller, manager } = setup(t);

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_one",
  });
  await controller.drainActiveRuns(1000);

  const second = await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_two",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(second.status, "started");
  assert.equal(manager.getLease("lease_1")?.status, "released");
  assert.equal(manager.getLease("lease_2")?.status, "released");
});

// ─── Owner cancellation during a pending browser-surface assist ──────────────
//
// Regression coverage for the production lifecycle proof
// (VENMO-OWNER-PRE-RETRY-WALK-CODEX-0829.md): an owner calling the supported
// cancel API (`controller.cancelRun`) while a managed run is blocked on
// `run.assistance_requested` must (a) leave the lease intact until the run
// actually terminalizes, (b) release the lease exactly once when it does,
// (c) leave the surface idle and safely reacquirable by the next run rather
// than orphaned as a phantom "still active" claim, and (d) behave the same
// whether the interaction resolves via explicit cancel or via its own
// timeout. The allocator/container layer intentionally has no lease concept
// of its own (see neko-surface-allocator-server.ts) and keeps a released
// surface's container warm for reuse — that retention is by design, not the
// defect under test here; these tests instead pin down lease/ownership
// correctness at the layer that DOES track it.

function pendingManualActionRunConnectorImpl(
  requestId: string
): (opts: RuntimeRunConnectorOptions) => Promise<RuntimeRunConnectorResult> {
  return async (opts: RuntimeRunConnectorOptions): Promise<RuntimeRunConnectorResult> => {
    const response = (await opts.onInteraction?.({
      kind: "manual_action",
      message: "Enter the verification code",
      request_id: requestId,
    })) as { status: RuntimeRunConnectorResult["status"] };
    return { checkpoint_summary: null, records_emitted: 0, state: null, status: response.status };
  };
}

test("pending assist retains the lease: no release/cancel event fires while the interaction is outstanding", async (t) => {
  const { controller } = setup(t, { runConnectorImpl: pendingManualActionRunConnectorImpl("int_pending_retain") });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_pending_retain",
  });
  await waitFor(
    () => controller.getPendingInteraction("run_pending_retain")?.interaction_id === "int_pending_retain",
    "manual action should become pending"
  );

  // A window where the assist is genuinely outstanding: the lease must not
  // have been released or cancelled yet.
  const eventsWhilePending = listRunEventTypes("run_pending_retain");
  assert.ok(eventsWhilePending.includes("run.browser_surface_leased"), "lease should be leased before assist");
  assert.equal(
    eventsWhilePending.some(
      (type) => type === "run.browser_surface_released" || type === "run.browser_surface_cancelled"
    ),
    false,
    "an outstanding assist must not have released or cancelled its lease yet"
  );

  // Clean up: resolve the interaction so the run (and its timers) settle.
  controller.respondToInteraction("run_pending_retain", {
    interaction_id: "int_pending_retain",
    status: "cancelled",
  });
  await controller.drainActiveRuns(1000);
});

test("owner cancellation during a pending assist releases the lease exactly once and leaves the surface idle and reacquirable", async (t) => {
  const { controller, manager } = setup(t, {
    runConnectorImpl: pendingManualActionRunConnectorImpl("int_owner_cancel"),
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_owner_cancel",
  });
  await waitFor(
    () => controller.getPendingInteraction("run_owner_cancel")?.interaction_id === "int_owner_cancel",
    "manual action should become pending"
  );

  const leasedSurfaceId = manager.getLease("lease_1")?.surface_id;
  assert.ok(leasedSurfaceId, "the pending run must hold a leased surface");
  assert.equal(
    manager.getSurface(leasedSurfaceId as string)?.active_lease_id,
    "lease_1",
    "surface must show active ownership while leased"
  );

  // Owner-initiated cancellation via the supported cancel API, mirroring
  // POST /_ref/runs/:runId/cancel (walk evidence: HTTP 202
  // `cancel_requested`). The fake connector's `onInteraction` await only
  // settles once something resolves it; production's abort ultimately
  // reaches the connector child, which reports its own interaction outcome
  // back over IPC -- modeled here by resolving the pending interaction
  // after cancellation has been requested.
  const cancelResult = await controller.cancelRun("run_owner_cancel", "owner_local");
  assert.equal(cancelResult.status, "cancel_requested");
  controller.respondToInteraction("run_owner_cancel", {
    interaction_id: "int_owner_cancel",
    status: "cancelled",
  });
  await controller.drainActiveRuns(1000);

  // Lease/ownership must clear exactly once, and the surface must show no
  // active claim afterwards.
  const finalLease = manager.getLease("lease_1");
  assert.ok(
    finalLease?.status === "released" || finalLease?.status === "cancelled",
    `lease must reach a terminal released/cancelled status, got ${finalLease?.status}`
  );
  const surfaceAfterCancel = manager.getSurface(leasedSurfaceId as string);
  assert.equal(
    surfaceAfterCancel?.active_lease_id,
    undefined,
    "surface must show no active lease/run ownership after cancellation"
  );

  // No zombie active-run claim: the UI/run-status surface must not still
  // claim this run as active.
  assert.equal(controller.findActiveRunByRunId("run_owner_cancel"), null, "cancelled run must not remain active");
  assert.equal(controller.getActiveRun("managed"), null, "connection's active-run flight must be released");

  // Reusable warm surface, if designed, is represented as idle and safely
  // reacquirable -- not deleted, but also not claimable as still "active" by
  // the prior run. A competing/subsequent run for the same profile must be
  // able to reacquire it (surfaceCap is 1 in the default manager, so this
  // only succeeds if the prior lease genuinely released capacity).
  const second = await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_after_owner_cancel",
  });
  await controller.drainActiveRuns(1000);
  assert.equal(second.status, "started", "a subsequent run must safely reacquire the released surface");
  assert.equal(
    manager.getLease("lease_2")?.surface_id,
    leasedSurfaceId,
    "reacquisition should reuse the same warm surface rather than orphaning it"
  );
});

// Writes a connector child that answers START with one OTP INTERACTION whose
// timeout matches a real bank prompt (600 s), then idles until terminated.
function writeBlockedOtpConnector(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-cancel-blocked-otp-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "connector.mjs");
  writeFileSync(
    path,
    `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.once('line', () => {
  process.stdout.write(JSON.stringify({
    type: 'INTERACTION', request_id: 'int_blocked_otp', kind: 'otp',
    message: 'Enter the code', timeout_seconds: 600,
  }) + '\\n');
});
setInterval(() => {}, 1000);
`,
    "utf8"
  );
  return path;
}

const BLOCKED_OTP_MANIFEST = {
  ...MANIFEST,
  capabilities: { ...MANIFEST.capabilities, human_interaction: ["otp"] },
  streams: [
    {
      name: "items",
      primary_key: "id",
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
    },
  ],
};

test("owner cancellation of a run blocked on an INTERACTION finishes it promptly, not at the interaction timeout", async (t) => {
  const connectorPath = writeBlockedOtpConnector(t);
  const { controller, manager } = setup(t, {
    connectorPathResolver: () => connectorPath,
    runConnectorImpl: runConnector,
  });
  const runId = "run_cancel_blocked_otp";
  await controller.runNow("managed", { manifest: BLOCKED_OTP_MANIFEST, ownerToken: "owner-token", runId });
  const pendingDeadline = Date.now() + 10_000;
  while (controller.getPendingInteraction(runId)?.interaction_id !== "int_blocked_otp") {
    assert.ok(Date.now() < pendingDeadline, "the OTP interaction should become pending");
    // biome-ignore lint/performance/noAwaitInLoops: polling must be sequential until the interaction is pending.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const cancelResult = await controller.cancelRun(runId, "owner_local");
  assert.equal(cancelResult.status, "cancel_requested");
  // Bounded by the 250 ms SIGTERM grace plus spine writes, not by the
  // interaction's 600 s timeout. No one answers the interaction here.
  const drain = await controller.drainActiveRuns(5000);
  if (drain.timedOut > 0) {
    // Answer the prompt so a regression fails fast instead of holding the
    // suite for the 600 s interaction timeout.
    const pending = controller.getPendingInteraction(runId);
    if (pending) {
      controller.respondToInteraction(runId, { interaction_id: pending.interaction_id, status: "cancelled" });
    }
    await controller.drainActiveRuns(5000);
  }
  assert.equal(drain.timedOut, 0, "the cancelled run must settle without an interaction answer");

  const events = listRunEvents(runId);
  const types = events.map((event) => event.event_type);
  assert.deepEqual(
    types.filter((type) => type === "run.cancelled" || type === "run.failed" || type === "run.completed"),
    ["run.cancelled"],
    "exactly one terminal event, and it is run.cancelled"
  );
  assert.ok(types.indexOf("run.cancel_requested") < types.indexOf("run.cancelled"));
  const completed = events.filter((event) => event.event_type === "run.interaction_completed");
  assert.deepEqual(
    completed.map((event) => event.status),
    ["cancelled"],
    "the pending interaction settles once, as cancelled"
  );
  assert.equal(controller.getPendingInteraction(runId), null, "no prompt stays pending");
  assert.equal(controller.findActiveRunByRunId(runId), null, "the run is no longer active");
  const lease = manager.getLease("lease_1");
  assert.equal(lease?.status, "released", "the run's browser lease is released");
  assert.equal(manager.getSurface(lease?.surface_id as string)?.active_lease_id, undefined);
});

test("repeated cancellation of an already-terminal run is idempotent and does not double-release", async (t) => {
  const { controller, manager } = setup(t, {
    runConnectorImpl: pendingManualActionRunConnectorImpl("int_double_cancel"),
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_double_cancel",
  });
  await waitFor(
    () => controller.getPendingInteraction("run_double_cancel")?.interaction_id === "int_double_cancel",
    "manual action should become pending"
  );

  const first = await controller.cancelRun("run_double_cancel", "owner_local");
  assert.equal(first.status, "cancel_requested");
  const second = await controller.cancelRun("run_double_cancel", "owner_local");
  assert.equal(second.status, "cancel_requested", "a repeat cancel of the same in-flight run is idempotent");

  controller.respondToInteraction("run_double_cancel", {
    interaction_id: "int_double_cancel",
    status: "cancelled",
  });
  await controller.drainActiveRuns(1000);

  // The fake runConnectorImpl (unlike the real runtime/index.ts child
  // process) never itself writes a terminal run.cancelled/run.failed spine
  // event, so `runAlreadyTerminal`'s spine lookup legitimately finds
  // nothing here. The observable, harness-independent guarantee is that a
  // cancel call for a settled run never reports `cancel_requested` again
  // (there is no longer any in-memory run to abort) and never throws.
  const third = await controller.cancelRun("run_double_cancel", "owner_local");
  assert.notEqual(
    third.status,
    "cancel_requested",
    "cancelling an already-settled run must not report a fresh cancel_requested"
  );

  // The lease's actual state-mutating release (browserSurfaceLeaseManager
  // .release(), fired from finalizeRunCleanup) must happen exactly once,
  // regardless of how many times the owner calls cancelRun. (A separate
  // run.browser_surface_cancelled audit marker may also be emitted by
  // respondToInteraction's interaction-level bookkeeping -- that marker
  // does not itself mutate lease state and is not what this test guards.)
  const events = listRunEventTypes("run_double_cancel");
  const releaseEvents = events.filter((type) => type === "run.browser_surface_released");
  assert.equal(releaseEvents.length, 1, "the lease must be released exactly once, however many cancel calls arrive");
  assert.notEqual(manager.getLease("lease_1")?.status, "leased", "lease must not remain leased after settlement");
});

test("interaction settling without an owner cancelRun call still clears lease/ownership (timeout-equivalent path)", async (t) => {
  // Production's real assist-timeout (`scheduleAssistanceTimeout` in
  // runtime/index.ts) resolves the pending interaction from an internal
  // timer, WITHOUT the owner ever calling `cancelRun`. This test's
  // controller-level fake cannot reach that internal timer directly, but it
  // proves the equivalent, harness-observable half of the same claim: lease
  // release/ownership-clearing is driven by the run's own terminal cleanup
  // (`finalizeRunCleanup`) whenever the interaction settles -- not by the
  // owner having called `cancelRun` -- so a timeout that never goes through
  // `cancelRun` still reaches the identical released/idle outcome.
  const { controller, manager } = setup(t, {
    runConnectorImpl: pendingManualActionRunConnectorImpl("int_assist_timeout"),
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_assist_timeout",
  });
  await waitFor(
    () => controller.getPendingInteraction("run_assist_timeout")?.interaction_id === "int_assist_timeout",
    "manual action should become pending"
  );

  const leasedSurfaceId = manager.getLease("lease_1")?.surface_id;
  assert.ok(leasedSurfaceId, "the pending run must hold a leased surface");

  // No cancelRun call anywhere in this test -- only the interaction itself
  // settling, exactly as an internal timeout would.
  controller.respondToInteraction("run_assist_timeout", {
    interaction_id: "int_assist_timeout",
    status: "cancelled",
  });
  await controller.drainActiveRuns(1000);

  const surfaceAfterTimeout = manager.getSurface(leasedSurfaceId as string);
  assert.equal(
    surfaceAfterTimeout?.active_lease_id,
    undefined,
    "timeout path must clear active ownership just like explicit cancellation"
  );
  assert.equal(controller.findActiveRunByRunId("run_assist_timeout"), null, "timed-out run must not remain active");
});

test("a competing run cannot steal a live (still-leased) surface", async (t) => {
  const { controller, manager } = setup(t, {
    runConnectorImpl: pendingManualActionRunConnectorImpl("int_no_steal"),
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_holder",
  });
  await waitFor(
    () => controller.getPendingInteraction("run_holder")?.interaction_id === "int_no_steal",
    "manual action should become pending"
  );

  const leasedSurfaceId = manager.getLease("lease_1")?.surface_id;
  assert.equal(manager.getSurface(leasedSurfaceId as string)?.active_lease_id, "lease_1");

  // A second connector, sharing the same profile key (so it is eligible to
  // reuse the identical surface) and cap-limited to a single surface, must
  // not be able to acquire (steal) the still-live lease while the first
  // run holds it -- it must queue instead of starting.
  const competing = await controller.runNow("other-managed", {
    manifest: OTHER_MANAGED_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_competitor",
  });
  assert.notEqual(competing.status, "started", "a competing run must not steal a still-live lease");
  assert.equal(
    manager.getSurface(leasedSurfaceId as string)?.active_lease_id,
    "lease_1",
    "the original lease must remain the surface's active owner throughout"
  );

  // Clean up: resolve the original interaction so the run settles.
  controller.respondToInteraction("run_holder", {
    interaction_id: "int_no_steal",
    status: "cancelled",
  });
  await controller.drainActiveRuns(1000);
});

// ─── Periodic sweep (openspec/changes/fix-browser-surface-capacity-self-heal) ─

test("sweep terminalizes a past-TTL waiting lease with no other run acquiring anything", async (t) => {
  let releaseFirst: () => void = () => undefined;
  const manager = createManager({ leaseWaitTimeoutMs: 0, staticProfileKey: "managed-profile", surfaceCap: 1 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_sweep_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { controller } = setup(t, { manager, runConnectorImpl });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_first",
  });
  await controller.runNow("other-managed", {
    manifest: OTHER_MANAGED_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_waiter",
  });

  assert.equal(manager.getLease("lease_2")?.status, "waiting_for_browser_surface");

  // The sweep alone — not another run's acquisition — terminalizes the
  // past-TTL waiting lease. This is the exact gap the 2026-07-10 incident
  // exposed: expiry previously only happened as a side effect of some other
  // run's acquire attempt.
  await controller.sweepBrowserSurfaceLeases();

  assert.equal(manager.getLease("lease_2")?.status, "deferred");
  assert.equal(manager.getLease("lease_2")?.wait_reason, "lease_wait_timeout");
  const events = listRunEvents("run_sweep_waiter");
  assert.ok(events.some((event) => event.event_type === "run.browser_surface_deferred"));

  releaseFirst();
  await controller.drainActiveRuns(1000);
});

test("sweep reconciles a ready surface whose backing container has already exited", async (t) => {
  const allocator = createReadyAllocator();
  const manager = createDynamicManager({ surfaceCap: 3 });
  const { controller } = setup(t, { browserSurfaceAllocator: allocator, manager });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_reconcile_first",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(manager.getSurface("surface_1")?.health, "ready");

  // Simulate the container exiting mid-uptime, discovered only by the
  // allocator's live view — the manager's in-memory copy still says "ready"
  // until something re-asks the allocator. Boot-time reconciliation would
  // have caught this only on the next restart; the periodic sweep catches it
  // without one.
  await allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" });

  await controller.sweepBrowserSurfaceLeases();

  assert.equal(manager.getSurface("surface_1"), undefined);
});

test("sweep retries capacity-pressure reclaim for a lease still queued after expiry", async (t) => {
  const allocator = createStopFailingAllocator();
  let attempts = 0;
  const originalStopSurface = allocator.stopSurface.bind(allocator);
  allocator.stopSurface = (request: StopBrowserSurfaceRequest) => {
    attempts += 1;
    if (attempts < 2) {
      return originalStopSurface(request);
    }
    allocator.stopRequests.push(request);
    return Promise.resolve({
      backend: "neko",
      cdp_url: `http://127.0.0.1:9222/${request.surfaceId}`,
      connector_id: "managed",
      created_at: "2026-05-12T12:00:00.000Z",
      health: "stopping",
      last_used_at: "2026-05-12T12:00:00.000Z",
      profile_key: "managed-profile",
      stream_base_url: `http://127.0.0.1:8080/${request.surfaceId}`,
      surface_id: request.surfaceId,
    });
  };
  const manager = createDynamicManager({ surfaceCap: 1 });
  const { calls, controller } = setup(t, {
    browserSurfaceAllocator: allocator,
    browserSurfaceReclaimRetryAttempts: 1,
    browserSurfaceReclaimRetryDelayMs: 0,
    manager,
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_reclaim_first",
  });
  await controller.drainActiveRuns(1000);

  await controller.runNow("other-managed", {
    manifest: DISTINCT_PROFILE_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_reclaim_second",
  });

  // The acquire-path's own bounded retry (1 attempt) exhausted without
  // recovering; the lease is still queued on capacity_full.
  assert.equal(manager.getLease("lease_2")?.status, "waiting_for_browser_surface");
  assert.equal(calls.runConnector, 1);

  // The periodic sweep's own reclaim attempt is the retry that succeeds —
  // this is the cross-run trigger the incident's Defect A lacked: capacity
  // reclaim is no longer gated on the stranded run's own request path ever
  // running again.
  await controller.sweepBrowserSurfaceLeases();
  await waitFor(() => calls.runConnector === 2, "reclaimed lease should promote and spawn after sweep");
  await controller.drainActiveRuns(1000);

  // The default mock connector resolves immediately, so by the time the run
  // drains the lease has already completed its lifecycle to `released` —
  // the meaningful assertion is that it was NOT abandoned in
  // `waiting_for_browser_surface`/`deferred`, and the connector actually ran.
  assert.equal(manager.getLease("lease_2")?.status, "released");
  assert.equal(calls.runConnector, 2);
});

test("sweep never touches an active leased run", async (t) => {
  let releaseFirst: () => void = () => undefined;
  const allocator = createReadyAllocator();
  const manager = createDynamicManager({ surfaceCap: 1 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_sweep_active") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { controller, manager: managerRef } = setup(t, {
    browserSurfaceAllocator: allocator,
    manager,
    runConnectorImpl,
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_active",
  });

  assert.equal(managerRef.getLease("lease_1")?.status, "leased");

  await controller.sweepBrowserSurfaceLeases();

  assert.equal(managerRef.getLease("lease_1")?.status, "leased");
  assert.equal(managerRef.getSurface("surface_1")?.health, "ready");
  assert.equal(managerRef.getSurface("surface_1")?.active_lease_id, "lease_1");

  releaseFirst();
  await controller.drainActiveRuns(1000);
});

test("sweep DOES reconcile a leased run whose surface the allocator confirms is gone — this is the deliberate dead-surface reconciliation, not an exemption violation", async (t) => {
  let releaseFirst: () => void = () => undefined;
  const allocator = createReadyAllocator();
  const manager = createDynamicManager({ surfaceCap: 1 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_sweep_dead_surface") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { controller, manager: managerRef } = setup(t, {
    browserSurfaceAllocator: allocator,
    manager,
    runConnectorImpl,
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_dead_surface",
  });

  assert.equal(managerRef.getLease("lease_1")?.status, "leased");

  // Simulate the allocator's own view of the surface disappearing (the same
  // fixture convention "sweep reconciles a ready surface whose backing
  // container has already exited" uses above): calling stopSurface directly
  // on the fake allocator removes it from the allocator's internal map, so
  // the manager's NEXT getSurfaceStatus call — inside
  // reconcileSurfacesWithAllocator — returns null, meaning "cannot prove
  // this surface is live". This is the exact live-incident shape (a ready
  // row over an exited container the manager does not yet know about).
  const surfaceStatus = await allocator.getSurfaceStatus("surface_1");
  assert.ok(surfaceStatus, "precondition: the surface is registered with the allocator before it disappears");
  await allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" });

  await controller.sweepBrowserSurfaceLeases();

  // The sweep DID mutate this leased lease and surface — the requirement's
  // "SHALL NOT reclaim/expire/mutate a leased lease" scope is explicitly
  // "whose surface the allocator confirms is still live", not "any leased
  // lease unconditionally". A dead-per-allocator surface is not exempt.
  assert.equal(managerRef.getLease("lease_1")?.status, "surface_failed");
  assert.equal(managerRef.getSurface("surface_1"), undefined);

  releaseFirst();
  await controller.drainActiveRuns(1000);
});

test("boot releases an abandoned host lease when its run has no persisted connector instance id", async (t) => {
  const runId = "run_abandoned_without_instance_id";
  const leaseId = "lease_abandoned_without_instance_id";
  const surfaceId = "neko-static";
  const manager = createManager({
    initialLeases: [
      {
        connector_id: "managed",
        expires_at: "2026-05-12T12:05:00.000Z",
        fencing_token: 1,
        lease_id: leaseId,
        leased_at: "2026-05-12T12:00:01.000Z",
        priority_class: "interactive",
        profile_key: "managed-profile",
        requested_at: "2026-05-12T12:00:00.000Z",
        run_id: runId,
        status: "leased",
        surface_id: surfaceId,
      },
    ],
    initialSurfaces: [
      {
        active_lease_id: leaseId,
        backend: "neko",
        cdp_url: "http://host-surface:9222",
        connector_id: "managed",
        created_at: "2026-05-12T12:00:00.000Z",
        health: "ready",
        last_used_at: "2026-05-12T12:00:00.000Z",
        profile_key: "managed-profile",
        stream_base_url: "http://host-surface:8080",
        surface_id: surfaceId,
      },
    ],
  });
  const hostReleaseRequests: string[] = [];
  const hostAllocator = createHostBrowserSurfaceAllocator({
    endpoint: "http://127.0.0.1:45855",
    fetchImpl: (input, init) => {
      hostReleaseRequests.push(`${init?.method} ${input}`);
      return Promise.resolve(new Response(null, { status: 204 }));
    },
    headless: true,
    token: "test-token",
  });
  const { controller } = setup(t, {
    browserSurfaceAllocator: hostAllocator,
    initialActiveRuns: [
      {
        connector_id: "managed",
        run_generation: 1,
        run_id: runId,
        scenario_id: "scenario_abandoned",
        started_at: "2026-05-12T12:00:00.000Z",
        trace_id: "trace_abandoned",
      },
    ],
    manager,
  });
  assert.equal(manager.getLease(leaseId)?.status, "leased");

  await controller.reconcileBrowserSurfaceLeasesAfterBoot();

  assert.equal(manager.getLease(leaseId)?.status, "released", JSON.stringify(manager.listLeases()));
  assert.ok(
    hostReleaseRequests.includes(`DELETE http://127.0.0.1:45855/browser-surface/runs/${runId}`),
    `boot reconciliation must release the app-host lease even when no active run row can bind an event; requests: ${hostReleaseRequests}`
  );
  assert.deepEqual(listRunEventTypes(runId), [], "an unbound lease event is skipped honestly");
});

test("boot coalesces duplicate ready scope loss while preserving historical failed successors", async (t) => {
  const historicalProfiles = [
    { count: 52, profileKey: "managed-profile:acct-a", subjectId: "acct-a" },
    { count: 38, profileKey: "managed-profile:acct-b", subjectId: "acct-b" },
  ] as const;
  const historicalSurfaces: BrowserSurface[] = historicalProfiles.flatMap(({ count, profileKey, subjectId }) =>
    Array.from({ length: count }, (_, index) => ({
      backend: "neko" as const,
      cdp_url: `http://${subjectId}-historical-${index}:9222`,
      connector_id: "managed",
      container_id: `${subjectId}-historical-container-${index}`,
      created_at: "2026-07-29T20:00:00.000Z",
      health: "unhealthy" as const,
      last_used_at: "2026-07-29T20:00:00.000Z",
      profile_key: profileKey,
      stream_base_url: `http://${subjectId}-historical-${index}:8080`,
      surface_id: `${subjectId}-historical-${index}`,
      surface_subject_id: subjectId,
    }))
  );
  const stoppingHistory: BrowserSurface[] = Array.from({ length: 3 }, (_, index) => ({
    backend: "neko" as const,
    cdp_url: `http://acct-a-stopping-${index}:9222`,
    connector_id: "managed",
    created_at: "2026-07-11T20:00:00.000Z",
    health: "stopping" as const,
    last_used_at: "2026-07-29T20:00:00.000Z",
    profile_key: "managed-profile:acct-a",
    stream_base_url: `http://acct-a-stopping-${index}:8080`,
    surface_id: `acct-a-stopping-${index}`,
    surface_subject_id: "acct-a",
  }));
  const liveSurface: BrowserSurface = {
    backend: "neko",
    cdp_url: "http://acct-live-current:9222",
    connector_id: "managed",
    container_id: "acct-live-current-container",
    created_at: "2026-07-29T20:00:00.000Z",
    health: "ready",
    last_used_at: "2026-07-29T21:00:00.000Z",
    profile_key: "managed-profile:acct-live",
    stream_base_url: "http://acct-live-current:8080",
    surface_id: "acct-live-current",
    surface_subject_id: "acct-live",
  };
  const duplicateReadyLiveSurface: BrowserSurface = {
    ...liveSurface,
    cdp_url: "http://acct-live-redundant:9222",
    container_id: "acct-live-redundant-container",
    stream_base_url: "http://acct-live-redundant:8080",
    surface_id: "acct-live-redundant",
  };
  const manager = new BrowserSurfaceLeaseManager({
    config: {
      defaultPriorityClass: "background",
      idleTtlMs: 600_000,
      leaseWaitTimeoutMs: 60_000,
      managedConnectors: new Set(["managed"]),
      priorityRanks: DEFAULT_NEKO_PRIORITY_RANKS,
      surfaceCap: 100,
      surfaceMode: "dynamic",
    },
    initialSurfaces: [...historicalSurfaces, ...stoppingHistory, liveSurface, duplicateReadyLiveSurface],
    makeLeaseId: () => "live-successor-lease",
    makeSurfaceId: () => "acct-live-successor",
    nextFencingToken: () => 1,
    now: () => new Date("2026-07-29T21:00:00.000Z"),
  });
  const leaseStore = createSqliteBrowserSurfaceLeaseStore();
  let ensureCalls = 0;
  const allocatorSurfaces = new Map<string, BrowserSurface>();
  const allocator: BrowserSurfaceAllocator = {
    ensureSurface: (request) => {
      ensureCalls += 1;
      const successor: BrowserSurface = {
        ...liveSurface,
        cdp_url: "http://acct-live-successor:9222",
        container_id: "acct-live-successor-container",
        health: "ready",
        last_used_at: "2026-07-29T21:01:00.000Z",
        stream_base_url: "http://acct-live-successor:8080",
        surface_id: request.surfaceId,
      };
      allocatorSurfaces.set(successor.surface_id, successor);
      return Promise.resolve(successor);
    },
    getSurfaceStatus: async (surfaceId) => allocatorSurfaces.get(surfaceId) ?? null,
    listSurfaces: async () => [...allocatorSurfaces.values()],
    stopSurface: async () => null,
  };
  const { controller } = setup(t, {
    browserSurfaceAllocator: allocator,
    browserSurfaceLeaseStore: leaseStore,
    browserSurfaceReadinessProbe: {
      probe: async () => ({ browserGenerationHash: "a".repeat(64), ok: true as const, pageTargetCount: 1 }),
    },
    manager,
    runConnectorImpl: async () => ({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" }),
  });
  await Promise.all(
    [...historicalSurfaces, ...stoppingHistory, liveSurface, duplicateReadyLiveSurface].map((surface) =>
      leaseStore.upsertSurface(surface)
    )
  );
  const receiptStore = getDefaultBrowserSurfaceReplacementReceiptStore();
  const historyLedger = createBrowserSurfaceReplacementLedger({ now: () => "2026-07-29T20:30:00.000Z" });
  const failedHistory: ReplacementReceipt[] = [];
  for (const { profileKey, subjectId } of historicalProfiles) {
    const started = historyLedger.start({
      cause: "external_or_host_loss",
      connection_id: subjectId,
      connector_id: "managed",
      idempotency_key: `prior-failed:${subjectId}`,
      profile_key: profileKey,
      surface_id: `${subjectId}-prior-failed`,
      surface_subject_id: subjectId,
    });
    failedHistory.push(
      started,
      historyLedger.terminate({
        cause: started.cause,
        connection_id: started.connection_id,
        outcome: "failed",
        profile_key: started.profile_key,
        replacement_id: started.replacement_id,
        ...(started.surface_id ? { surface_id: started.surface_id } : {}),
        ...(started.surface_subject_id ? { surface_subject_id: started.surface_subject_id } : {}),
      })
    );
  }
  await Promise.all(failedHistory.map((receipt) => receiptStore.append(receipt)));

  await controller.reconcileBrowserSurfaceLeasesAfterBoot();

  const afterBoot = await receiptStore.list();
  assert.equal(
    afterBoot.filter(
      (receipt) =>
        receipt.phase === "started" &&
        receipt.connection_id === "acct-live" &&
        receipt.profile_key === "managed-profile:acct-live" &&
        receipt.surface_subject_id === "acct-live"
    ).length,
    1,
    "duplicate ready rows in one scope create one replacement boundary"
  );
  assert.equal(
    afterBoot.find(
      (receipt) =>
        receipt.phase === "started" &&
        receipt.connection_id === "acct-live" &&
        receipt.profile_key === "managed-profile:acct-live"
    )?.surface_id,
    liveSurface.surface_id,
    "the lexical surface id deterministically represents the coalesced boundary"
  );
  assert.equal(
    afterBoot.filter((receipt) => receipt.phase === "started" && receipt.surface_id?.includes("historical")).length,
    0,
    "historical unhealthy rows cannot create pending successor boundaries"
  );
  assert.equal(
    afterBoot.filter((receipt) => receipt.phase === "started" && receipt.surface_id?.includes("stopping")).length,
    0,
    "historical stopping rows cannot create pending successor boundaries"
  );
  assert.deepEqual(
    await Promise.all(
      historicalProfiles.map(
        async ({ profileKey, subjectId }) =>
          (
            await receiptStore.selectSystemActionable({
              connection_id: subjectId,
              profile_key: profileKey,
              surface_subject_id: subjectId,
            })
          )?.terminal_outcome
      )
    ),
    ["failed", "failed"],
    "historical reconciliation must not mask the prior failed successors"
  );
  assert.ok(
    (
      await Promise.all(
        [...historicalSurfaces, ...stoppingHistory, liveSurface, duplicateReadyLiveSurface].map(
          async (surface) => (await leaseStore.getSurface(surface.surface_id))?.health
        )
      )
    ).every((health) => health === "unhealthy"),
    "historical rows remain durably unhealthy after reconciliation"
  );

  await controller.reconcileBrowserSurfaceLeasesAfterBoot();
  assert.equal(
    (await receiptStore.list()).filter(
      (receipt) =>
        receipt.phase === "started" &&
        receipt.connection_id === "acct-live" &&
        receipt.profile_key === "managed-profile:acct-live"
    ).length,
    1,
    "a second boot reconciliation cannot duplicate the live loss boundary"
  );

  const result = await controller.runNow("managed", {
    connectorInstanceId: "acct-live",
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_live_successor",
  });
  await controller.drainActiveRuns(1000);
  assert.equal(result.status, "started");
  assert.equal(ensureCalls, 1, "the live loss receives exactly one successor ensure attempt");
  const liveReceipts = (await receiptStore.list()).filter(
    (receipt) => receipt.connection_id === "acct-live" && receipt.profile_key === "managed-profile:acct-live"
  );
  assert.deepEqual(
    liveReceipts.filter((receipt) => receipt.cause === "external_or_host_loss").map((receipt) => receipt.phase),
    ["started", "completed"],
    "the one coalesced live loss resolves only when its same-profile successor proves readiness"
  );
});

test("host retry abandons a persisted loss receipt after two RI restarts", async (t) => {
  const scratchDir = join(process.cwd(), ".tmp", `replacement-retry-${process.pid}`);
  mkdirSync(scratchDir, { recursive: true });
  const dbPath = join(scratchDir, "test.sqlite");
  closeDb();
  initDb(dbPath);
  t.after(() => {
    closeDb();
    rmSync(scratchDir, { force: true, recursive: true });
  });

  const readySurface: BrowserSurface = {
    backend: "neko",
    cdp_url: "http://old-host:9222",
    connector_id: "managed",
    container_id: "old-container",
    created_at: "2026-05-12T12:00:00.000Z",
    health: "ready",
    last_used_at: "2026-05-12T12:00:00.000Z",
    profile_key: "managed-profile:connection_retry",
    stream_base_url: "http://old-host:8080",
    surface_id: "surface_old",
    surface_subject_id: "connection_retry",
  };
  const leaseStore = createSqliteBrowserSurfaceLeaseStore();
  const receiptStore = getDefaultBrowserSurfaceReplacementReceiptStore();
  await leaseStore.upsertSurface(readySurface);

  let leaseSeq = 0;
  let surfaceSeq = 0;
  const makeLeaseManager = (initialSurfaces: BrowserSurface[]) =>
    new BrowserSurfaceLeaseManager({
      config: {
        defaultPriorityClass: "background",
        idleTtlMs: 600_000,
        leaseWaitTimeoutMs: 60_000,
        managedConnectors: new Set(["managed"]),
        priorityRanks: DEFAULT_NEKO_PRIORITY_RANKS,
        surfaceCap: 2,
        surfaceMode: "dynamic",
      },
      initialSurfaces,
      makeLeaseId: () => `lease_${++leaseSeq}`,
      makeSurfaceId: () => `surface_${++surfaceSeq}`,
      nextFencingToken: () => 1,
    });
  const makeManager = (
    browserSurfaceLeaseManager: BrowserSurfaceLeaseManager,
    browserSurfaceAllocator: BrowserSurfaceAllocator,
    beforeBrowserSurfaceLeaseEnsure?: (args: { runId: string; surfaceId: string }) => void
  ) =>
    createBrowserSurfaceManager({
      activeRunInteractions: new Map(),
      browserSurfaceAllocator,
      ...(beforeBrowserSurfaceLeaseEnsure ? { beforeBrowserSurfaceLeaseEnsure } : {}),
      browserSurfaceLeaseManager,
      browserSurfaceLeaseStore: leaseStore,
      browserSurfaceMidWaitPollIntervalMs: undefined,
      browserSurfaceReadinessProbe: null,
      browserSurfaceReadinessTimeoutMs: undefined,
      browserSurfaceReplacementReceiptStore: receiptStore,
      listPersistedActiveRuns: async () => [],
      log: { warn: () => undefined },
      pendingBrowserSurfaceLaunches: new Map(),
      scheduleRun: () => undefined,
      startupControllerRunReconciliation: Promise.resolve(),
    });

  // RI restart 1 observes that the ready connection surface is gone from its
  // fresh host and stores an external-loss started receipt.
  const restartOne = makeManager(makeLeaseManager([readySurface]), {
    ensureSurface: async () => { throw new Error("unexpected ensure during restart"); },
    getSurfaceStatus: async () => null,
    listSurfaces: async () => [],
    stopSurface: async () => null,
  });
  await restartOne.reconcileBrowserSurfaceLeasesAfterBoot();
  const started = (await receiptStore.list()).find((receipt) => receipt.phase === "started");
  assert.ok(started, "restart 1 persists a started receipt for the lost surface");

  // RI restart 2 has a fresh process ledger over the same durable stores. The
  // host successfully starts a new endpoint for the original connection.
  const hostAllocator = createHostBrowserSurfaceAllocator({
    endpoint: "http://127.0.0.1:9916/agent",
    fetchImpl: async () =>
      new Response(JSON.stringify({ cdp_url: "http://127.0.0.1:39383", surface_id: "host_surface_new" }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    headless: true,
    token: "test-token",
  });
  const leaseManager = makeLeaseManager([{ ...readySurface, health: "unhealthy" }]);
  const restartTwo = makeManager(leaseManager, hostAllocator, ({ runId, surfaceId }) =>
    hostAllocator.bindRunToSurface({ runId, surfaceId })
  );
  const result = await restartTwo.acquireManagedBrowserSurfaceForRun({
    automationMetadata: { automation_mode: "manual_only", automation_summary: "", trigger_kind: "retry" },
    connectorId: "managed",
    connectorInstanceId: "connection_retry",
    manifest: MANIFEST,
    options: { ownerToken: "test-token" },
    runId: "run_retry_same_connection",
    traceContext: createTraceContext(),
  });

  const retryLease = leaseManager.listLeases().find((lease) => lease.run_id === "run_retry_same_connection");
  const receipts = (await receiptStore.list()).filter(
    (receipt) => receipt.connection_id === "connection_retry" && receipt.profile_key === "managed-profile:connection_retry"
  );
  assert.equal(retryLease?.status, "leased");
  assert.equal(result.kind, "ready");
  assert.equal(receipts.at(-1)?.phase, "terminal", JSON.stringify({ receipts, retryLease, result }));
  assert.equal(receipts.at(-1)?.terminal_outcome, "abandoned");
});

test("overlapping sweep calls: the second is a no-op while the first is in flight", async (t) => {
  const allocator = createReadyAllocator();
  const manager = createDynamicManager({ surfaceCap: 3 });
  const { controller } = setup(t, { browserSurfaceAllocator: allocator, manager });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_overlap_first",
  });
  await controller.drainActiveRuns(1000);

  // Install the blocking override only AFTER the initial run settles — the
  // acquire path's own readiness wait already calls getSurfaceStatus once
  // per lease, so blocking from the start would hang run setup itself
  // rather than isolating the sweep's own allocator round trip.
  let unblockAllocator: () => void = () => undefined;
  const blockedGate = new Promise<void>((resolve) => {
    unblockAllocator = resolve;
  });
  let getSurfaceStatusCalls = 0;
  const originalGetSurfaceStatus = allocator.getSurfaceStatus.bind(allocator);
  allocator.getSurfaceStatus = async (surfaceId: string) => {
    getSurfaceStatusCalls += 1;
    if (getSurfaceStatusCalls === 1) {
      await blockedGate;
    }
    return originalGetSurfaceStatus(surfaceId);
  };

  const firstSweep = controller.sweepBrowserSurfaceLeases();
  const secondSweep = controller.sweepBrowserSurfaceLeases();

  // The second call must resolve immediately (no-op) rather than waiting on
  // the first sweep's blocked allocator round trip.
  await secondSweep;
  assert.equal(getSurfaceStatusCalls, 1);

  unblockAllocator();
  await firstSweep;
});

// ─── Periodic sweep runs idle cleanup (idle surfaces stop past TTL) ─

test("sweep stops a ready idle surface past the idle TTL and persists the stop", async (t) => {
  let now = new Date("2026-05-12T12:00:00.000Z");
  const allocator = createReadyAllocator();
  const manager = createDynamicManager({ now: () => now, surfaceCap: 1 });
  const browserSurfaceLeaseStore = createMemoryBrowserSurfaceLeaseStore();
  const { controller } = setup(t, { browserSurfaceAllocator: allocator, browserSurfaceLeaseStore, manager });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_idle_first",
  });
  await controller.drainActiveRuns(1000);
  assert.equal(manager.getSurface("surface_1")?.health, "ready");

  // Inside the TTL (600_000 ms from last use): the sweep leaves it running.
  now = new Date("2026-05-12T12:09:59.000Z");
  await controller.sweepBrowserSurfaceLeases();
  // `length` rather than deepEqual(..., []): node's deepEqual assertion
  // narrows the array to never[] and breaks the reason/surfaceId reads below.
  assert.equal(allocator.stopRequests.length, 0);

  now = new Date("2026-05-12T12:10:01.000Z");
  await controller.sweepBrowserSurfaceLeases();

  assert.deepEqual(
    allocator.stopRequests.map((request) => ({ reason: request.reason, surfaceId: request.surfaceId })),
    [{ reason: "idle_ttl", surfaceId: "surface_1" }]
  );
  assert.equal(manager.getSurface("surface_1"), undefined);
  assert.equal((await browserSurfaceLeaseStore.getSurface("surface_1"))?.health, "stopping");
});

test("sweep leaves a surface with an active lease running past the idle TTL", async (t) => {
  let releaseFirst: () => void = () => undefined;
  let now = new Date("2026-05-12T12:00:00.000Z");
  const allocator = createReadyAllocator();
  const manager = createDynamicManager({ now: () => now, surfaceCap: 1 });
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_sweep_active_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { controller } = setup(t, { browserSurfaceAllocator: allocator, manager, runConnectorImpl });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_active_first",
  });
  assert.equal(manager.getLease("lease_1")?.status, "leased");

  now = new Date("2026-05-12T12:10:01.000Z");
  await controller.sweepBrowserSurfaceLeases();

  // `length` rather than deepEqual(..., []): node's deepEqual assertion
  // narrows the array to never[] and breaks the reason/surfaceId reads below.
  assert.equal(allocator.stopRequests.length, 0);
  assert.equal(manager.getLease("lease_1")?.status, "leased");
  assert.equal(manager.getSurface("surface_1")?.health, "ready");

  releaseFirst();
  await controller.drainActiveRuns(1000);
});

test("sweep idle cleanup frees capacity so a queued lease is promoted before capacity reclaim", async (t) => {
  let releaseFirst: () => void = () => undefined;
  let now = new Date("2026-05-12T12:00:00.000Z");
  const allocator = createReadyAllocator();
  const manager = createDynamicManager({ leaseWaitTimeoutMs: 1_800_000, now: () => now, surfaceCap: 1 });
  const browserSurfaceLeaseStore = createMemoryBrowserSurfaceLeaseStore();
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_sweep_queued_first") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseFirst = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const { calls, controller } = setup(t, {
    browserSurfaceAllocator: allocator,
    browserSurfaceLeaseStore,
    manager,
    runConnectorImpl,
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_queued_first",
  });
  const queued = await controller.runNow("other-managed", {
    manifest: DISTINCT_PROFILE_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_queued_second",
  });
  assert.equal(queued.status, "waiting_for_browser_surface");

  releaseFirst();
  await controller.drainActiveRuns(1000);
  assert.equal(manager.getLease("lease_2")?.status, "waiting_for_browser_surface");

  now = new Date("2026-05-12T12:10:01.000Z");
  await controller.sweepBrowserSurfaceLeases();

  // The idle surface is stopped by the idle TTL path, not by capacity reclaim,
  // and the queued lease starts on the freed capacity.
  assert.deepEqual(
    allocator.stopRequests.map((request) => ({ reason: request.reason, surfaceId: request.surfaceId })),
    [{ reason: "idle_ttl", surfaceId: "surface_1" }]
  );
  await waitFor(
    () => allocator.ensureRequests.length === 2,
    "queued run should allocate after sweep idle cleanup frees capacity"
  );
  await waitFor(() => calls.runConnector === 2, "queued run should spawn after allocator readiness");
  await controller.drainActiveRuns(1000);
  assert.equal(calls.runConnector, 2);
  assert.ok(listRunEventTypes("run_sweep_queued_second").includes("run.browser_surface_leased"));
  assert.equal((await browserSurfaceLeaseStore.getLease("lease_2"))?.status, "released");
});

test("sweep persists the idle stops that succeeded when another idle stop fails", async (t) => {
  let now = new Date("2026-05-12T12:00:00.000Z");
  const readyAllocator = createReadyAllocator();
  const allocator: typeof readyAllocator = {
    ...readyAllocator,
    stopSurface: (request) =>
      request.surfaceId === "surface_1"
        ? Promise.reject(new Error("allocator stop failed"))
        : readyAllocator.stopSurface(request),
  };
  const manager = createDynamicManager({ now: () => now, surfaceCap: 2 });
  const browserSurfaceLeaseStore = createMemoryBrowserSurfaceLeaseStore();
  const { controller } = setup(t, { browserSurfaceAllocator: allocator, browserSurfaceLeaseStore, manager });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_partial_first",
  });
  await controller.runNow("other-managed", {
    manifest: DISTINCT_PROFILE_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_sweep_partial_second",
  });
  await controller.drainActiveRuns(1000);
  assert.equal(manager.getSurface("surface_1")?.health, "ready");
  assert.equal(manager.getSurface("surface_2")?.health, "ready");

  now = new Date("2026-05-12T12:10:01.000Z");
  await controller.sweepBrowserSurfaceLeases();

  // surface_1's stop fails first; surface_2 is still stopped and persisted.
  assert.equal(manager.getSurface("surface_1")?.health, "ready");
  assert.equal((await browserSurfaceLeaseStore.getSurface("surface_1"))?.health, "ready");
  assert.equal(manager.getSurface("surface_2"), undefined);
  assert.equal((await browserSurfaceLeaseStore.getSurface("surface_2"))?.health, "stopping");
});

// Covers the race where a run acquires while idle cleanup has claimed a surface
// for stopping: the claimed surface must not be leased until its stop settles.
test("a run acquiring during a pending idle stop does not lease the stopping surface", async (t) => {
  let now = new Date("2026-05-12T12:00:00.000Z");
  const readyAllocator = createReadyAllocator();
  let releaseStop: () => void = () => undefined;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  let signalStopStarted: () => void = () => undefined;
  const stopStarted = new Promise<void>((resolve) => {
    signalStopStarted = resolve;
  });
  const allocator: typeof readyAllocator = {
    ...readyAllocator,
    stopSurface: async (request) => {
      signalStopStarted();
      await stopGate;
      return readyAllocator.stopSurface(request);
    },
  };
  let releaseSecond: () => void = () => undefined;
  const runConnectorImpl = (opts: RuntimeRunConnectorOptions) => {
    if (opts.runId === "run_inflight_second") {
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        releaseSecond = () =>
          resolve({ checkpoint_summary: null, records_emitted: 0, state: null, status: "succeeded" });
      });
    }
    return Promise.resolve<RuntimeRunConnectorResult>({
      checkpoint_summary: null,
      records_emitted: 0,
      state: null,
      status: "succeeded",
    });
  };
  const manager = createDynamicManager({ now: () => now, surfaceCap: 2 });
  const browserSurfaceLeaseStore = createMemoryBrowserSurfaceLeaseStore();
  const { calls, controller } = setup(t, {
    browserSurfaceAllocator: allocator,
    browserSurfaceLeaseStore,
    manager,
    runConnectorImpl,
  });

  await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_inflight_first",
  });
  await controller.drainActiveRuns(1000);
  assert.equal(manager.getSurface("surface_1")?.health, "ready");

  now = new Date("2026-05-12T12:10:01.000Z");
  const sweep = controller.sweepBrowserSurfaceLeases();
  await stopStarted;

  // Same profile key, so surface_1 is the only surface the new run could reuse.
  // It is claimed for stopping, so the new run must get surface_2 instead.
  const second = await controller.runNow("managed", {
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_inflight_second",
  });
  assert.equal(second.status, "started");
  await waitFor(() => calls.runConnector === 2, "second run should spawn while the stop is pending");
  assert.equal(manager.getLease("lease_2")?.surface_id, "surface_2");
  assert.equal(manager.getSurface("surface_2")?.active_lease_id, "lease_2");
  assert.equal(manager.getSurface("surface_1")?.active_lease_id, undefined);

  releaseStop();
  await sweep;
  assert.equal(manager.getSurface("surface_1"), undefined);
  assert.equal((await browserSurfaceLeaseStore.getSurface("surface_1"))?.health, "stopping");
  assert.equal(manager.getSurface("surface_2")?.active_lease_id, "lease_2");

  releaseSecond();
  await controller.drainActiveRuns(1000);
  assert.equal((await browserSurfaceLeaseStore.getLease("lease_2"))?.status, "released");
  assert.equal(manager.getSurface("surface_2")?.active_lease_id, undefined);
});

test("boot and periodic ready refresh survive durable reload before dispatch", async () => {
  for (const health of ["ready", "unhealthy"] as const) {
    for (const phase of ["boot", "periodic"] as const) {
      const initial: BrowserSurfaceWithPersistenceMetadata = {
        surface_id: "refresh-surface",
        backend: "neko",
        connector_id: "managed",
        profile_key: "managed-profile",
        health,
        container_id: "prior-container",
        cdp_url: "http://prior:9223/",
        stream_base_url: "http://prior:8080/neko",
        window_settle_endpoint: "http://prior:8080/window-settle",
        allocator_metadata: { container_name: "prior", host_port: "31001" },
        created_at: "2026-05-12T12:00:00.000Z",
        last_used_at: "2026-05-12T12:00:00.000Z",
      };
      const replacement: BrowserSurfaceWithPersistenceMetadata = {
        ...initial,
        health: "ready",
        container_id: "replacement-container",
        cdp_url: "http://replacement:9223/",
        stream_base_url: "http://replacement:8080/neko",
        window_settle_endpoint: "http://replacement:8080/window-settle",
        allocator_metadata: { container_name: "replacement", host_port: "31002" },
      };
      const store = createMemoryBrowserSurfaceLeaseStore({ surfaces: [initial] });
      const manager = createManager({ initialSurfaces: [initial], staticProfileKey: undefined });
      let statusCalls = 0;
      const create = (leaseManager: BrowserSurfaceLeaseManager) =>
        createBrowserSurfaceManager({
          activeRunInteractions: new Map(),
          browserSurfaceAllocator: {
            ensureSurface: async () => {
              throw new Error("unexpected allocation");
            },
            getSurfaceStatus: async () => {
              statusCalls += 1;
              return replacement;
            },
            listSurfaces: async () => [replacement],
            stopSurface: async () => null,
          },
          browserSurfaceLeaseManager: leaseManager,
          browserSurfaceLeaseStore: store,
          browserSurfaceMidWaitPollIntervalMs: 0,
          browserSurfaceReadinessProbe: null,
          browserSurfaceReadinessTimeoutMs: undefined,
          browserSurfaceReplacementReceiptStore: null,
          listPersistedActiveRuns: async () => [],
          log: { warn: () => undefined },
          pendingBrowserSurfaceLaunches: new Map(),
          scheduleRun: () => undefined,
          startupControllerRunReconciliation: Promise.resolve(),
        });
      const controller = create(manager);
      if (phase === "boot") {
        await controller.reconcileBrowserSurfaceLeasesAfterBoot();
      } else {
        await controller.sweepBrowserSurfaceLeases();
      }
      const rows = await store.listSurfaces();
      assert.equal(rows[0]?.container_id, replacement.container_id);
      assert.deepEqual(rows[0]?.allocator_metadata, replacement.allocator_metadata);
      const reloaded = createManager({ initialSurfaces: rows, staticProfileKey: undefined });
      const refreshed = create(reloaded);
      const observedCalls = statusCalls;
      const acquired = await refreshed.acquireManagedBrowserSurfaceForRun({
        automationMetadata: { automation_mode: "manual_only", automation_summary: "", trigger_kind: "retry" },
        connectorId: "managed",
        connectorInstanceId: "managed",
        manifest: MANIFEST,
        options: {},
        runId: "refresh-run",
        traceContext: createTraceContext(),
      });
      assert.equal(acquired.kind, "ready");
      if (acquired.kind !== "ready" || !acquired.lease) {
        throw new Error("missing ready lease");
      }
      assert.equal(acquired.lease.surface_id, initial.surface_id);
      assert.ok(acquired.lease.surface_id);
      const bound = reloaded.getSurface(acquired.lease.surface_id);
      assert.equal(bound?.container_id, replacement.container_id);
      assert.equal(
        (bound as BrowserSurfaceWithPersistenceMetadata | undefined)?.window_settle_endpoint,
        replacement.window_settle_endpoint
      );
      assert.equal(bound?.created_at, initial.created_at);
      assert.equal(acquired.env?.PDPP_BROWSER_SURFACE_REMOTE_CDP_URL, replacement.cdp_url);
      assert.equal(acquired.env?.PDPP_BROWSER_SURFACE_STREAM_BASE_URL, replacement.stream_base_url);
      assert.equal(store.surfaces.get(acquired.lease.surface_id)?.active_lease_id, acquired.lease.lease_id);
      assert.equal(statusCalls, observedCalls);
    }
  }
});

test("a surface persisted as retained reloads without the flag and idle cleanup stops it", async (t) => {
  // Builds that loaded the old ChatGPT retention rule wrote retained = 1.
  // Restoring that flag would keep the surface running past the idle TTL forever.
  closeDb();
  const path = tempDbPath();
  initDb(path);
  t.after(() => closeDb());
  const surface: BrowserSurfaceWithPersistenceMetadata = {
    surface_id: "persisted-refresh",
    backend: "neko",
    connector_id: "managed",
    profile_key: "managed-profile",
    health: "ready",
    cdp_url: "http://replacement:9223/",
    stream_base_url: "http://replacement:8080/neko",
    window_settle_endpoint: "http://replacement:8080/window-settle",
    allocator_metadata: { container_name: "replacement", host_port: "31002" },
    retained: true,
    created_at: "2026-05-12T12:00:00.000Z",
    last_used_at: "2026-05-12T12:00:00.000Z",
  };
  await createSqliteBrowserSurfaceLeaseStore().upsertSurface(surface);
  getDb().prepare("UPDATE browser_surfaces SET retained = 1 WHERE surface_id = ?").run(surface.surface_id);
  closeDb();
  initDb(path);
  const reloaded = await createSqliteBrowserSurfaceLeaseStore().getSurface(surface.surface_id);
  const { retained: _retained, ...unretained } = surface;
  assert.deepEqual(reloaded, { ...unretained, container_name: "replacement" });
  assert.ok(reloaded);
  const manager = createDynamicManager({ initialSurfaces: [reloaded], now: () => new Date("2026-05-13T12:00:00Z") });
  const allocator = createReadyAllocator();
  await manager.cleanupIdleSurfaces(allocator);
  assert.deepEqual(
    allocator.stopRequests.map((request) => ({ reason: request.reason, surfaceId: request.surfaceId })),
    [{ reason: "idle_ttl", surfaceId: surface.surface_id }]
  );
});

function createReadyRefreshFixture() {
  const initial: BrowserSurfaceWithPersistenceMetadata = {
    surface_id: "refresh-race-surface",
    backend: "neko",
    connector_id: "managed",
    profile_key: "managed-profile",
    health: "ready",
    container_id: "old-container",
    cdp_url: "http://old:9223/",
    stream_base_url: "http://old:8080/neko",
    created_at: "2026-05-12T12:00:00.000Z",
    last_used_at: "2026-05-12T12:00:00.000Z",
  };
  const replacement: BrowserSurfaceWithPersistenceMetadata = {
    ...initial,
    container_id: "new-container",
    cdp_url: "http://new:9223/",
    stream_base_url: "http://new:8080/neko",
  };
  const store = createMemoryBrowserSurfaceLeaseStore({ surfaces: [initial] });
  const leaseManager = createDynamicManager({ initialSurfaces: [initial] });
  const activeRunIds = new Set<string>();
  const allocator: BrowserSurfaceAllocator = {
    ensureSurface: async () => { throw new Error("unexpected allocation"); },
    getSurfaceStatus: async () => replacement,
    listSurfaces: async () => [replacement],
    stopSurface: async () => null,
  };
  const manager = createBrowserSurfaceManager({
    activeRunInteractions: new Map(),
    browserSurfaceAllocator: allocator,
    browserSurfaceLeaseManager: leaseManager,
    browserSurfaceLeaseStore: store,
    browserSurfaceMidWaitPollIntervalMs: 0,
    browserSurfaceReadinessProbe: null,
    browserSurfaceReadinessTimeoutMs: undefined,
    browserSurfaceReplacementReceiptStore: null,
    listPersistedActiveRuns: async () => [...activeRunIds].map((run_id) => ({ run_id })),
    log: { warn: () => undefined },
    pendingBrowserSurfaceLaunches: new Map(),
    scheduleRun: () => undefined,
    startupControllerRunReconciliation: Promise.resolve(),
  });
  const acquire = (runId: string) => manager.acquireManagedBrowserSurfaceForRun({
    automationMetadata: { automation_mode: "manual_only", automation_summary: "", trigger_kind: "retry" },
    connectorId: "managed",
    connectorInstanceId: "managed",
    manifest: MANIFEST,
    options: {},
    runId,
    traceContext: createTraceContext(),
  });
  return { acquire, activeRunIds, allocator, initial, leaseManager, manager, replacement, store };
}

test("boot refreshes a surface after releasing its dead-run lease before the first acquire", async () => {
  const f = createReadyRefreshFixture();
  const prior = await f.acquire("dead-run");
  assert.equal(prior.kind, "ready");
  if (prior.kind !== "ready" || !prior.lease) throw new Error("expected prior lease");
  assert.equal(f.store.surfaces.get(f.initial.surface_id)?.active_lease_id, prior.lease.lease_id);
  await f.manager.reconcileBrowserSurfaceLeasesAfterBoot();
  assert.equal(f.store.leases.get(prior.lease.lease_id)?.status, "released");
  assert.equal(f.store.surfaces.get(f.initial.surface_id)?.container_id, f.replacement.container_id);
  const acquired = await f.acquire("after-boot");
  assert.equal(acquired.kind, "ready");
  if (acquired.kind !== "ready" || !acquired.lease) throw new Error("expected ready lease");
  assert.equal(acquired.lease.surface_id, f.initial.surface_id);
  assert.ok(acquired.lease.fencing_token > prior.lease.fencing_token);
  assert.equal(acquired.env?.PDPP_BROWSER_SURFACE_REMOTE_CDP_URL, f.replacement.cdp_url);
  assert.equal(f.store.surfaces.get(acquired.lease.surface_id)?.active_lease_id, acquired.lease.lease_id);
});

test("boot does not retarget a retained active run or change its lease fencing", async () => {
  const f = createReadyRefreshFixture();
  const acquired = await f.acquire("live-run");
  if (acquired.kind !== "ready" || !acquired.lease) throw new Error("expected ready lease");
  f.activeRunIds.add("live-run");
  const prior = structuredClone(f.leaseManager.getLease(acquired.lease.lease_id));
  await f.manager.reconcileBrowserSurfaceLeasesAfterBoot();
  assert.deepEqual(f.leaseManager.getLease(acquired.lease.lease_id), prior);
  assert.equal(f.leaseManager.getSurface(f.initial.surface_id)?.container_id, f.initial.container_id);
  assert.equal(f.store.surfaces.get(f.initial.surface_id)?.container_id, f.initial.container_id);
  assert.equal(f.store.surfaces.get(f.initial.surface_id)?.active_lease_id, acquired.lease.lease_id);
});

test("acquire joins a pending allocator observation before selecting its runtime", async () => {
  const f = createReadyRefreshFixture();
  let enter: () => void = () => undefined;
  let resume: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  f.allocator.getSurfaceStatus = async () => { enter(); await gate; return f.replacement; };
  const sweep = f.manager.sweepBrowserSurfaceLeases();
  await entered;
  const acquire = f.acquire("joined-run");
  resume();
  await sweep;
  const acquired = await acquire;
  assert.equal(acquired.kind, "ready");
  if (acquired.kind !== "ready" || !acquired.lease) throw new Error("expected ready lease");
  const surfaceId = acquired.lease.surface_id;
  assert.ok(surfaceId);
  assert.equal(f.leaseManager.getSurface(surfaceId)?.container_id, f.replacement.container_id);
  assert.equal(f.store.surfaces.get(surfaceId)?.container_id, f.replacement.container_id);
  assert.equal(acquired.env?.PDPP_BROWSER_SURFACE_REMOTE_CDP_URL, f.replacement.cdp_url);
});

test("a transient refresh-only write failure recovers through acquisition's own durable write", async () => {
  const f = createReadyRefreshFixture();
  const upsert = f.store.upsertSurface.bind(f.store);
  let failed = false;
  f.store.upsertSurface = (surface) => {
    if (!failed) { failed = true; return Promise.reject(new Error("transient refresh write failure")); }
    return upsert(surface);
  };
  await f.manager.sweepBrowserSurfaceLeases();
  assert.equal(failed, true);
  assert.equal(f.store.surfaces.get(f.initial.surface_id)?.container_id, f.initial.container_id);
  const acquired = await f.acquire("store-recovered");
  assert.equal(acquired.kind, "ready");
  if (acquired.kind !== "ready" || !acquired.lease) throw new Error("expected ready lease");
  const surfaceId = acquired.lease.surface_id;
  assert.ok(surfaceId);
  assert.equal(acquired.env?.PDPP_BROWSER_SURFACE_REMOTE_CDP_URL, f.replacement.cdp_url);
  assert.equal(f.store.surfaces.get(surfaceId)?.container_id, f.replacement.container_id);
  assert.equal(f.store.surfaces.get(surfaceId)?.active_lease_id, acquired.lease.lease_id);
});

test("refresh queued behind a release persists current authority with asynchronous transactions", async () => {
  const f = createReadyRefreshFixture();
  const first = await f.acquire("first-run");
  if (first.kind !== "ready" || !first.lease) throw new Error("expected ready lease");
  let enter: () => void = () => undefined;
  let resume: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const upsert = f.store.upsertSurface.bind(f.store);
  let once = true;
  f.store.upsertSurface = async (surface) => {
    if (once && !surface.active_lease_id) { once = false; enter(); await gate; }
    return upsert(surface);
  };
  // The fake store deliberately does not serialize transactions itself.
  const release = f.manager.releaseLease(first.lease, "managed", "first-run", createTraceContext());
  await entered;
  const sweep = f.manager.sweepBrowserSurfaceLeases();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.leaseManager.getSurface(f.initial.surface_id)?.container_id, f.replacement.container_id);
  const newer = f.leaseManager.acquire({
    connectorId: "managed", profileKey: f.initial.profile_key, runId: "concurrent-lease",
  });
  assert.equal(newer.lease.status, "leased");
  resume();
  await Promise.all([release, sweep]);
  const row = f.store.surfaces.get(f.initial.surface_id);
  assert.equal(row?.container_id, f.replacement.container_id);
  assert.equal(row?.active_lease_id, newer.lease.lease_id);
  assert.ok(newer.lease.fencing_token > first.lease.fencing_token);
  assert.equal(f.store.leases.get(first.lease.lease_id)?.status, "released");
});
