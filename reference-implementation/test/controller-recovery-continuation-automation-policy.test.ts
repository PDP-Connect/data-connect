// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { BrowserSurfaceLeaseManager, DEFAULT_NEKO_PRIORITY_RANKS } from "@opendatalabs/remote-surface/leases";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ControllerOptions } from "../runtime/controller.ts";
import {
  __resetControllerInteractionStateForTests,
  createController,
} from "../runtime/controller.ts";
import type { RuntimeRunConnectorOptions } from "../runtime/index.ts";
import { seedPreRegisteredClients } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { createSqliteBrowserSurfaceLeaseStore } from "../server/stores/browser-surface-lease-store.ts";
import { DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS } from "../server/reference-local-defaults.ts";

// The recovery continuation must honor the connector manifest's automation
// policy: no unattended manual-only relaunch.
//
// A recovery continuation (`maybeContinueRecoveryAfterProgress`, controller.ts)
// is started by the CONTROLLER after a run makes durable detail-gap progress.
// It is not an owner gesture — it is minted with `triggerKind: "manual"` only so
// it inherits manual-run admission. Before this gate it self-chained for every
// connector, up to MAX_RECOVERY_CONTINUATION_ENVELOPES envelopes, regardless of
// what the manifest declared about background refresh.
//
// For a connector whose manifest declares `recommended_mode: "manual"` with
// `background_safe: false` and `interaction_posture: "otp_likely"` — the shape
// of the real `chase` manifest in packages/polyfill-connectors — each envelope
// costs the owner an unprompted one-time passcode on their phone for a session
// they never started.
//
// The gate reuses `getScheduleIneligibilityReason`, the same predicate the
// schedule API and the scheduler's runnable-set filter use, so there is exactly
// one definition of "this manifest forbids automatic runs".
//
// Scope note: withholding the continuation is the whole behavior under test.
// These cases assert that no second connector invocation happens and that
// owner-visible attention state is left alone — the run succeeded and no
// interaction failed, so there is nothing to report by default.
//
// Harness mirrors controller-run-now-state-namespace.test.ts: real DB, fake
// admission, a stubbed `runConnectorImpl` that captures the opts each connector
// child would receive, and a read-count-scripted detail-gap store.

const CONNECTOR = "amazon";
const CONNECTION = "cin_policy_recovery";

/** Manifest capabilities shaped like the real `chase` polyfill manifest: a bank that must never refresh in the background. */
const MANUAL_ONLY_REFRESH_POLICY = {
  background_safe: false,
  interaction_posture: "otp_likely",
  rationale: "Requires OTP and short-lived browser sessions; never refresh in the background.",
  recommended_mode: "manual",
};

/** The permissive counterpart: a connector the owner's manifest says is safe to refresh unattended. */
const AUTOMATIC_REFRESH_POLICY = {
  background_safe: true,
  interaction_posture: "none",
  rationale: "Read-only order history over a durable session; safe to refresh unattended.",
  recommended_mode: "automatic",
};

/**
 * A manifest that the REAL registration path accepts.
 *
 * `streams` must be a non-empty array of valid stream shapes and a declared
 * `refresh_policy` must carry a `rationale` -- `validateConnectorManifest`
 * enforces both. An earlier revision of this fixture used `streams: []` and
 * seeded the `connectors` row with raw SQL, which bypassed validation. That
 * made the fixture unrepresentative: the controller now resolves current
 * policy by reading the registry back, and a manifest that real registration
 * would have refused cannot stand in for one an owner actually registered.
 */
function manifestWithRefreshPolicy(refreshPolicy: Record<string, unknown> | null) {
  return {
    connector_id: CONNECTOR,
    name: "Amazon",
    runtime_requirements: { bindings: { browser: { required: true } } },
    streams: [{ name: "orders", primary_key: ["id"], schema: { properties: { id: { type: "string" } } } }],
    version: "1.0.0",
    ...(refreshPolicy ? { capabilities: { refresh_policy: refreshPolicy } } : {}),
  };
}

