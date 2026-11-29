// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { BrowserSurfaceManagerDeps } from "../runtime/browser-surface/run-coordinator.ts";

type LeaseEvent = { event_type: string; status: string; data: Record<string, unknown> };
const fixtures = globalThis as typeof globalThis & { bootReleaseFixtureEvents?: LeaseEvent[] };
const coordinator = new URL("../runtime/browser-surface/run-coordinator.ts", import.meta.url);
const spine = "data:text/javascript," + encodeURIComponent(`
  export function createTraceContext() { return { trace_id: "trace-fixture", scenario_id: "scenario-fixture" }; }
  export async function emitSpineEvent(event) { globalThis.bootReleaseFixtureEvents.push(event); }
`);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === coordinator.href && specifier === "../../lib/spine.ts") {
      return { url: spine, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { createBrowserSurfaceManager } = await import("../runtime/browser-surface/run-coordinator.ts").finally(() => hooks.deregister());

async function reconcile(hostAcknowledges: boolean) {
  const released = {
    lease_id: "lease-fixture",
    connector_id: "fixture-connector",
    connector_instance_id: "connection-fixture",
    run_id: "run-fixture",
    status: "released" as const,
    surface_id: null,
  };
  const writes: string[] = [], requests: string[] = [];
  const events: LeaseEvent[] = [];
  fixtures.bootReleaseFixtureEvents = events;
  const leaseStore = {
    withLeaseTransaction: async (write: (store: { upsertLease: (lease: typeof released) => Promise<void> }) => Promise<void>) =>
      write({ upsertLease: async (lease) => { writes.push(lease.status); } }),
  };
  const manager = createBrowserSurfaceManager({
    activeRunInteractions: new Map(),
    browserSurfaceAllocator: {
      releaseRun: async (runId: string) => {
        requests.push(runId);
        if (!hostAcknowledges) throw new Error("fixture host unavailable");
      },
    } as unknown as NonNullable<BrowserSurfaceManagerDeps["browserSurfaceAllocator"]>,
    browserSurfaceLeaseManager: {
      reconcileAfterRestart: () => ({ released: [released], expired: [], deferred: [], surfaceFailed: [] }),
      reconcileSurfacesWithAllocator: async () => ({ downgraded: [], evicted: [], refreshed: [] }),
      listLeases: () => [],
      listSurfaces: () => [],
    } as unknown as NonNullable<BrowserSurfaceManagerDeps["browserSurfaceLeaseManager"]>,
    browserSurfaceLeaseStore: leaseStore as unknown as NonNullable<BrowserSurfaceManagerDeps["browserSurfaceLeaseStore"]>,
    browserSurfaceMidWaitPollIntervalMs: undefined,
    browserSurfaceReadinessProbe: null,
    browserSurfaceReadinessTimeoutMs: undefined,
    browserSurfaceReplacementReceiptStore: null,
    listPersistedActiveRuns: async () => [{ run_id: released.run_id, connector_instance_id: released.connector_instance_id }],
    log: {},
    pendingBrowserSurfaceLaunches: new Map(),
    scheduleRun: () => assert.fail("no run should launch"),
    startupControllerRunReconciliation: Promise.resolve(),
  });
  try {
    await manager.reconcileBrowserSurfaceLeasesAfterBoot();
  } finally {
    delete fixtures.bootReleaseFixtureEvents;
  }
  assert.deepEqual(requests, [released.run_id]);
  assert.deepEqual(writes, ["released"]);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event?.event_type, "run.browser_surface_released");
  assert.equal(event?.status, "released");
  assert.doesNotMatch(JSON.stringify(event), /fixture host unavailable/u);
  return event?.data.host_release;
}

test("boot reports local release and unacknowledged allocator release separately", async () => {
  assert.equal(await reconcile(false), "unacknowledged");
});

test("boot reports an acknowledged allocator release", async () => {
  assert.equal(await reconcile(true), "acknowledged");
});
