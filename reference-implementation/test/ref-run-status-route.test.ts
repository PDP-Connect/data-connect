const TOP_LEVEL_REGEX_1 = /run_never_existed/;
const TOP_LEVEL_REGEX_2 = /spine exploded/;

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for server/routes/ref-run-status.ts — the owner-only run-handle
 * status route `GET /_ref/runs/:runId` added by
 * openspec/changes/surface-run-handle-resolvability.
 *
 * Adapter-level tests mount the route into a fake Express-like app (same
 * pattern as run-cancel-adapter.test.js). Terminal and started-only
 * resolution run against REAL spine fixtures: events are emitted into a
 * fresh SQLite db via `emitSpineEvent` and read back through the real
 * `getRunTerminalEvent` / `getRunStartedEvent` lookups from lib/spine.ts.
 *
 * Coverage:
 *   - route is gated by requireOwnerSession;
 *   - active run (controller flight state) → 200 status "active";
 *   - terminal run (spine fixture) → 200 terminal status with typed
 *     reason, bounded failure summary, started/completed timestamps;
 *   - terminal event wins over not-yet-finalized flight state;
 *   - started-without-terminal falls back to status "active";
 *   - unknown run id → typed `not_found` 404 envelope (never the
 *     transport default 404);
 *   - URL-encoded run ids are decoded before lookup.
 */

import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mintReadAuthority } from "./helpers/people/read-authority.ts";
import {
  emitSpineEvent,
  getLatestRunEvent,
  getRunRecordOutcomes,
  getRunStartedEvent,
  getRunTerminalEvent,
  listRunLifecycleConnectionIds,
  listSpineEventsPage,
} from "../lib/spine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import { isPostgresStorageBackend } from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import type { MountRefRunStatusContext, RunStatusBody } from "../server/routes/ref-run-status.ts";
import { mountRefRunStatus } from "../server/routes/ref-run-status.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/run-status-test";
const ROUTE = "GET /_ref/runs/:runId";

interface TestRequest {
  params: { runId: string };
}
type TestResponseBody = RunStatusBody & { error: { code: string; message: string; param?: string } };
interface TestResponse {
  _body: TestResponseBody;
  _status: number;
  json: (body: unknown) => TestResponse;
  status: (code: number) => TestResponse;
}
type TestHandler = (req: TestRequest, res: TestResponse) => unknown | Promise<unknown>;

function makeApp() {
  const routes: Record<string, TestHandler> = {};
  const middleware: Record<string, unknown[]> = {};
  const app = {
    get(path: string, ...args: unknown[]) {
      const fns = args.filter((a) => typeof a === "function");
      const handler = fns.at(-1);
      if (typeof handler !== "function") {
        throw new Error("route handler missing");
      }
      routes[`GET ${path}`] = async (req, res) => (handler as TestHandler)(
        { ...req, readAuthority: await mintReadAuthority("person_session", "owner_local") } as TestRequest,
        res
      );
      middleware[`GET ${path}`] = fns.slice(0, -1);
      return app;
    },
    middleware,
    routes,
  };
  return app;
}

function makeRes(): TestResponse {
  const res = {
    _body: {
      completed_at: null,
      connector_id: null,
      connector_instance_id: null,
      error: { code: "", message: "" },
      failure: null,
      links: { timeline: "" },
      object: "run_status",
      record_outcomes: { unaccounted_by_stream: {} },
      run_id: "",
      started_at: null,
      status: "active",
      terminal_reason: null,
      trace_id: null,
    } as TestResponseBody,
    _status: 200,
    json(body: unknown) {
      if (!body || typeof body !== "object") {
        throw new Error("expected response object");
      }
      res._body = body as TestResponseBody;
      return res;
    },
    status(code: number) {
      res._status = code;
      return res;
    },
  };
  return res;
}

const INSTALL_OWNER = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });

function makeCtx(overrides: Partial<MountRefRunStatusContext> = {}): MountRefRunStatusContext {
  return {
    canAccessRun: () => Promise.resolve(true),
    getActiveRunOwner: () => "owner_local",
    controller: { findActiveRunByRunId: () => null },
    getRunRecordOutcomes: () => ({ rejected_in_batches: 0, unaccounted_by_stream: {} }),
    getRunStartedEvent: () => null,
    getRunTerminalEvent: () => null,
    listRunConnectionIds: () => [],
    ownerPersonScope: () => INSTALL_OWNER,
    handleError: (_res: unknown, err: unknown) => {
      throw err;
    },
    pdppError: (res: unknown, status, code, message, param) => {
      if (res && typeof res === "object" && "status" in res && typeof res.status === "function") {
        const next = res.status(status);
        if (next && typeof next === "object" && "json" in next && typeof next.json === "function") {
          next.json({ error: { code, message, ...(param ? { param } : {}) } });
        }
      }
    },
    // biome-ignore lint/suspicious/noEmptyBlockStatements: skipped test callback is intentionally empty
    requireOwnerSession: () => {},
    requireReadAuthority: () => undefined,
    ...overrides,
  };
}

// Real-spine ctx: terminal + started lookups hit the SQLite fixture db.
function makeSpineCtx(overrides: Partial<MountRefRunStatusContext> = {}): MountRefRunStatusContext {
  return makeCtx({
    getLatestRunEvent: (runId, connectionId, scope) => getLatestRunEvent(runId, connectionId, scope),
    getRunRecordOutcomes: (key, scope) => getRunRecordOutcomes(key, scope.personId),
    getRunStartedEvent: (runId, scope, connectionId) => getRunStartedEvent(runId, scope.personId, connectionId),
    getRunTerminalEvent: (runId, scope, connectionId) => getRunTerminalEvent(runId, scope.personId, connectionId),
    listRunConnectionIds: (runId, scope) => listRunLifecycleConnectionIds(runId, scope),
    ...overrides,
  });
}

function getRoute(app: ReturnType<typeof makeApp>, route: string): TestHandler {
  const handler = app.routes[route];
  assert.ok(handler, `expected route ${route}`);
  return handler;
}

async function freshDb(t: { after: (callback: () => void) => void }): Promise<void> {
  closeDb();
  initDb(makeTemporaryDbPath("pdpp-run-status-"));
  await createPeopleStore().adoptInstallOwner("owner_local");
  t.after(() => {
    closeDb();
  });
}

async function emitStarted(
  runId: string,
  {
    connectionId = "cin_run_status_test",
    occurredAt = "2026-06-10T19:05:40.278Z",
    traceId = "trace_status_1",
  }: { connectionId?: string; occurredAt?: string; traceId?: string } = {}
): Promise<void> {
  await emitSpineEvent({
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: {
      boot_epoch: "boot_1",
      connector_instance_id: connectionId,
      controller_id: "ctrl_test",
      seq: 1,
      source: { id: CONNECTOR_ID, kind: "connector" },
    },
    event_type: "run.started",
    object_id: runId,
    object_type: "run",
    occurred_at: occurredAt,
    run_id: runId,
    status: "started",
    trace_id: traceId,
  });
}

async function emitFailed(
  runId: string,
  {
    connectorErrorMessage = "could not open browser profile",
    occurredAt = "2026-06-10T19:05:40.730Z",
    traceId = "trace_status_1",
  }: { connectorErrorMessage?: string; occurredAt?: string; traceId?: string } = {}
): Promise<void> {
  await emitSpineEvent({
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: {
      connector_error_message: connectorErrorMessage,
      connector_instance_id: CONNECTION_ID,
      failure_origin: "connector",
      reason: "connector_reported_failed",
      records_emitted: 0,
      source: { id: CONNECTOR_ID, kind: "connector" },
    },
    event_type: "run.failed",
    object_id: runId,
    object_type: "run",
    occurred_at: occurredAt,
    run_id: runId,
    status: "failed",
    trace_id: traceId,
  });
}

// ---------------------------------------------------------------------------
// Auth gating
// ---------------------------------------------------------------------------

test("run-status route: gated by requireOwnerSession before the handler", () => {
  // biome-ignore lint/suspicious/noEmptyBlockStatements: skipped test callback is intentionally empty
  const ownerGate = () => {};
  const app = makeApp();
  mountRefRunStatus(app, makeCtx({ requireOwnerSession: ownerGate }));
  const middleware = app.middleware[ROUTE];
  assert.ok(middleware);
  assert.equal(middleware.length, 2, "session and authority middleware are registered");
  assert.equal(middleware[0], ownerGate, "requireOwnerSession is that middleware");
});