function freshDb(t: TestContext) {
  closeDb();
  const dir = mkdtempSync(join(tmpdir(), "pdpp-recovery-automation-policy-"));
  t.after(() => {
    try {
      __resetControllerInteractionStateForTests();
      closeDb();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  initDb(join(dir, "pdpp.sqlite"));
  __resetControllerInteractionStateForTests();
}

interface PendingDetailGapRowFixture {
  readonly attempt_count?: number | null;
  readonly connector_id?: string | null;
  readonly connector_instance_id?: string | null;
  readonly last_error?: { readonly class?: unknown } | null;
  readonly next_attempt_after?: string | null;
  readonly reason?: string | null;
  readonly status?: string | null;
  readonly stream?: string | null;
  readonly updated_at?: string | null;
}

interface DetailGapReadStoreFixture {
  listPendingGapsForConnector: (connectorId: string) => readonly PendingDetailGapRowFixture[] | Promise<readonly PendingDetailGapRowFixture[]>;
  listPendingGapsForConnectorInstance?: (
    connectorId: string,
    connectorInstanceId: string
  ) => readonly PendingDetailGapRowFixture[] | Promise<readonly PendingDetailGapRowFixture[]>;
}

function fakeAdmitRunConnection(): (input: {
  connectorId: string;
  connectorInstanceId: string | null;
  ownerSubjectId: string | null;
}) => Promise<{ connectorId: string; connectorInstanceId: string; ownerSubjectId: string }> {
  return ({ connectorId, connectorInstanceId, ownerSubjectId: requestedOwnerSubjectId }) => {
    const ownerSubjectId = requestedOwnerSubjectId || "owner_local";
    const exactId = connectorInstanceId ?? `cin_${ownerSubjectId}_${connectorId.replace(/[^a-z0-9]+/gi, "_")}`;
    return Promise.resolve({ connectorId, connectorInstanceId: exactId, ownerSubjectId });
  };
}

function makeController(
  calls: RuntimeRunConnectorOptions[],
  overrides: {
    detailGapStore?: DetailGapReadStoreFixture;
    options?: Partial<ControllerOptions>;
    runConnectorImpl?: ControllerOptions["runConnectorImpl"];
    warnings?: string[];
  } = {}
) {
  return createController({
    ...overrides.options,
    admitRunConnection: fakeAdmitRunConnection(),
    connectorPathResolver: () => "/tmp/connector.ts",
    ...(overrides.detailGapStore ? { detailGapStore: overrides.detailGapStore } : {}),
    logger: { error: () => undefined, warn: message => { overrides.warnings?.push(String(message)); } },
    ownerSubjectId: "owner_1",
    runConnectorImpl:
      overrides.runConnectorImpl ||
      ((opts) => {
        calls.push(opts);
        return Promise.resolve({ records_emitted: 0, status: "succeeded" });
      }),
  });
}

async function drainUntilIdle(controller: ReturnType<typeof createController>, limit = 5) {
  for await (const _ of Array.from({ length: limit })) {
    const summary = await controller.drainActiveRuns(1000);
    if (summary.drained === 0 && summary.timedOut === 0) {
      return;
    }
  }
  throw new Error("controller did not become idle");
}

/** A pending gap that is non-pressure recovery work and admissible right now: `nextDetailTurnAt` answers now. */
function pendingRecoveryGap(): PendingDetailGapRowFixture {
  return {
    attempt_count: 1,
    connector_id: CONNECTOR,
    connector_instance_id: CONNECTION,
    last_error: { class: "run_cap_deferred" },
    next_attempt_after: null,
    reason: "retry_exhausted",
    status: "pending",
    stream: "order_items",
    updated_at: "2026-07-07T21:00:00.000Z",
  };
}

/** Read-count-scripted gap store; the last entry is reused once the script runs out. */
function detailGapStoreForContinuation(
  rowsByCall: readonly (readonly PendingDetailGapRowFixture[])[]
): DetailGapReadStoreFixture {
  let instanceReadCount = 0;
  return {
    listPendingGapsForConnector: () => [],
    listPendingGapsForConnectorInstance: () => {
      const rows = rowsByCall[Math.min(instanceReadCount, rowsByCall.length - 1)] || [];
      instanceReadCount += 1;
      return rows;
    },
  };
}

/** The connection the pending details belong to. */
function seedRecoveryConnection(manifest: Record<string, unknown>) {
  const now = new Date().toISOString();
  getDb()
    .prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)")
    .run(CONNECTOR, JSON.stringify(manifest), now);
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, 'owner_1', ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(CONNECTION, CONNECTOR, CONNECTION, now, now);
}

/**
 * Drives one root run that makes durable detail-gap progress — the exact
 * precondition `maybeContinueRecoveryAfterProgress` requires before it would
 * self-chain — and returns every connector invocation the controller made.
 */
async function runRootWithDurableProgress(manifest: Record<string, unknown>) {
  seedRecoveryConnection(manifest);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    // The first run's continuation check and the continuation's own admission see
    // a pending gap; any later read sees none, so a continuation that does start
    // stops at depth 1 rather than chaining further.
    detailGapStore: detailGapStoreForContinuation([[pendingRecoveryGap()], [pendingRecoveryGap()], []]),
    runConnectorImpl: (opts) => {
      calls.push(opts);
      if (calls.length === 1) {
        return Promise.resolve({
          detail_gaps: [{ gap_id: "gap_recovered", status: "recovered", stream: "order_items" }],
          records_emitted: 1,
          status: "succeeded",
        });
      }
      return Promise.resolve({ detail_gaps: [], records_emitted: 0, status: "succeeded" });
    },
  });

  await controller.runNow(CONNECTOR, {
    connectorInstanceId: CONNECTION,
    manifest,
    ownerToken: "owner-token",
    runId: "run_policy_root",
  });
  await drainUntilIdle(controller);
  return calls;
}

