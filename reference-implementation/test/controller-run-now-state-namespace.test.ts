// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ControllerOptions } from "../runtime/controller.ts";
import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import type { RuntimeRunConnectorOptions } from "../runtime/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { buildStoredCollectionScope } from "../server/local-collection-scope.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { getSyncState, putSyncState } from "../server/records.ts";
import { createSqliteConnectorDetailGapStore } from "../server/stores/connector-detail-gap-store.ts";
import { makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";
import { withConnectorLifecycleLock } from "../server/connector-lifecycle-lock.ts";


/** Asserts index i exists and returns it typed — avoids noUncheckedIndexedAccess churn on calls[i] throughout this file. */
function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item, `expected an element at index ${index}`);
  return item;
}

// Regression suite for the Amazon manual-Sync-Now full-refresh bug.
//
// A manual "Sync now" for connection `cin_…` started `collection_mode=full_refresh`
// even though that same connection already had durable Amazon `orders` state for
// 2005..2026. Root cause: `runNow` read prior state with
// `getSyncState(connectorId, { connectorInstanceId })`, but `getSyncState` keys
// storage off its *storage-target* (first) argument and ignores any
// `connectorInstanceId` option — so a bare `connectorId` string resolved to the
// default-account namespace, not the explicit connection. The controller saw an
// empty state and derived full_refresh.
//
// The fix makes connection-instance state a property of construction: `runNow`
// passes an explicit `{ connector_id, connector_instance_id }` storage target.
// These tests prove the controller hands the connection's own state to the
// connector run and defaults to incremental, and that default-namespace state
// can no longer satisfy an explicit connection run.
//
// Harness mirrors static-secret-controller-run-injection.test.js: a real DB +
// real `getSyncState` (imported by the controller from records.js) + a stubbed
// `runConnectorImpl` that captures the opts the connector child would receive.
// `state` and `collectionMode` are passed verbatim into `runConnectorImpl`
// (controller.ts runConnectorImpl({ …, state, collectionMode })), so asserting
// on the captured call proves the exact value the connector would scrape from.

const AMAZON = "amazon";
// `streams` is non-empty so the seeded row survives read-path validation.
// The recovery continuation resolves the CURRENT registered policy by reading
// this manifest back (see maybeContinueRecoveryAfterProgress) and fails closed
// when it cannot be parsed, so a manifest real registration would reject can no
// longer stand in for a registered one.
const AMAZON_MANIFEST = {
  connector_id: AMAZON,
  name: "Amazon",
  runtime_requirements: { bindings: { browser: { required: true } } },
  streams: [
    {
      name: "order_items",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
    },
  ],
  version: "1.0.0",
};

// Mirrors the durable owner-scoped Amazon state observed in the incident:
// stream-keyed `orders.years` with historical years frozen.
const SEEDED_ORDERS_STATE = {
  orders: {
    years: {
      2025: { frozen: true, last_scraped: "2026-04-01T00:00:00.000Z" },
      2026: { frozen: false, last_scraped: "2026-05-01T00:00:00.000Z" },
    },
  },
};

function freshDb(t: TestContext) {
  closeDb();
  const dir = mkdtempSync(join(tmpdir(), "pdpp-run-now-state-ns-"));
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
  readonly last_attempt_at?: string | null;
  readonly last_error?: { readonly class?: unknown } | null;
  readonly next_attempt_after?: string | null;
  readonly reason?: string | null;
  readonly retryable?: boolean | null;
  readonly status?: string | null;
  readonly stream?: string | null;
  readonly updated_at?: string | null;
}

interface DetailGapReadStoreFixture {
  listPendingGapsForConnector: (connectorId: string) => readonly PendingDetailGapRowFixture[];
  listPendingGapsForConnectorInstance?: (
    connectorId: string,
    connectorInstanceId: string
  ) => readonly PendingDetailGapRowFixture[];
}

interface MakeControllerOverrides {
  connectorPathResolver?: ControllerOptions["connectorPathResolver"];
  detailGapStore?: DetailGapReadStoreFixture;
  runConnectorImpl?: ControllerOptions["runConnectorImpl"];
}

// A minimal, production-shaped admission fixture: echoes back whatever
// connectorInstanceId the caller requested (each test in this file always
// passes an explicit one), falling back to a deterministic default-account id
// only when none is given — the same authority shape `admitOwnerRunConnection`
// enforces in production, without a real store.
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

function makeController(calls: RuntimeRunConnectorOptions[], overrides: MakeControllerOverrides = {}) {
  // No browserSurfaceLeaseManager: amazon runs without acquiring a managed
  // surface, so the stubbed runConnectorImpl is reached directly.
  return createController({
    admitRunConnection: fakeAdmitRunConnection(),
    connectorPathResolver: overrides.connectorPathResolver ?? (() => "/tmp/connector.ts"),
    ...(overrides.detailGapStore ? { detailGapStore: overrides.detailGapStore } : {}),
    logger: { error: () => undefined, warn: () => undefined },
    ownerSubjectId: "owner_1",
    runConnectorImpl:
      overrides.runConnectorImpl ||
      ((opts) => {
        calls.push(opts);
        return Promise.resolve({ records_emitted: 0, status: "succeeded" });
      }),
  });
}