// ---------------------------------------------------------------------------
// Active run (controller flight state)
// ---------------------------------------------------------------------------

test("run-status route: active run resolves with status active and identity fields", async () => {
  const app = makeApp();
  mountRefRunStatus(
    app,
    makeCtx({
      controller: {
        findActiveRunByRunId: (runId) =>
          runId === "run_active"
            ? {
                connector_id: CONNECTOR_ID,
                connector_instance_id: "cin_a",
                run_id: "run_active",
                started_at: "2026-06-10T19:05:40.000Z",
                trace_id: "trace_active",
              }
            : null,
      },
    })
  );
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_active" } }, res);
  assert.equal(res._status, 200);
  assert.equal(res._body.object, "run_status");
  assert.equal(res._body.run_id, "run_active");
  assert.equal(res._body.status, "active");
  assert.equal(res._body.connector_id, CONNECTOR_ID);
  assert.equal(res._body.connector_instance_id, "cin_a");
  assert.equal(res._body.trace_id, "trace_active");
  assert.equal(res._body.started_at, "2026-06-10T19:05:40.000Z");
  assert.equal(res._body.completed_at, null);
  assert.equal(res._body.failure, null);
  assert.equal(res._body.links.timeline, "/_ref/runs/run_active/timeline");
});

// ---------------------------------------------------------------------------
// Terminal run (real spine fixture)
// ---------------------------------------------------------------------------

test("run-status route: terminal run resolves from the spine with typed failure summary", async (t) => {
  await freshDb(t);
  await emitStarted("run_done");
  await emitFailed("run_done");

  const app = makeApp();
  mountRefRunStatus(app, makeSpineCtx());
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_done" } }, res);

  assert.equal(res._status, 200);
  assert.equal(res._body.object, "run_status");
  assert.equal(res._body.run_id, "run_done");
  assert.equal(res._body.status, "failed");
  assert.equal(res._body.terminal_reason, "connector_reported_failed");
  assert.equal(res._body.connector_id, CONNECTOR_ID);
  assert.equal(res._body.trace_id, "trace_status_1");
  assert.equal(res._body.started_at, "2026-06-10T19:05:40.278Z");
  assert.equal(res._body.completed_at, "2026-06-10T19:05:40.730Z");
  assert.deepEqual(res._body.failure, {
    connector_error_message: "could not open browser profile",
    message: null,
    origin: "connector",
    reason: "connector_reported_failed",
  });
  assert.equal(res._body.links.timeline, "/_ref/runs/run_done/timeline");
});

test("run-status route: completed run has no failure summary", async (t) => {
  await freshDb(t);
  await emitStarted("run_ok");
  await emitSpineEvent({
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: { connector_instance_id: CONNECTION_ID, records_emitted: 12, source: { id: CONNECTOR_ID, kind: "connector" } },
    event_type: "run.completed",
    object_id: "run_ok",
    object_type: "run",
    occurred_at: "2026-06-10T19:06:00.000Z",
    run_id: "run_ok",
    status: "succeeded",
    trace_id: "trace_status_1",
  });

  const app = makeApp();
  mountRefRunStatus(app, makeSpineCtx());
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_ok" } }, res);

  assert.equal(res._status, 200);
  assert.equal(res._body.status, "completed");
  assert.equal(res._body.terminal_reason, null);
  assert.equal(res._body.failure, null);
});

// Collection Profile 0.2.0, Sections 5.5 and 5.11: no action is inferred
// from the connector's error text, and that text stays visible.
test("run-status route: a connector auth error code is kept as the connector's text, with no inferred guidance", async (t) => {
  await freshDb(t);
  await emitStarted("run_auth_failed");
  await emitFailed("run_auth_failed", { connectorErrorMessage: "ynab_auth_failed" });

  const app = makeApp();
  mountRefRunStatus(app, makeSpineCtx());
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_auth_failed" } }, res);

  assert.deepEqual(res._body.failure, {
    connector_error_message: "ynab_auth_failed",
    message: null,
    origin: "connector",
    reason: "connector_reported_failed",
  });
});