test("a manual-only connector does not self-chain a recovery continuation", async (t) => {
  freshDb(t);

  const calls = await runRootWithDurableProgress(manifestWithRefreshPolicy(MANUAL_ONLY_REFRESH_POLICY));

  // Every precondition for a continuation held: the run succeeded, it resolved
  // a detail gap durably, the depth budget was untouched, another eligible gap
  // was pending, and no continuation had run recently. The ONLY thing stopping
  // a second envelope is the manifest automation policy.
  assert.equal(calls.length, 1, "manual-only connector must not launch an unattended recovery continuation");
});

test("an automatic-mode connector still self-chains a recovery continuation", async (t) => {
  freshDb(t);

  const calls = await runRootWithDurableProgress(manifestWithRefreshPolicy(AUTOMATIC_REFRESH_POLICY));

  assert.equal(calls.length, 2, "background-safe connector must keep draining recovery work unattended");
  assert.equal(calls[1]?.connectorInstanceId, CONNECTION);
  assert.equal(calls[1]?.recoveryOnly, true);
  assert.equal(calls[1]?.triggerKind, "manual");
});

test("a connector with no declared refresh policy still self-chains", async (t) => {
  freshDb(t);

  // `automaticIneligibilityReason(null)` is null: the gate only withholds on an
  // explicit manifest declaration, so connectors that predate `refresh_policy`
  // keep their existing behavior rather than silently losing recovery drain.
  const calls = await runRootWithDurableProgress(manifestWithRefreshPolicy(null));

  assert.equal(calls.length, 2, "absent refresh_policy must not be read as manual-only");
});

test("a paused connector does not self-chain a recovery continuation", async (t) => {
  freshDb(t);

  const calls = await runRootWithDurableProgress(manifestWithRefreshPolicy({ rationale: "Owner paused refresh.", recommended_mode: "paused" }));

  assert.equal(calls.length, 1, "paused connector must not launch an unattended recovery continuation");
});