test("manual run path resolution holds the connector database fence through admission", async (t) => {
  freshDb(t);
  let releaseResolution!: () => void;
  let resolutionStarted!: () => void;
  const resolutionGate = new Promise<void>((resolve) => (releaseResolution = resolve));
  const started = new Promise<void>((resolve) => (resolutionStarted = resolve));
  const controller = makeController([], {
    connectorPathResolver: async () => {
      resolutionStarted();
      await resolutionGate;
      return "/tmp/connector.ts";
    },
  });
  const run = controller.runNow(AMAZON, {
    connectorInstanceId: "cin_lock",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_lock",
  });
  let competingLockAcquired = false;
  const competingLock = withConnectorLifecycleLock("unused", AMAZON, async () => {
    competingLockAcquired = true;
  });
  try {
    await started;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(competingLockAcquired, false);
  } finally {
    releaseResolution();
  }
  await run;
  await competingLock;
  assert.equal(competingLockAcquired, true);
  await controller.drainActiveRuns(1000);
});

async function drainUntilIdle(controller: ReturnType<typeof createController>, limit = 5) {
  for await (const _ of Array.from({ length: limit })) {
    const summary = await controller.drainActiveRuns(1000);
    if (summary.drained === 0 && summary.timedOut === 0) {
      return;
    }
  }
  throw new Error("controller did not become idle");
}

function pendingRecoveryGap(overrides: Partial<PendingDetailGapRowFixture> = {}): PendingDetailGapRowFixture {
  return {
    attempt_count: 1,
    connector_id: AMAZON,
    connector_instance_id: "cin_recovery",
    last_error: { class: "run_cap_deferred" },
    next_attempt_after: null,
    reason: "retry_exhausted",
    status: "pending",
    stream: "order_items",
    updated_at: "2026-07-07T21:00:00.000Z",
    ...overrides,
  };
}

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