test("run-status route: known_gaps passes through from the terminal event, window-independent of the timeline page", async (t) => {
  await freshDb(t);
  await emitStarted("run_gaps");
  const knownGaps = [
    { kind: "stream_skipped", reason: "manifest_stream_unresolved", severity: "transient", stream: "messages" },
  ];
  await emitSpineEvent({
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: {
      connector_instance_id: CONNECTION_ID,
      known_gaps: knownGaps,
      known_gaps_summary: { by_reason: { manifest_stream_unresolved: 1 }, count: 1, truncated: false },
      records_emitted: 12,
      source: { id: CONNECTOR_ID, kind: "connector" },
    },
    event_type: "run.completed",
    object_id: "run_gaps",
    object_type: "run",
    occurred_at: "2026-06-10T19:06:00.000Z",
    run_id: "run_gaps",
    status: "succeeded",
    trace_id: "trace_status_1",
  });

  const app = makeApp();
  mountRefRunStatus(app, makeSpineCtx());
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_gaps" } }, res);

  assert.equal(res._status, 200);
  assert.deepEqual(res._body.known_gaps, knownGaps);
  assert.deepEqual(res._body.known_gaps_summary, {
    by_reason: { manifest_stream_unresolved: 1 },
    count: 1,
    truncated: false,
  });
});

// The runtime stamps the run's connection on every event it emits for the run
// (`addRunConnectionIdentity`); `connectionId: null` models an event that names none.
const CONNECTION_ID = "cin_run_status_test";

async function emitBatch(
  runId: string,
  stream: string,
  recordsPermanentlyRejected?: number,
  connectionId: string | null = CONNECTION_ID
): Promise<void> {
  await emitSpineEvent({
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: {
      batch_size: 5,
      ...(connectionId ? { connector_instance_id: connectionId } : {}),
      ...(recordsPermanentlyRejected === undefined ? {} : { records_permanently_rejected: recordsPermanentlyRejected }),
    },
    event_type: "run.batch_ingested",
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status: "succeeded",
    stream_id: stream,
    trace_id: "trace_status_1",
  });
}

async function emitEvidence(
  runId: string,
  stream: string,
  unaccounted: number,
  connectionId: string | null = CONNECTION_ID
): Promise<void> {
  await emitSpineEvent({
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: {
      considered: unaccounted,
      ...(connectionId ? { connector_instance_id: connectionId } : {}),
      outcomes: { emitted: 0, gapped: 0, unaccounted, unchanged: 0 },
    },
    event_type: "run.stream_evidence_declared",
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status: "succeeded",
    stream_id: stream,
    trace_id: "trace_status_1",
  });
}

async function emitCompleted(runId: string, data: Record<string, unknown> = {}): Promise<void> {
  await emitSpineEvent({
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: { connector_instance_id: CONNECTION_ID, ...data, source: { id: CONNECTOR_ID, kind: "connector" } },
    event_type: "run.completed",
    object_id: runId,
    object_type: "run",
    occurred_at: "2026-06-10T19:06:00.000Z",
    run_id: runId,
    status: "succeeded",
    trace_id: "trace_status_1",
  });
}

async function fetchRunStatus(runId: string): Promise<TestResponse> {
  const app = makeApp();
  mountRefRunStatus(app, makeSpineCtx());
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId } }, res);
  return res;
}

test("run-status route: record_outcomes sums every batch and evidence event of an active run", async (t) => {
  await freshDb(t);
  await emitStarted("run_outcomes_active");
  await emitBatch("run_outcomes_active", "orders", 2);
  await emitBatch("run_outcomes_active", "orders", 0);
  await emitBatch("run_outcomes_active", "messages", 3);
  await emitEvidence("run_outcomes_active", "orders", 4);
  await emitEvidence("run_outcomes_active", "orders", 1);
  await emitEvidence("run_outcomes_active", "messages", 0);
  await emitEvidence("run_outcomes_active", "photos", 6);
  // Another run's events are not counted.
  await emitBatch("run_outcomes_other", "orders", 100);

  const res = await fetchRunStatus("run_outcomes_active");

  assert.equal(res._body.status, "active");
  assert.deepEqual(res._body.record_outcomes, {
    permanently_rejected: 5,
    unaccounted_by_stream: { orders: 5, photos: 6 },
  });
});