test("recommended_mode manual with an explicit background_safe opt-in still self-chains", async (t) => {
  freshDb(t);

  // `policyBlocksScheduledRuns` treats `recommended_mode: "manual"` as blocking
  // only "until background_safe=true is declared". A manifest that declares it
  // has made the unattended-refresh call explicitly, so the gate defers to it.
  const calls = await runRootWithDurableProgress(
    manifestWithRefreshPolicy({
      background_safe: true,
      rationale: "Owner prefers manual runs but allows background refresh.",
      recommended_mode: "manual",
    })
  );

  assert.equal(calls.length, 2, "an explicit background_safe:true opt-in must be honored");
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function waitUntil(ready: () => boolean, message: () => string) {
  const until = performance.now() + 2_000;
  while (!ready()) {
    assert.ok(performance.now() < until, message());
    // biome-ignore lint/performance/noAwaitInLoops: The admitted run completes on a later turn.
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

const successfulPart = { records_emitted: 1, status: "succeeded" as const };
const moreHistory = { ...successfulPart, history_continuation: { applied: 1, moved: true, slowedDown: false, streams: [] } };

async function startHistoryFixture(t: TestContext, interval = 60) {
  freshDb(t);
  const manifest = manifestWithRefreshPolicy({ ...AUTOMATIC_REFRESH_POLICY, minimum_interval_seconds: interval });
  seedRecoveryConnection(manifest);
  await seedPreRegisteredClients(DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS.map(client => ({ ...client, metadata: { ...client.metadata } })));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  return t.mock.method(globalThis, "setTimeout");
}

test("a history tail obeys an updated interval and hands off once after a late cleanup", { timeout: 7_000 }, async (t) => {
  const timers = await startHistoryFixture(t);
  const spaced = (ms: number) => timers.mock.calls.filter(call => call.arguments[1] === ms).length;
  const calls: RuntimeRunConnectorOptions[] = [];
  const warnings: string[] = [];
  const tailStarted = deferred<string>();
  const finishTail = deferred();
  const cleanupEntered = deferred();
  const finishCleanup = deferred();
  const detailLookup = deferred();
  const controller = makeController(calls, {
    warnings,
    options: {
      beforeRunCleanup: async ({ runId }) => {
        if (runId !== calls[1]?.runId) return;
        cleanupEntered.resolve();
        await finishCleanup.promise;
      },
    },
    detailGapStore: {
      listPendingGapsForConnector: () => [],
      listPendingGapsForConnectorInstance: () => {
        detailLookup.resolve();
        return [pendingRecoveryGap()];
      },
    },
    runConnectorImpl: async options => {
      calls.push(options);
      if (calls.length === 1) return moreHistory;
      if (calls.length === 2) {
        assert.ok(options.runId);
        tailStarted.resolve(options.runId);
        await finishTail.promise;
      }
      return successfulPart;
    },
  });
  t.after(() => { finishTail.resolve(); finishCleanup.resolve(); controller.stopHistoryContinuations(); });
  const root = await controller.runNow(CONNECTOR, {
    connectorInstanceId: CONNECTION, continueHistory: true, ownerToken: "owner-token",
  });
  await controller.awaitRun(root.run_id);
  assert.equal(controller.isContinuingHistory(CONNECTION), true);
  await waitUntil(() => spaced(60_000) === 1, () => "first follow-up was not armed");
  const updated = manifestWithRefreshPolicy({ ...AUTOMATIC_REFRESH_POLICY, minimum_interval_seconds: 120 });
  getDb().prepare("UPDATE connectors SET manifest = ? WHERE connector_id = ?").run(JSON.stringify(updated), CONNECTOR);

  t.mock.timers.tick(60_000);
  await waitUntil(() => spaced(60_000) === 2, () => warnings.join("\n") || "new interval did not rearm the timer");
  assert.equal(calls.length, 1, "the old timer must not launch under the new policy");
  t.mock.timers.tick(60_000);
  const terminal = controller.awaitRun(await tailStarted.promise);
  finishTail.resolve();
  await cleanupEntered.promise;
  await terminal;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(controller.isContinuingHistory(CONNECTION), true);
  assert.equal(calls.length, 2, "the other task observed settlement while cleanup was held");
  finishCleanup.resolve();
  await detailLookup.promise;
  await waitUntil(() => spaced(120_000) === 1, () => warnings.join("\n") || "details were not armed");
  t.mock.timers.tick(120_000);
  await waitUntil(() => calls.length >= 3 && !controller.isContinuingHistory(CONNECTION), () => warnings.join("\n"));
  assert.deepEqual(calls.map(({ recoveryOnly, stopBeforeAskingPerson }) => [recoveryOnly, stopBeforeAskingPerson]), [
    [false, false], [false, true], [true, true],
  ]);
  assert.equal(new Set(calls.map(call => call.cancelSignal)).size, 1);
});

for (const change of ["shutdown", "stop", "pause", "disconnect", "source update", "enabled schedule", "Sync now"] as const) {
  test(`history gives way to ${change} during detail lookup`, { timeout: 7_000 }, async (t) => {
    await startHistoryFixture(t);
    const calls: RuntimeRunConnectorOptions[] = [];
    const lookup = deferred();
    const gaps = deferred<readonly PendingDetailGapRowFixture[]>();
    let holdFirstLookup = true;
    const controller = makeController(calls, {
      detailGapStore: {
        listPendingGapsForConnector: () => [],
        listPendingGapsForConnectorInstance: () => {
          if (!holdFirstLookup) return [];
          holdFirstLookup = false;
          lookup.resolve();
          return gaps.promise;
        },
      },
      runConnectorImpl: async options => {
        calls.push(options);
        return successfulPart;
      },
    });
    t.after(() => { gaps.resolve([]); controller.stopHistoryContinuations(); });
    const root = await controller.runNow(CONNECTOR, {
      connectorInstanceId: CONNECTION, continueHistory: true, ownerToken: "owner-token",
    });
    await lookup.promise;
    switch (change) {
      case "shutdown":
        controller.stopHistoryContinuations();
        break;
      case "stop":
        assert.equal((await controller.cancelRun(root.run_id, "owner_1")).status, "cancel_requested");
        break;
      case "pause":
      case "disconnect":
        getDb().prepare("UPDATE connector_instances SET status = ? WHERE connector_instance_id = ?")
          .run(change === "pause" ? "paused" : "revoked", CONNECTION);
        break;
      case "source update":
        getDb().prepare("UPDATE connector_instances SET updated_at = ? WHERE connector_instance_id = ?")
          .run(new Date(Date.now() + 1).toISOString(), CONNECTION);
        break;
      case "enabled schedule":
        await controller.upsertSchedule(CONNECTOR, { enabled: true, interval_seconds: 120, jitter_seconds: 0 }, { connectorInstanceId: CONNECTION });
        break;
      case "Sync now": {
        const next = await controller.runNow(CONNECTOR, { connectorInstanceId: CONNECTION, ownerToken: "owner-token" });
        await controller.awaitRun(next.run_id);
        break;
      }
    }
    gaps.resolve([pendingRecoveryGap()]);
    await waitUntil(() => !controller.isContinuingHistory(CONNECTION), () => `history still owns the source after ${change}`);
    t.mock.timers.tick(120_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls.map(call => call.recoveryOnly), change === "Sync now" ? [false, false] : [false]);
  });
}

test("Stop lets Sync now start while a waiting detail step is checking for gaps", { timeout: 7_000 }, async (t) => {
  const timers = await startHistoryFixture(t);
  const calls: RuntimeRunConnectorOptions[] = [];
  const lookup = deferred();
  const gaps = deferred<readonly PendingDetailGapRowFixture[]>();
  let lookups = 0;
  const controller = makeController(calls, {
    detailGapStore: {
      listPendingGapsForConnector: () => [],
      listPendingGapsForConnectorInstance: () => {
        lookups++;
        if (lookups === 1) return [pendingRecoveryGap()];
        if (lookups === 2) {
          lookup.resolve();
          return gaps.promise;
        }
        return [];
      },
    },
    runConnectorImpl: async options => {
      calls.push(options);
      return successfulPart;
    },
  });
  t.after(() => { gaps.resolve([]); controller.stopHistoryContinuations(); });
  const root = await controller.runNow(CONNECTOR, {
    connectorInstanceId: CONNECTION, continueHistory: true, ownerToken: "owner-token",
  });
  await waitUntil(() => timers.mock.calls.some(call => call.arguments[1] === 60_000), () => "details were not armed");
  t.mock.timers.tick(60_000);
  await lookup.promise;
  assert.equal((await controller.cancelRun(root.run_id, "owner_1")).status, "cancel_requested");

  const replacement = controller.runNow(CONNECTOR, { connectorInstanceId: CONNECTION, ownerToken: "owner-token" });
  void replacement.catch(() => undefined);
  try {
    await waitUntil(() => calls.length === 2, () => "Sync now did not start while the detail lookup was held");
  } finally {
    gaps.resolve([pendingRecoveryGap()]);
  }
  const next = await replacement;
  assert.equal(next.status, "started");
  await controller.awaitRun(next.run_id);
  t.mock.timers.tick(120_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(call => [call.runId, call.recoveryOnly]), [[root.run_id, false], [next.run_id, false]]);
  assert.equal(controller.isContinuingHistory(CONNECTION), false);
});

test("a detail step promoted from a shared browser wait keeps its recovery permission and mode", { timeout: 7_000 }, async (t) => {
  const timers = await startHistoryFixture(t);
  const profileKey = `${CONNECTOR}:${CONNECTION}`;
  const manager = new BrowserSurfaceLeaseManager({
    config: {
      managedConnectors: new Set([CONNECTOR, "busy-source"]),
      surfaceCap: 1, staticProfileKey: profileKey, defaultPriorityClass: "background",
      idleTtlMs: 600_000, leaseWaitTimeoutMs: 300_000, priorityRanks: DEFAULT_NEKO_PRIORITY_RANKS,
      staticCdpHttpUrl: "http://127.0.0.1:9222/json/version", staticStreamBaseUrl: "http://127.0.0.1:8080", surfaceMode: "static",
    },
    now: () => new Date(),
  });
  const store = createSqliteBrowserSurfaceLeaseStore();
  const calls: RuntimeRunConnectorOptions[] = [];
  const warnings: string[] = [];
  const lookup = deferred();
  const controller = makeController(calls, {
    warnings, options: { browserSurfaceLeaseManager: manager, browserSurfaceLeaseStore: store },
    detailGapStore: {
      listPendingGapsForConnector: () => [],
      listPendingGapsForConnectorInstance: () => {
        lookup.resolve();
        return [pendingRecoveryGap()];
      },
    },
    runConnectorImpl: async options => {
      calls.push(options);
      return successfulPart;
    },
  });
  t.after(() => controller.stopHistoryContinuations());
  const root = await controller.runNow(CONNECTOR, { connectorInstanceId: CONNECTION, continueHistory: true, ownerToken: "owner-token" });
  assert.equal(root.status, "started", JSON.stringify(root));
  await lookup.promise;
  await waitUntil(() => timers.mock.calls.some(call => call.arguments[1] === 60_000), () => "details were not armed");
  const busy = manager.acquire({
    connectorId: "busy-source", runId: "busy-run", profileKey, surfaceSubjectId: CONNECTION, priorityClass: "interactive",
  });
  assert.equal(busy.lease.status, "leased");
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(60_000);
  const queued = () => manager.listLeases().find(lease => lease.status === "waiting_for_browser_surface");
  await waitUntil(() => Boolean(queued()) && controller.getActiveRun(CONNECTOR, { connectorInstanceId: CONNECTION }) === null, () => warnings.join("\n"));
  assert.equal(calls.length, 1);
  assert.equal(await store.getLease(queued()!.lease_id), null, "the wait cannot survive a process restart without its authority");
  await controller.cancelBrowserSurfaceRun("busy-run");
  await waitUntil(() => calls.length === 2 && !controller.isContinuingHistory(CONNECTION), () => warnings.join("\n"));
  assert.equal(calls[1]?.recoveryOnly, true);
  assert.equal(calls[1]?.stopBeforeAskingPerson, true);
});

test("a history interval above Node's timer limit stays pending at the first wakeup", async (t) => {
  freshDb(t);
  const manifest = manifestWithRefreshPolicy({ ...AUTOMATIC_REFRESH_POLICY, minimum_interval_seconds: 3_000_000 });
  seedRecoveryConnection(manifest);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    runConnectorImpl: async options => {
      calls.push(options);
      return { records_emitted: 1, status: "succeeded", history_continuation: { applied: 1, moved: true, slowedDown: false, streams: [] } };
    },
  });
  t.after(() => controller.stopHistoryContinuations());
  const root = await controller.runNow(CONNECTOR, {
    connectorInstanceId: CONNECTION, continueHistory: true, ownerToken: "owner-token",
  });
  await controller.awaitRun(root.run_id);
  t.mock.timers.tick(2 ** 31 - 1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(controller.isContinuingHistory(CONNECTION), true);
});