// The connection the pending details belong to.
function seedRecoveryConnection() {
  const now = new Date().toISOString();
  getDb()
    .prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)")
    .run(AMAZON, JSON.stringify(AMAZON_MANIFEST), now);
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES ('cin_recovery', 'owner_1', ?, 'x', 'active', 'account', 'cin_recovery', '{}', ?, ?, NULL)`
    )
    .run(AMAZON, now, now);
}

test("explicit connection state is handed to the connector run and yields incremental mode", async (t) => {
  freshDb(t);

  // Seed durable state under the explicit connection namespace (object target),
  // exactly as the state HTTP route / scheduler writes it.
  await putSyncState({ connector_id: AMAZON, connector_instance_id: "cin_explicit" }, SEEDED_ORDERS_STATE);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls);
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_explicit",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_explicit",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(calls.length, 1);
  // The connector child is handed the connection's OWN durable state...
  assert.deepEqual(at(calls, 0).state, SEEDED_ORDERS_STATE);
  // ...so a non-empty same-connection state defaults to incremental, not the
  // accidental full_refresh that re-planned every year 2005..2026.
  assert.equal(at(calls, 0).collectionMode, "incremental");
});

test("default-namespace state does NOT satisfy an explicit connection run", async (t) => {
  freshDb(t);

  // Seed state ONLY in the default-account namespace (bare connectorId string →
  // makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, …)).
  await putSyncState(AMAZON, SEEDED_ORDERS_STATE);

  // Sanity: the seed really landed in the default namespace, and the explicit
  // connection namespace is genuinely empty. (Guards against the seed silently
  // writing to the connection namespace and making the assertion vacuous.)
  const defaultId = makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, AMAZON);
  const defaultProjection = await getSyncState({
    connector_id: AMAZON,
    connector_instance_id: defaultId,
  });
  assert.deepEqual(defaultProjection.state, SEEDED_ORDERS_STATE);
  const explicitProjection = await getSyncState({
    connector_id: AMAZON,
    connector_instance_id: "cin_explicit",
  });
  assert.deepEqual(explicitProjection.state, {});

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls);
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_explicit",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_explicit",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(calls.length, 1);
  // The explicit connection has no state of its own; default-namespace state is
  // a different namespace and must NOT leak in. With the pre-fix bug this run
  // read the (populated) default namespace and wrongly went incremental from
  // another connection's state; with the fix it correctly sees an empty
  // connection and reports full_refresh.
  assert.equal(at(calls, 0).state, null);
  assert.equal(at(calls, 0).collectionMode, "full_refresh");
});

test("reset-state run clears its connection cursor and launches one full refresh", async (t) => {
  freshDb(t);
  await putSyncState({ connector_id: AMAZON, connector_instance_id: "cin_reset" }, SEEDED_ORDERS_STATE);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls);
  const started = await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_reset",
    fullRefresh: true,
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    resetState: true,
    runId: "run_reset",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(started.run_id, "run_reset");
  assert.equal(calls.length, 1);
  assert.equal(at(calls, 0).collectionMode, "full_refresh");
  assert.equal(at(calls, 0).state, null);
  assert.deepEqual((await getSyncState({ connector_id: AMAZON, connector_instance_id: "cin_reset" })).state, {});
});

test("reset-state run keeps the owner's start date and nothing else", async (t) => {
  freshDb(t);
  const target = { connector_id: AMAZON, connector_instance_id: "cin_reset_scoped" };
  const startDate = {
    $collection_scope: buildStoredCollectionScope({ since: "2026-02-01T00:00:00Z" }, "2026-02-02T00:00:00Z"),
  };
  await putSyncState(target, { ...SEEDED_ORDERS_STATE, ...startDate });

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls);
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_reset_scoped",
    fullRefresh: true,
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    resetState: true,
    runId: "run_reset_scoped",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(calls.length, 1);
  assert.equal(at(calls, 0).collectionMode, "full_refresh");
  // The run reads the start date from this state, so without it the reset copies records older than the date.
  assert.deepEqual(at(calls, 0).state, startDate);
  assert.deepEqual((await getSyncState(target)).state, startDate);
});

test("two connections of the same connector derive mode from their own state", async (t) => {
  freshDb(t);

  // Connection A has durable state; connection B has none.
  await putSyncState({ connector_id: AMAZON, connector_instance_id: "cin_a" }, SEEDED_ORDERS_STATE);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls);
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_a",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_a",
  });
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_b",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_b",
  });
  await controller.drainActiveRuns(1000);

  const byInstance = new Map(calls.map((c) => [c.connectorInstanceId, c]));
  const callA = byInstance.get("cin_a");
  const callB = byInstance.get("cin_b");
  assert.ok(callA);
  assert.ok(callB);
  assert.equal(callA.collectionMode, "incremental");
  assert.deepEqual(callA.state, SEEDED_ORDERS_STATE);
  assert.notEqual(callA.persistState, false);
  assert.equal(callB.collectionMode, "full_refresh");
  assert.equal(callB.state, null);
});

test("runNow forwards stream resources as runtime scope", async (t) => {
  freshDb(t);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls);
  await controller.runNow("slack", {
    connectorInstanceId: "cin_slack",
    manifest: {
      connector_id: "slack",
      name: "Slack",
      streams: [{ name: "messages" }],
      version: "1.0.0",
    },
    ownerToken: "owner-token",
    resources: { messages: ["C07JYF0U8BY"] },
    runId: "run_slack_backfill",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(calls.length, 1);
  assert.deepEqual(at(calls, 0).scope, {
    streams: [{ name: "messages", resources: ["C07JYF0U8BY"] }],
  });
  assert.equal(at(calls, 0).persistState, false, "a sync of chosen records leaves the saved position alone");
});

test("runNow forwards recoveryOnly to the runtime", async (t) => {
  freshDb(t);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls);
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    recoveryOnly: true,
    runId: "run_recovery_only",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(calls.length, 1);
  assert.equal(at(calls, 0).recoveryOnly, true);
});

test("runNow continues eligible recovery after a successful progress batch", async (t) => {
  freshDb(t);
  seedRecoveryConnection();

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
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

  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_root",
  });
  await drainUntilIdle(controller);

  assert.equal(calls.length, 2);
  assert.equal(at(calls, 0).recoveryOnly, false, "what the person started reads the source");
  assert.equal(at(calls, 1).connectorInstanceId, "cin_recovery");
  assert.equal(at(calls, 1).recoveryOnly, true);
  assert.equal(at(calls, 1).triggerKind, "manual");
});

test("runNow continues eligible recovery after a terminalized poison item", async (t) => {
  freshDb(t);
  seedRecoveryConnection();

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([[pendingRecoveryGap()], [pendingRecoveryGap()], []]),
    runConnectorImpl: (opts) => {
      calls.push(opts);
      if (calls.length === 1) {
        return Promise.resolve({
          detail_gaps: [
            { gap_id: "gap_quarantined", reason: "quarantined", status: "terminal", stream: "order_items" },
          ],
          records_emitted: 0,
          status: "succeeded",
        });
      }
      return Promise.resolve({ detail_gaps: [], records_emitted: 0, status: "succeeded" });
    },
  });

  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_terminal_progress",
  });
  await drainUntilIdle(controller);

  assert.equal(calls.length, 2);
  assert.equal(at(calls, 0).recoveryOnly, false);
  assert.equal(at(calls, 1).connectorInstanceId, "cin_recovery");
  assert.equal(at(calls, 1).recoveryOnly, true);
  assert.equal(at(calls, 1).triggerKind, "manual");
});

test("runNow continues eligible recovery after terminal known-gap progress", async (t) => {
  freshDb(t);
  seedRecoveryConnection();

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([[pendingRecoveryGap()], [pendingRecoveryGap()], []]),
    runConnectorImpl: (opts) => {
      calls.push(opts);
      if (calls.length === 1) {
        return Promise.resolve({
          detail_gaps: [],
          known_gaps: [
            {
              kind: "detail_gap",
              reason: "quarantined",
              recovery_hint: { action: "not_retriable", retryable: false },
              stream: "order_items",
            },
          ],
          records_emitted: 0,
          status: "succeeded",
        });
      }
      return Promise.resolve({ detail_gaps: [], records_emitted: 0, status: "succeeded" });
    },
  });

  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_terminal_known_gap_progress",
  });
  await drainUntilIdle(controller);

  assert.equal(calls.length, 2);
  assert.equal(at(calls, 0).recoveryOnly, false);
  assert.equal(at(calls, 1).connectorInstanceId, "cin_recovery");
  assert.equal(at(calls, 1).recoveryOnly, true);
  assert.equal(at(calls, 1).triggerKind, "manual");
});

test("a run that tried a detail in vain is not followed by one more for it", async (t) => {
  freshDb(t);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([[pendingRecoveryGap({ last_attempt_at: new Date().toISOString() })]]),
    runConnectorImpl: (opts) => {
      calls.push(opts);
      return Promise.resolve({
        detail_gaps: [{ gap_id: "gap_still_pending", status: "pending", stream: "order_items" }],
        records_emitted: 0,
        status: "succeeded",
      });
    },
  });

  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_no_progress",
  });
  await drainUntilIdle(controller);

  assert.equal(calls.length, 1);
});

test("runNow does not continue recovery for owner-required pending work", async (t) => {
  freshDb(t);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([
      [
        pendingRecoveryGap({
          last_error: { class: "owner_required" },
          reason: "auth_failure",
        }),
      ],
    ]),
    runConnectorImpl: (opts) => {
      calls.push(opts);
      return Promise.resolve({
        detail_gaps: [{ gap_id: "gap_recovered", status: "recovered", stream: "order_items" }],
        records_emitted: 1,
        status: "succeeded",
      });
    },
  });

  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_owner_required",
  });
  await drainUntilIdle(controller);

  assert.equal(calls.length, 1);
});

// ─── "Sync now" always reads; details get a run after it ────────────────────
//
// Two live reproductions of the 10,264-detail stall were syncs a person started:
// each read new pages for its whole time and never came to the details. Such a
// run still reads, and is followed by one for the details alone while they are
// due, unless the source has a schedule that does it between its slots.

/** What one "Sync now" starts, as each run's `recoveryOnly`. */
async function modesAfterSyncNow(
  t: TestContext,
  rows: readonly PendingDetailGapRowFixture[],
  over: { options?: Record<string, unknown>; schedule?: boolean; result?: Record<string, unknown> } = {}
): Promise<(boolean | undefined)[]> {
  freshDb(t);
  seedRecoveryConnection();
  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([rows]),
    runConnectorImpl: (opts) => {
      calls.push(opts);
      return Promise.resolve({ detail_gaps: [], records_emitted: 1, status: "succeeded", ...over.result });
    },
  });
  if (over.schedule) {
    await controller.upsertSchedule(AMAZON, { enabled: true, interval_seconds: 21_600 }, { connectorInstanceId: "cin_recovery" });
  }
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    ...over.options,
  });
  await drainUntilIdle(controller);
  return calls.map((call) => call.recoveryOnly);
}

test("Sync now reads the source, then one run fetches the details it did not come to", async (t) => {
  assert.deepEqual(await modesAfterSyncNow(t, [pendingRecoveryGap()]), [false, true]);
});

test("Sync now with force does the same: force only passes the pressure cooldown", async (t) => {
  assert.deepEqual(await modesAfterSyncNow(t, [pendingRecoveryGap()], { options: { force: true } }), [false, true]);
});

test("Sync now on a source with a schedule leaves the details to the scheduler", async (t) => {
  assert.deepEqual(await modesAfterSyncNow(t, [pendingRecoveryGap()], { schedule: true }), [false]);
});

test("Sync now with no detail due is one run", async (t) => {
  assert.deepEqual(await modesAfterSyncNow(t, []), [false]);
});

test("a caller that asked for reading alone gets that alone", async (t) => {
  assert.deepEqual(await modesAfterSyncNow(t, [pendingRecoveryGap()], { options: { recoveryOnly: false } }), [false]);
});

test("details of a kind the last detail run did not touch start no further run after the next Sync now", async (t) => {
  freshDb(t);
  seedRecoveryConnection();
  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([[pendingRecoveryGap({ attempt_count: 0 })]]),
    runConnectorImpl: (opts) => {
      calls.push(opts);
      return Promise.resolve({
        detail_gaps: [],
        records_emitted: 1,
        ...(opts.recoveryOnly ? { recovery_streams: [] } : {}),
        status: "succeeded",
      });
    },
  });
  for (const expected of [2, 3, 4]) {
    // biome-ignore lint/performance/noAwaitInLoops: each press follows the one before.
    await controller.runNow(AMAZON, {
      connectorInstanceId: "cin_recovery",
      manifest: AMAZON_MANIFEST,
      ownerToken: "owner-token",
    });
    await drainUntilIdle(controller);
    assert.equal(calls.length, expected);
  }
});

test("explicit resources/scoped streams preserve forward mode despite an eligible gap backlog", async (t) => {
  freshDb(t);

  const calls: RuntimeRunConnectorOptions[] = [];
  const probeCalls: unknown[][] = [];
  const controller = makeController(calls, {
    detailGapStore: {
      listPendingGapsForConnector: () => [],
      listPendingGapsForConnectorInstance: (...args) => {
        probeCalls.push(args);
        return [pendingRecoveryGap()];
      },
    },
  });

  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    resources: { order_items: ["ORDER-123"] },
    runId: "run_manual_scoped_resources",
  });
  await drainUntilIdle(controller);

  assert.equal(calls.length, 1);
  assert.equal(
    at(calls, 0).recoveryOnly,
    false,
    "an explicit resources/scoped-stream request expresses caller work intent and must not be silently " +
      "converted to recovery-only, even with an eligible recovery backlog"
  );
  assert.deepEqual(at(calls, 0).scope, { streams: [{ name: "order_items", resources: ["ORDER-123"] }] });
  assert.equal(
    probeCalls.length,
    0,
    "a scoped request asks nothing about left-over details"
  );
});

test("explicit resources/scoped streams combined with recoveryOnly:true still honor the explicit recoveryOnly", async (t) => {
  freshDb(t);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([[]]),
  });

  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    recoveryOnly: true,
    resources: { order_items: ["ORDER-123"] },
    runId: "run_manual_scoped_recovery_only",
  });
  await drainUntilIdle(controller);

  assert.equal(calls.length, 1);
  assert.equal(
    at(calls, 0).recoveryOnly,
    true,
    "an explicit recoveryOnly choice takes precedence over scoping, per the documented precedence order"
  );
});

// ─── permanent source loss (`retryable: false`) at the manual run boundary ────
//
// collection-profile §5.6: a runtime MUST NOT schedule, request, or offer a
// refetch of a `retryable: false` gap. An owner-triggered run is the manual
// request boundary: permanent loss must not start a run for details, and an explicit recovery-only request over nothing but
// permanent loss must be refused instead of launching a doomed recovery run.

function permanentLossGap(overrides: Partial<PendingDetailGapRowFixture> = {}): PendingDetailGapRowFixture {
  return pendingRecoveryGap({ last_error: null, reason: "source_unrepresentable", retryable: false, ...overrides });
}

test("manual runNow with only permanent-loss gaps runs forward collection, not recoveryOnly", async (t) => {
  freshDb(t);
  seedRecoveryConnection();

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([[permanentLossGap()]]),
  });

  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_manual_permanent_only",
  });
  await drainUntilIdle(controller);

  assert.equal(calls.length, 1);
  assert.equal(at(calls, 0).recoveryOnly, false, "permanent loss is not eligible recovery work");
});

test("permanent-loss gaps do not keep the transient ones beside them from getting their run", async (t) => {
  freshDb(t);
  seedRecoveryConnection();

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([[permanentLossGap(), pendingRecoveryGap({ retryable: true })]]),
  });

  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_manual_permanent_and_transient",
  });
  await drainUntilIdle(controller);

  assert.deepEqual(
    calls.map((call) => call.recoveryOnly),
    [false, true]
  );
});

test("explicit recoveryOnly:true over nothing but permanent-loss gaps is refused with permanent_loss", async (t) => {
  freshDb(t);
  seedRecoveryConnection();

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: detailGapStoreForContinuation([[permanentLossGap(), permanentLossGap({ stream: "orders" })]]),
  });

  await assert.rejects(
    () =>
      controller.runNow(AMAZON, {
        connectorInstanceId: "cin_recovery",
        manifest: AMAZON_MANIFEST,
        ownerToken: "owner-token",
        recoveryOnly: true,
        runId: "run_manual_recovery_only_permanent",
      }),
    (err: unknown) => (err as { recoveryAdmissionReason?: string }).recoveryAdmissionReason === "permanent_loss"
  );
  assert.equal(calls.length, 0, "no recovery run is launched for permanent loss");
});

test("explicit recoveryOnly:true with no pending gap evidence at all is unchanged (not refused)", async (t) => {
  freshDb(t);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, { detailGapStore: detailGapStoreForContinuation([[]]) });
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    recoveryOnly: true,
    runId: "run_manual_recovery_only_empty",
  });
  await drainUntilIdle(controller);
  assert.equal(calls.length, 1);
  assert.equal(at(calls, 0).recoveryOnly, true);
});

// ─── bounded diagnostic reads must not gate recovery (real store) ─────────────
//
// The controller's continuation and explicit-recovery-only decisions read one
// connection's pending gaps. Older permanent loss must not fill that bounded read
// and hide later recoverable work (nor, in the refusal check, make a connection
// that DOES have recoverable work look like it has none).

async function seedRealRecoveryGaps(permanentCount: number, transientCount: number) {
  const store = createSqliteConnectorDetailGapStore();
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  const common = {
    connectorId: AMAZON,
    connectorInstanceId: "cin_recovery",
    grantId: "grant_1",
    stream: "order_items",
  };
  for (let index = 0; index < permanentCount; index += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: ordered setup keeps created_at ordering deterministic.
    await store.upsertPendingGap({
      ...common,
      detailLocator: { kind: "test.item", item: `p${index}` },
      now: new Date(base + index * 1000).toISOString(),
      reason: "source_unrepresentable",
      recordKey: `p${index}`,
      retryable: false,
    });
  }
  for (let index = 0; index < transientCount; index += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: ordered setup keeps created_at ordering deterministic.
    await store.upsertPendingGap({
      ...common,
      detailLocator: { kind: "test.item", item: `t${index}` },
      now: new Date(base + (permanentCount + 1000 + index) * 1000).toISOString(),
      reason: "retry_exhausted",
      recordKey: `t${index}`,
      retryable: true,
    });
  }
  return store;
}

test("explicit recoveryOnly:true is NOT refused when recoverable work sits behind >100 older permanent rows", async (t) => {
  freshDb(t);
  seedRecoveryConnection();
  const store = await seedRealRecoveryGaps(120, 1);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, { detailGapStore: store as unknown as DetailGapReadStoreFixture });
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    recoveryOnly: true,
    runId: "run_recovery_only_behind_permanent",
  });
  await drainUntilIdle(controller);
  assert.equal(calls.length, 1, "the recovery run launches");
  assert.equal(at(calls, 0).recoveryOnly, true);
});

test("the run after Sync now finds recoverable work behind >100 older permanent rows", async (t) => {
  freshDb(t);
  seedRecoveryConnection();
  const store = await seedRealRecoveryGaps(120, 1);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, { detailGapStore: store as unknown as DetailGapReadStoreFixture });
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId: "run_implicit_behind_permanent",
  });
  await drainUntilIdle(controller);
  assert.deepEqual(
    calls.map((call) => call.recoveryOnly),
    [false, true]
  );
});

test("explicit recoveryOnly:true over >100 permanent rows and NO recoverable row is still refused", async (t) => {
  freshDb(t);
  seedRecoveryConnection();
  const store = await seedRealRecoveryGaps(120, 0);

  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, { detailGapStore: store as unknown as DetailGapReadStoreFixture });
  await assert.rejects(
    () =>
      controller.runNow(AMAZON, {
        connectorInstanceId: "cin_recovery",
        manifest: AMAZON_MANIFEST,
        ownerToken: "owner-token",
        recoveryOnly: true,
        runId: "run_recovery_only_all_permanent_real",
      }),
    (err: unknown) => (err as { recoveryAdmissionReason?: string }).recoveryAdmissionReason === "permanent_loss"
  );
  assert.equal(calls.length, 0);
});

// ─── recovery eligibility needs the real admission predicate, not a page of rows ──
//
// `nextDetailTurnAt` classifies rows with `classifyRecoveryGap` and `resolveRecoveryAdmission` in JS. A bounded page of the OLDEST recoverable
// rows can be entirely inadmissible (retryable pressure rows, rows still inside
// their own retry floor, owner-required or connector-defect rows), so a later,
// immediately eligible row was never seen and the continuation stopped while
// recovery existed.
// Eligibility must be established by paging until an admissible row is found or
// the pending set is proven exhausted, with `resolveRecoveryAdmission` staying the
// single source of truth. These tests drive the real controller and the real store.

interface GapGroup {
  readonly count: number;
  readonly lastErrorClass?: string;
  readonly nextAttemptAfter?: string;
  readonly offsetSeconds: number;
  readonly prefix: string;
  readonly reason: string;
}

async function seedGapGroups(groups: readonly GapGroup[]) {
  const store = createSqliteConnectorDetailGapStore();
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  for (const group of groups) {
    for (let index = 0; index < group.count; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered setup keeps created_at ordering deterministic.
      await store.upsertPendingGap({
        connectorId: AMAZON,
        connectorInstanceId: "cin_recovery",
        detailLocator: { kind: "test.item", item: `${group.prefix}${index}` },
        grantId: "grant_1",
        ...(group.lastErrorClass ? { lastError: { class: group.lastErrorClass } } : {}),
        ...(group.nextAttemptAfter ? { nextAttemptAfter: group.nextAttemptAfter } : {}),
        now: new Date(base + (group.offsetSeconds + index) * 1000).toISOString(),
        reason: group.reason,
        recordKey: `${group.prefix}${index}`,
        retryable: true,
        stream: "order_items",
      });
    }
  }
  return store as unknown as DetailGapReadStoreFixture;
}

const FUTURE_FLOOR = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
const ELIGIBLE_LATER: GapGroup = { count: 1, offsetSeconds: 10_000, prefix: "ok", reason: "retry_exhausted" };

/** Whether a run for details follows a "Sync now". */
async function detailRunFollows(groups: readonly GapGroup[], runId: string, force = false): Promise<boolean> {
  const store = await seedGapGroups(groups);
  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, { detailGapStore: store });
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    ...(force ? { force: true } : {}),
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    runId,
  });
  await drainUntilIdle(controller);
  assert.equal(at(calls, 0).recoveryOnly, false);
  return calls.length === 2 && at(calls, 1).recoveryOnly === true;
}

test("the run after Sync now finds eligible work behind 120 older retryable PRESSURE rows", async (t) => {
  freshDb(t);
  seedRecoveryConnection();
  // `force` only bypasses the provider-pressure cooldown gate; it does not pick what a run does.
  const follows = await detailRunFollows(
    [{ count: 120, offsetSeconds: 0, prefix: "pr", reason: "rate_limited" }, ELIGIBLE_LATER],
    "run_behind_pressure",
    true
  );
  assert.equal(follows, true, "pressure rows are not non-pressure recovery; the later eligible row must still be found");
});

test("the run after Sync now finds immediately eligible work behind 120 older rows still inside their retry floor", async (t) => {
  freshDb(t);
  seedRecoveryConnection();
  const follows = await detailRunFollows(
    [
      { count: 120, nextAttemptAfter: FUTURE_FLOOR, offsetSeconds: 0, prefix: "fl", reason: "temporary_unavailable" },
      { count: 1, offsetSeconds: 10_000, prefix: "now", reason: "temporary_unavailable" },
    ],
    "run_behind_floors"
  );
  assert.equal(follows, true, "no pressure gate is involved: the older rows are simply not admissible yet");
});

test("the run after Sync now finds eligible work behind older owner-required and connector-defect rows", async (t) => {
  freshDb(t);
  seedRecoveryConnection();
  const follows = await detailRunFollows(
    [
      { count: 60, offsetSeconds: 0, prefix: "own", reason: "auth_failure" },
      { count: 60, offsetSeconds: 100, prefix: "def", reason: "quarantined" },
      ELIGIBLE_LATER,
    ],
    "run_behind_inadmissible_classes"
  );
  assert.equal(follows, true, "owner_required and connector_defect rows are denied by admission, not eligible work");
});

test("control: 120 rows that are ALL inadmissible start no run for details", async (t) => {
  freshDb(t);
  seedRecoveryConnection();
  const follows = await detailRunFollows(
    [{ count: 120, nextAttemptAfter: FUTURE_FLOOR, offsetSeconds: 0, prefix: "fl", reason: "temporary_unavailable" }],
    "run_all_inadmissible"
  );
  assert.equal(follows, false, "exhausting the pending set without an admissible row means no run for details");
});

test("post-progress continuation starts another recovery run when eligible work sits behind 120 inadmissible rows", async (t) => {
  freshDb(t);
  seedRecoveryConnection();
  const store = await seedGapGroups([
    { count: 120, nextAttemptAfter: FUTURE_FLOOR, offsetSeconds: 0, prefix: "fl", reason: "temporary_unavailable" },
    { count: 1, offsetSeconds: 10_000, prefix: "now", reason: "temporary_unavailable" },
  ]);
  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = makeController(calls, {
    detailGapStore: store,
    runConnectorImpl: (opts) => {
      calls.push(opts);
      // The first run reports durable recovery progress; the store still holds the eligible row.
      return Promise.resolve({
        detail_gaps: calls.length === 1 ? [{ gap_id: "gap_done", status: "recovered", stream: "order_items" }] : [],
        records_emitted: 1,
        status: "succeeded",
      });
    },
  });
  await controller.runNow(AMAZON, {
    connectorInstanceId: "cin_recovery",
    manifest: AMAZON_MANIFEST,
    ownerToken: "owner-token",
    recoveryOnly: true,
    runId: "run_continuation_behind_floors",
  });
  await drainUntilIdle(controller);
  assert.equal(calls.length, 2, "the continuation must see the eligible row behind the inadmissible page");
  assert.equal(at(calls, 1).recoveryOnly, true);
  assert.equal(at(calls, 1).triggerKind, "manual");
});

// ─── a store that cannot be paged must fail closed, never read as "no eligible work" ──
//
// `ControllerOptions.detailGapStore` is a supported override: it only has to provide
// `listPendingGapsForConnector`. Eligibility is established by walking the pending gaps
// in keyset pages. A full page of inadmissible rows from an adapter that gives no
// cursor, ignores `after`, or answers with a backwards cursor cannot prove that no
// eligible row exists beyond it. That is scan UNCERTAINTY: it must be reported, not read
// as drained.

type PagedGapRow = PendingDetailGapRowFixture & { created_at?: string; gap_id?: string };

function inadmissiblePage(startIndex: number, withCursor: boolean): PagedGapRow[] {
  return Array.from({ length: 100 }, (_, offset) => {
    const index = startIndex + offset;
    return {
      attempt_count: 0,
      connector_id: AMAZON,
      connector_instance_id: "cin_recovery",
      ...(withCursor
        ? {
            created_at: new Date(Date.parse("2026-01-01T00:00:00.000Z") + index * 1000).toISOString(),
            gap_id: `gap_${String(index).padStart(5, "0")}`,
          }
        : {}),
      last_error: null,
      next_attempt_after: FUTURE_FLOOR,
      reason: "temporary_unavailable",
      retryable: true,
      status: "pending",
      stream: "order_items",
      updated_at: "2026-01-01T00:00:00.000Z",
    };
  });
}

type PageStrategy = (callIndex: number, options: { after?: { createdAt: string; gapId: string } }) => PagedGapRow[];

const UNPAGEABLE_STORES: ReadonlyArray<readonly [string, PageStrategy, string?]> = [
  [
    "the look-up itself fails, which must not become an unhandled rejection",
    (callIndex) => {
      if (callIndex > 0) {
        throw new Error("the store is closed");
      }
      return inadmissiblePage(0, true);
    },
    "the store is closed",
  ],
  ["rows carry no cursor metadata", () => inadmissiblePage(0, false)],
  ["the store ignores `after` and repeats the page", () => inadmissiblePage(0, true)],
  [
    "the cursor moves backwards",
    (callIndex) => (callIndex === 0 ? inadmissiblePage(500, true) : inadmissiblePage(0, true)),
  ],
];

function pagedOverrideStore(strategy: PageStrategy): DetailGapReadStoreFixture {
  let calls = 0;
  return {
    listPendingGapsForConnector: () => [],
    listPendingGapsForConnectorInstance: (_connector: string, _instance: string, options?: unknown) => {
      const page = strategy(calls, (options ?? {}) as { after?: { createdAt: string; gapId: string } });
      calls += 1;
      return page;
    },
  } as unknown as DetailGapReadStoreFixture;
}

for (const [label, strategy, report = "recovery_scan_unsupported"] of UNPAGEABLE_STORES) {
  test(`post-progress continuation does not stop silently or start forward when ${label}`, async (t) => {
    freshDb(t);
    seedRecoveryConnection();
    const calls: RuntimeRunConnectorOptions[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const controller = createController({
      admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
        Promise.resolve({
          connectorId,
          connectorInstanceId: connectorInstanceId ?? "cin_recovery",
          ownerSubjectId: ownerSubjectId ?? "owner_1",
        }),
      connectorPathResolver: () => "/tmp/connector.ts",
      detailGapStore: pagedOverrideStore(strategy),
      logger: {
        error: (message: string) => {
          errors.push(message);
        },
        warn: (message: string) => {
          warnings.push(message);
        },
      },
      ownerSubjectId: "owner_1",
      runConnectorImpl: (opts) => {
        calls.push(opts);
        return Promise.resolve({
          detail_gaps: [{ gap_id: "gap_done", status: "recovered", stream: "order_items" }],
          records_emitted: 1,
          status: "succeeded",
        });
      },
    });
    await controller.runNow(AMAZON, {
      connectorInstanceId: "cin_recovery",
      manifest: AMAZON_MANIFEST,
      ownerToken: "owner-token",
      recoveryOnly: true,
      runId: "run_unpageable_continuation",
    });
    await drainUntilIdle(controller);
    assert.equal(calls.length, 1, "the continuation neither starts a run nor falls back to forward collection");
    const reported = [...warnings, ...errors].filter((message) => message.includes(report));
    assert.equal(
      reported.length,
      1,
      "the uncertainty is reported once as what it is, not as a generic run failure"
    );
    assert.equal(
      errors.some((message) => message.includes("run failed")),
      false,
      "and is not mislabelled as the run having failed"
    );
  });
}