test("run-status route: the terminal event's rejected total wins over the batch sum", async (t) => {
  await freshDb(t);
  await emitStarted("run_outcomes_terminal");
  await emitBatch("run_outcomes_terminal", "orders", 2);
  await emitCompleted("run_outcomes_terminal", { records_permanently_rejected: 7 });

  const res = await fetchRunStatus("run_outcomes_terminal");

  assert.equal(res._body.status, "completed");
  assert.equal(res._body.record_outcomes.permanently_rejected, 7);
});

test("run-status route: a finished run with no terminal total falls back to the batch sum", async (t) => {
  await freshDb(t);
  await emitStarted("run_outcomes_fallback");
  await emitBatch("run_outcomes_fallback", "orders", 2);
  await emitBatch("run_outcomes_fallback", "orders", 1);
  await emitCompleted("run_outcomes_fallback");

  const res = await fetchRunStatus("run_outcomes_fallback");

  assert.equal(res._body.record_outcomes.permanently_rejected, 3);
});

test("run-status route: a run with no rejected or unaccounted records reports zero and no streams", async (t) => {
  await freshDb(t);
  await emitStarted("run_outcomes_clean");
  await emitBatch("run_outcomes_clean", "orders", 0);
  await emitEvidence("run_outcomes_clean", "orders", 0);
  await emitCompleted("run_outcomes_clean", { records_permanently_rejected: 0 });

  const res = await fetchRunStatus("run_outcomes_clean");

  assert.deepEqual(res._body.record_outcomes, { permanently_rejected: 0, unaccounted_by_stream: {} });
});

test("run-status route: batch events without a count make the rejected total absent, not 0", async (t) => {
  await freshDb(t);
  await emitStarted("run_outcomes_legacy");
  await emitBatch("run_outcomes_legacy", "orders", 2);
  await emitBatch("run_outcomes_legacy", "orders");
  await emitEvidence("run_outcomes_legacy", "orders", 3);

  const res = await fetchRunStatus("run_outcomes_legacy");

  assert.equal("permanently_rejected" in res._body.record_outcomes, false);
  assert.deepEqual(res._body.record_outcomes.unaccounted_by_stream, { orders: 3 });
});

test("run-status route: totals cover a run whose events span more than one timeline page", async (t) => {
  await freshDb(t);
  await emitStarted("run_outcomes_long");
  for (let i = 0; i < 250; i += 1) {
    await emitBatch("run_outcomes_long", "orders", 1);
  }
  await emitEvidence("run_outcomes_long", "orders", 9);
  const firstPage = await listSpineEventsPage("run", "run_outcomes_long", { subjectId: "owner_local", limit: 100 });
  assert.equal(firstPage.events.length, 100, "the timeline needs several pages for this run");

  const res = await fetchRunStatus("run_outcomes_long");

  assert.deepEqual(res._body.record_outcomes, {
    permanently_rejected: 250,
    unaccounted_by_stream: { orders: 9 },
  });
});

test("run-status route: another connection's events under the same run id never reach this run's outcomes", async (t) => {
  freshDb(t);
  const runId = "run_outcomes_shared_id";
  await emitStarted(runId, { connectionId: "cin_mine" });
  await emitBatch(runId, "orders", 2, "cin_mine");
  await emitBatch(runId, "orders", 1, "cin_mine");
  await emitEvidence(runId, "orders", 4, "cin_mine");
  // Another connection used the same run id for batches and evidence, but has no lifecycle event of its own.
  await emitBatch(runId, "orders", 50, "cin_other");
  await emitEvidence(runId, "orders", 7, "cin_other");
  await emitEvidence(runId, "photos", 9, "cin_other");

  const res = await fetchRunStatus(runId);

  assert.deepEqual(res._body.record_outcomes, {
    permanently_rejected: 3,
    unaccounted_by_stream: { orders: 4 },
  });
});

test("run-status route: one run id on two connections is reported ambiguous, never answered from a mix of them", async (t) => {
  freshDb(t);
  const runId = "run_two_connections";
  // A finished (completed, 3 rejected); B started later and is still going (50 rejected so far).
  await emitStarted(runId, { connectionId: "cin_a", occurredAt: "2026-06-10T19:05:40.000Z", traceId: "trace_a" });
  await emitBatch(runId, "orders", 3, "cin_a");
  await emitSpineEvent({
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: { connector_instance_id: "cin_a", source: { id: CONNECTOR_ID, kind: "connector" } },
    event_type: "run.completed",
    object_id: runId,
    object_type: "run",
    occurred_at: "2026-06-10T19:06:00.000Z",
    run_id: runId,
    status: "succeeded",
    trace_id: "trace_a",
  });
  await emitStarted(runId, { connectionId: "cin_b", occurredAt: "2026-06-10T19:07:00.000Z", traceId: "trace_b" });
  await emitBatch(runId, "orders", 50, "cin_b");

  const res = await fetchRunStatus(runId);

  assert.equal(res._status, 409);
  assert.equal(res._body.error.code, "run_ambiguous");
  assert.equal(res._body.error.param, "run_id");
  assert.equal("record_outcomes" in res._body, false);
  assert.equal("status" in res._body, false);
});

test("run-status route: a run id the controller owns for one connection and the spine records for another is ambiguous", async (t) => {
  freshDb(t);
  await emitStarted("run_split_owner", { connectionId: "cin_spine" });
  await emitBatch("run_split_owner", "orders", 4, "cin_spine");
  const app = makeApp();
  mountRefRunStatus(
    app,
    makeSpineCtx({
      controller: {
        findActiveRunByRunId: () => ({
          connector_id: CONNECTOR_ID,
          connector_instance_id: "cin_flight",
          run_id: "run_split_owner",
          started_at: "2026-06-10T19:05:40.278Z",
          trace_id: "trace_status_1",
        }),
      },
    })
  );
  const res = makeRes();

  await getRoute(app, ROUTE)({ params: { runId: "run_split_owner" } }, res);

  assert.equal(res._status, 409);
  assert.equal(res._body.error.code, "run_ambiguous");
});

async function emitUnattributedCompleted(
  runId: string,
  traceId: string,
  connectorId: string = CONNECTOR_ID
): Promise<void> {
  // An older terminal event: no connection anywhere in it.
  await emitSpineEvent({
    actor_id: connectorId,
    actor_type: "runtime",
    data: { records_emitted: 12, source: { id: CONNECTOR_ID, kind: "connector" } },
    event_type: "run.completed",
    object_id: runId,
    object_type: "run",
    occurred_at: "2026-06-10T19:06:00.000Z",
    run_id: runId,
    status: "succeeded",
    trace_id: traceId,
  });
}

test("run-status route: an older terminal event with no connection but the start's own trace reads as finished", async (t) => {
  freshDb(t);
  await emitStarted("run_old_linked", { traceId: "trace_old_linked" });
  await emitBatch("run_old_linked", "orders", 3);
  await emitUnattributedCompleted("run_old_linked", "trace_old_linked");

  const res = await fetchRunStatus("run_old_linked");

  assert.equal(res._status, 200);
  assert.equal(res._body.status, "completed");
  assert.equal(res._body.completed_at, "2026-06-10T19:06:00.000Z");
  assert.equal(res._body.record_outcomes.permanently_rejected, 3);
});

test("run-status route: an older terminal event with no connection and no trace link reads as unknown, never borrowed", async (t) => {
  freshDb(t);
  await emitStarted("run_old_unlinked", { traceId: "trace_old_start" });
  await emitBatch("run_old_unlinked", "orders", 3);
  await emitUnattributedCompleted("run_old_unlinked", "trace_somewhere_else");

  const res = await fetchRunStatus("run_old_unlinked");

  assert.equal(res._status, 200);
  assert.equal(res._body.status, "unknown");
  assert.equal(res._body.completed_at, null);
  assert.equal(res._body.terminal_reason, null);
  assert.equal(res._body.started_at, "2026-06-10T19:05:40.278Z");
  assert.equal(res._body.record_outcomes.permanently_rejected, 3);
});

test("run-status route: an unknown status never takes its connector from the terminal event it declined to borrow", async (t) => {
  freshDb(t);
  // No attributed run.started. The controller knows the run's connection and connector; the older terminal
  // event that names no connection is attributed to some other connector.
  await emitUnattributedCompleted("run_unknown_no_start", "trace_somewhere_else", "https://registry.pdpp.dev/connectors/someone-else");
  const app = makeApp();
  mountRefRunStatus(
    app,
    makeSpineCtx({
      controller: {
        findActiveRunByRunId: () => ({
          connector_id: CONNECTOR_ID,
          connector_instance_id: CONNECTION_ID,
          run_id: "run_unknown_no_start",
          started_at: "2026-06-10T19:05:40.000Z",
          trace_id: "trace_status_1",
        }),
      },
    })
  );
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_unknown_no_start" } }, res);

  assert.equal(res._status, 200);
  assert.equal(res._body.status, "unknown");
  assert.equal(res._body.connector_id, CONNECTOR_ID, "the connector comes from the controller's own record of the run");
});

test("run-status route: a batch event naming no connection makes the rejected total absent; unattributed evidence is left out", async (t) => {
  freshDb(t);
  await emitStarted("run_outcomes_unattributed");
  await emitBatch("run_outcomes_unattributed", "orders", 2);
  await emitBatch("run_outcomes_unattributed", "orders", 40, null);
  await emitEvidence("run_outcomes_unattributed", "orders", 3);
  await emitEvidence("run_outcomes_unattributed", "photos", 8, null);

  const res = await fetchRunStatus("run_outcomes_unattributed");

  assert.equal("permanently_rejected" in res._body.record_outcomes, false);
  assert.deepEqual(res._body.record_outcomes.unaccounted_by_stream, { orders: 3 });
});

test("run-status route: an older event that names its connection only in its data still counts", async (t) => {
  freshDb(t);
  if (isPostgresStorageBackend()) {
    t.skip("rewrites the SQLite column directly");
    return;
  }
  await emitStarted("run_outcomes_old_rows");
  await emitBatch("run_outcomes_old_rows", "orders", 2);
  await emitEvidence("run_outcomes_old_rows", "orders", 3);
  getDb().prepare("UPDATE spine_events SET connector_instance_id = NULL WHERE run_id = ?").run("run_outcomes_old_rows");

  const res = await fetchRunStatus("run_outcomes_old_rows");

  assert.deepEqual(res._body.record_outcomes, { permanently_rejected: 2, unaccounted_by_stream: { orders: 3 } });
});

test("run-status route: a run whose connection cannot be read reports no rejected total from batch events", async (t) => {
  freshDb(t);
  await emitBatch("run_outcomes_no_owner", "orders", 5);
  await emitEvidence("run_outcomes_no_owner", "orders", 3);
  await emitCompleted("run_outcomes_no_owner", { connector_instance_id: undefined });

  const res = await fetchRunStatus("run_outcomes_no_owner");

  assert.equal(res._body.status, "completed");
  assert.equal("permanently_rejected" in res._body.record_outcomes, false);
  assert.deepEqual(res._body.record_outcomes.unaccounted_by_stream, {});
});

test("run-status route: terminal event wins over not-yet-finalized flight state", async (t) => {
  await freshDb(t);
  await emitStarted("run_racing");
  await emitFailed("run_racing");

  const app = makeApp();
  mountRefRunStatus(
    app,
    makeSpineCtx({
      controller: {
        findActiveRunByRunId: () => ({
          connector_id: CONNECTOR_ID,
          connector_instance_id: CONNECTION_ID,
          run_id: "run_racing",
          started_at: "2026-06-10T19:05:40.000Z",
          trace_id: "trace_status_1",
        }),
      },
    })
  );
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_racing" } }, res);
  assert.equal(res._body.status, "failed", "durable terminal status wins over in-memory flight state");
});

// ---------------------------------------------------------------------------
// Started-without-terminal fallback
// ---------------------------------------------------------------------------

test("run-status route: started run with no terminal event and no flight state reads active", async (t) => {
  await freshDb(t);
  await emitStarted("run_orphaned");

  const app = makeApp();
  mountRefRunStatus(app, makeSpineCtx());
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_orphaned" } }, res);

  assert.equal(res._status, 200);
  assert.equal(res._body.status, "active");
  assert.equal(res._body.connector_id, CONNECTOR_ID);
  assert.equal(res._body.started_at, "2026-06-10T19:05:40.278Z");
  assert.equal(res._body.completed_at, null);
});

test("run-status route: browser-surface-only failure resolves instead of dangling 404", async (t) => {
  await freshDb(t);
  await emitSpineEvent({
    actor_id: "chase",
    actor_type: "runtime",
    data: {
      browser_surface: {
        browser_surface_lease_id: "lease_surface_failed",
        browser_surface_profile_key: "chase:cin_expired_setup",
        browser_surface_status: "surface_failed",
        browser_surface_wait_reason: "surface_unhealthy",
        pending_run_id: "run_surface_failed",
      },
      source: { id: "chase", kind: "connector" },
    },
    event_type: "run.browser_surface_failed",
    object_id: "run_surface_failed",
    object_type: "run",
    occurred_at: "2026-06-10T19:07:00.000Z",
    run_id: "run_surface_failed",
    source_id: "chase",
    source_kind: "connector",
    status: "surface_failed",
    trace_id: "trace_surface_failed",
  });

  const app = makeApp();
  mountRefRunStatus(app, makeSpineCtx());
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_surface_failed" } }, res);

  assert.equal(res._status, 200);
  assert.equal(res._body.object, "run_status");
  assert.equal(res._body.run_id, "run_surface_failed");
  assert.equal(res._body.status, "surface_failed");
  assert.equal(res._body.connector_id, "chase");
  assert.equal(res._body.connector_instance_id, "cin_expired_setup");
  assert.equal(res._body.completed_at, "2026-06-10T19:07:00.000Z");
  assert.equal(res._body.terminal_reason, "surface_unhealthy");
  assert.deepEqual(res._body.failure, {
    connector_error_message: null,
    message: null,
    origin: "browser_surface",
    reason: "surface_unhealthy",
  });
  assert.equal(res._body.links.timeline, "/_ref/runs/run_surface_failed/timeline");
});

// ---------------------------------------------------------------------------
// Unknown id → typed 404
// ---------------------------------------------------------------------------

test("run-status route: unknown run id gets the typed not_found envelope", async (t) => {
  await freshDb(t);
  const app = makeApp();
  mountRefRunStatus(app, makeSpineCtx());
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_never_existed" } }, res);
  assert.equal(res._status, 404);
  assert.equal(res._body.error.code, "not_found");
  assert.equal(res._body.error.param, "run_id");
  assert.match(res._body.error.message, TOP_LEVEL_REGEX_1);
});

test("run-status route: no controller configured still resolves spine-known runs", async (t) => {
  await freshDb(t);
  await emitStarted("run_no_controller");
  await emitFailed("run_no_controller");

  const app = makeApp();
  mountRefRunStatus(app, makeSpineCtx({ controller: null }));
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_no_controller" } }, res);
  assert.equal(res._status, 200);
  assert.equal(res._body.status, "failed");
});

// ---------------------------------------------------------------------------
// URL decoding + error path
// ---------------------------------------------------------------------------

test("run-status route: URL-encoded runId is decoded before lookup", async () => {
  const seen: string[] = [];
  const app = makeApp();
  mountRefRunStatus(
    app,
    makeCtx({
      controller: {
        findActiveRunByRunId: (runId) => {
          seen.push(runId);
          return null;
        },
      },
    })
  );
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run%2Fwith%2Fslashes" } }, res);
  assert.deepEqual(seen, ["run/with/slashes"]);
  assert.equal(res._status, 404, "decoded-but-unknown id still gets the typed 404");
});

test("run-status route: lookup throws → handleError called", async () => {
  const errorsHandled: unknown[] = [];
  const app = makeApp();
  mountRefRunStatus(
    app,
    makeCtx({
      getRunTerminalEvent: () => {
        throw new Error("spine exploded");
      },
      handleError: (_res, err) => {
        errorsHandled.push(err);
      },
    })
  );
  const res = makeRes();
  await getRoute(app, ROUTE)({ params: { runId: "run_abc" } }, res);
  assert.equal(errorsHandled.length, 1);
  // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
  const handledError = errorsHandled[0];
  assert.ok(handledError instanceof Error);
  assert.match(handledError.message, TOP_LEVEL_REGEX_2);
});
