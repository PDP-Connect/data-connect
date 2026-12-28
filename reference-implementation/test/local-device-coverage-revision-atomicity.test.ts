// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Atomicity of the per-connection collection revision. The server allocates
// the next revision inside the same transaction as the durable event it
// orders: each device batch record write, the batch acceptance (the replay
// decision), a delivered failure report, a terminal run commit and the legacy
// split terminal report. A refusal has no other durable effect, so its
// revision is its only write. If the revision cannot be recorded, the request
// fails and nothing is admitted; no catch turns that into a definitive answer.
//
// Interleavings are deterministic: the device ingest phase hook pauses a batch
// between its committed boundaries, and a database trigger makes every
// revision write fail. Every test runs on SQLite, and on a real PostgreSQL
// database when PDPP_TEST_POSTGRES_URL names one.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout, setImmediate as yieldImmediate } from "node:timers/promises";

import { validateResponse } from "@pdpp/reference-contract";

import type { Controller } from "../runtime/controller.ts";

import { COLLECTOR_PROTOCOL_VERSION } from "../server/collector-protocol.ts";
import {
  __testOnlySetFoldPauseHook,
  foldConnectorSummaryStreamFacts,
  getConnectorSummaryEvidence,
  reconcileDirtyConnectorSummaryEvidence,
} from "../server/connector-summary-read-model.ts";
import { withConnectorInstanceWrite } from "../server/connector-instance-write-coordinator.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { fingerprintDeviceAttemptManifest } from "../server/device-ingest-attempt-context.ts";
import { startServer } from "../server/index.ts";
import {
  buildStoredCollectionScope,
  COLLECTION_SCOPE_STATE_KEY,
  readStoredCollectionScope,
} from "../server/local-collection-scope.ts";
import { __setLocalCollectorReleaseForTest } from "../server/local-collector-profiles.ts";
import { detachFromRequest, personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { __setPostgresAdmissionLockedPhaseHookForTest } from "../server/postgres-records.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import { getSyncState, putSyncState } from "../server/records.ts";
import {
  getConnectorDetail,
  getConnectorSummaryForRoute,
  getOwnerConnectionDiagnostics,
  listConnectorSummaries,
} from "../server/ref-control.ts";
import { __setDeviceIngestPhaseFaultHookForTest } from "../server/routes/ref-device-exporters.ts";
import {
  __setLocalCoverageFenceReadHookForTest,
  beginStorageEpochAfterRestore,
  isCollectionRevisionUnavailable,
  issueCollectionRunSequence,
  RunStartConflictError,
} from "../server/stores/collection-revision-store.ts";
import { getDefaultDeviceExporterStore } from "../server/stores/device-exporter-store.ts";
import { commitTerminalRun } from "../server/stores/terminal-run-commit-store.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { duringLongIndexStep } from "./helpers/during-long-index-step.ts";
const defaultOwnerScope = personScopeFromCheckedSubject("owner_local", "owner_session");
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

type Backend = "postgres" | "sqlite";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const BACKENDS: readonly Backend[] = ["sqlite", "postgres"];
const CONNECTOR_ID = "claude-code";
const OWNER_PASSWORD = "local-coverage-revision-atomicity-password";
const PROTOCOL_HEADERS = { "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION };
const CSRF_FIELD_PATTERN = /<input type="hidden" name="_csrf" value="([^"]+)"\s*\/>/;
const PROFILE = {
  connector_id: CONNECTOR_ID,
  protocol_capabilities: ["RUN_COVERAGE_V1"],
  protocol_version: "0.2.0",
  streams: [
    {
      coverage_stores: ["projects"],
      coverage_strategy: "checkpoint_window",
      name: "sessions",
      primary_key: ["id"],
    },
    {
      coverage_stores: ["derived_messages"],
      coverage_strategy: "checkpoint_window",
      name: "messages",
      primary_key: ["id"],
    },
  ],
  version: "0.0.0-revision-atomicity",
};
const ARTIFACT_DIGEST = `sha256:${createHash("sha256").update(JSON.stringify(PROFILE)).digest("hex")}`;
const SERVER_RELEASE = { artifactDigest: ARTIFACT_DIGEST, manifest: PROFILE };
const EMITTED_AT = "2026-10-22T12:00:00.000Z";

interface Enrolled {
  readonly connector_instance_id: string;
  readonly device_id: string;
  readonly device_token: string;
  readonly source_instance_id: string;
}

interface Lane {
  readonly asUrl: string;
  readonly backend: Backend;
  readonly controller?: Controller;
  readonly enrolled: Enrolled;
}

interface JsonResponse {
  readonly body: Record<string, unknown> | null;
  readonly status: number;
}

interface Projection {
  readonly asOf: Record<string, unknown> | null;
  readonly axis: string;
  /**
   * A connector report stands and nothing retired it: the axis is `unknown`
   * (the runtime holds no evidence of the source) and the coverage condition
   * names the report. `false` for retired or absent proof.
   */
  readonly reportedCollected: boolean;
}

interface HighWater {
  readonly event: string | null;
  readonly revision: number;
  readonly runId: string | null;
}

type ProducerRunCoverageVerdict = {
  readonly collection_scope: string;
  readonly streams: readonly {
    readonly scoped: boolean;
    readonly stores: readonly {
      readonly status: "collected" | "partial" | "unavailable" | "failed";
      readonly store: string;
    }[];
    readonly stream: string;
  }[];
  readonly version: 1;
};

type TerminalCommit = Parameters<typeof commitTerminalRun>[0];

function testName(backend: Backend, name: string): string {
  return backend === "postgres" ? `${name} [real PostgreSQL]` : name;
}

const POSTGRES_SKIP = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset";

const READS = /^\s*SELECT\b/i;

/** Run a statement on the lane's backend. Postgres takes `$n` placeholders; SQLite takes `?`. */
async function sql(lane: Pick<Lane, "backend">, sqlite: string, postgres: string, params: unknown[] = []) {
  if (lane.backend === "postgres") {
    return (await postgresQuery(postgres, params)).rows as Record<string, unknown>[];
  }
  const statement = getDb().prepare(sqlite);
  if (READS.test(sqlite)) {
    return statement.all(...params) as Record<string, unknown>[];
  }
  statement.run(...params);
  return [];
}

async function requestJson(url: string, init: RequestInit = {}): Promise<JsonResponse> {
  const resp = await fetch(url, { ...init, headers: { Accept: "application/json", ...init.headers } });
  const text = await resp.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A non-JSON response keeps a null body; the status assertion reports it.
  }
  return { body, status: resp.status };
}

function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<JsonResponse> {
  return requestJson(url, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...headers },
    method: "POST",
  });
}

function setCookiePair(resp: Response, name: string): string | null {
  for (const header of resp.headers.getSetCookie()) {
    const [pair] = header.split(";");
    if (pair?.startsWith(`${name}=`)) {
      return pair;
    }
  }
  return null;
}

async function ownerSessionCookie(asUrl: string): Promise<string> {
  const page = await fetch(`${asUrl}/owner/login`, { headers: { Accept: "text/html" }, redirect: "manual" });
  const csrfCookie = setCookiePair(page, "pdpp_owner_csrf") ?? "";
  const csrfField = CSRF_FIELD_PATTERN.exec(await page.text())?.[1] ?? "";
  const login = await fetch(`${asUrl}/owner/login`, {
    body: new URLSearchParams({ _csrf: csrfField, password: OWNER_PASSWORD, return_to: "/" }).toString(),
    headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie },
    method: "POST",
    redirect: "manual",
  });
  const session = setCookiePair(login, "pdpp_owner_session");
  assert.ok(session, `owner login should set pdpp_owner_session (status ${login.status})`);
  return session;
}

async function enroll(asUrl: string, cookie: string): Promise<Enrolled> {
  const code = await postJson(
    `${asUrl}/_ref/device-exporters/enrollment-codes`,
    { connector_id: CONNECTOR_ID, local_binding_name: "revision-atomicity-laptop" },
    { Cookie: cookie }
  );
  assert.equal(code.status, 201, JSON.stringify(code.body));
  const enrolled = await postJson(
    `${asUrl}/_ref/device-exporters/enroll`,
    { enrollment_code: String(code.body?.enrollment_code) },
    PROTOCOL_HEADERS
  );
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  const body = enrolled.body ?? {};
  return {
    connector_instance_id: String(body.connector_instance_id),
    device_id: String(body.device_id),
    device_token: String(body.device_token),
    source_instance_id: String(body.source_instance_id),
  };
}

/** Narrow the enrolled catalog manifest to the release's two streams, as a catalog update does. */
async function registerFixtureManifest(
  lane: Lane,
  options: {
    readonly inventoryOnly?: readonly string[];
    readonly nonRequired?: readonly string[];
  } = {}
): Promise<void> {
  const [row] = await sql(
    lane,
    "SELECT manifest FROM connectors WHERE connector_id = ?",
    "SELECT manifest::text AS manifest FROM connectors WHERE connector_id = $1",
    [CONNECTOR_ID]
  );
  assert.ok(row, "enrolment registers the claude-code catalog manifest");
  const catalog = JSON.parse(String(row.manifest)) as Record<string, unknown> & { streams: Record<string, unknown>[] };
  const streams = PROFILE.streams.map((release) => {
    const declared = catalog.streams.find((stream) => stream.name === release.name);
    assert.ok(declared, `the catalog declares ${release.name}`);
    return {
      ...declared,
      coverage_stores: release.coverage_stores,
      coverage_strategy: release.coverage_strategy,
      ...(options.nonRequired?.includes(release.name) ? { required: false } : {}),
      ...(options.inventoryOnly?.includes(release.name) ? { coverage_policy: "inventory_only" } : {}),
    };
  });
  await sql(
    lane,
    "UPDATE connectors SET manifest = ? WHERE connector_id = ?",
    "UPDATE connectors SET manifest = $1::jsonb WHERE connector_id = $2",
    [JSON.stringify({ ...catalog, streams }), CONNECTOR_ID]
  );
  await sql(
    lane,
    "UPDATE connector_instances SET manifest_generation = manifest_generation + 1 WHERE connector_instance_id = ?",
    "UPDATE connector_instances SET manifest_generation = manifest_generation + 1 WHERE connector_instance_id = $1",
    [lane.enrolled.connector_instance_id]
  );
}

interface ServerDatabase {
  readonly dbPath: string;
  readonly postgresUrl?: string;
}

async function withServerLane(
  backend: Backend,
  options: ServerDatabase,
  run: (lane: Lane) => Promise<void>
): Promise<void> {
  const previousDatabaseUrl = process.env.PDPP_DATABASE_URL;
  if (options.postgresUrl) {
    initDb(":memory:");
    process.env.PDPP_DATABASE_URL = options.postgresUrl;
  }
  let server: Awaited<ReturnType<typeof startServer>>;
  try {
    server = await startServer({
      asPort: 0,
      dbPath: options.dbPath,
      ownerAuthPassword: OWNER_PASSWORD,
      quiet: true,
      rsPort: 0,
    });
  } finally {
    if (previousDatabaseUrl === undefined) {
      delete process.env.PDPP_DATABASE_URL;
    } else {
      process.env.PDPP_DATABASE_URL = previousDatabaseUrl;
    }
  }
  await server.startupBackfillDone?.catch(() => undefined);
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const cookie = await ownerSessionCookie(asUrl);
    const enrolled = await enroll(asUrl, cookie);
    // Pairing stores the shipped manifest, so the fixture release takes effect after it.
    __setLocalCollectorReleaseForTest(CONNECTOR_ID, SERVER_RELEASE);
    const lane = { asUrl, backend, controller: server.controller, enrolled };
    await registerFixtureManifest(lane);
    await run(lane);
  } finally {
    __setDeviceIngestPhaseFaultHookForTest(null);
    __setLocalCollectorReleaseForTest(CONNECTOR_ID, null);
    await closeTestServer(server);
    if (options.postgresUrl) {
      await closePostgresStorage().catch(() => undefined);
    }
    closeDb();
  }
}

let databaseCounter = 0;

/** Run on a database of its own; without a template it is built cold. */
async function withPostgresDatabase(
  templateName: string | null,
  run: (postgresUrl: string) => Promise<void>
): Promise<void> {
  assert.ok(POSTGRES_URL, "the Postgres lane requires PDPP_TEST_POSTGRES_URL");
  databaseCounter += 1;
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_revision_atomicity_${process.pid}_${databaseCounter}`,
      templateName,
    },
    run
  );
}

async function withLane(
  backend: Backend,
  run: (lane: Lane) => Promise<void>,
  /** Changes the database before the server starts on it, as an older version left it. The database is then built cold. */
  prepare?: (database: ServerDatabase) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-revision-atomicity-"));
  try {
    if (backend === "sqlite") {
      const database = { dbPath: join(dir, "pdpp.sqlite") };
      await prepare?.(database);
      await withServerLane(backend, database, run);
      return;
    }
    await withPostgresDatabase(
      prepare ? null : (process.env.PDPP_TEST_POSTGRES_TEMPLATE ?? null),
      async (postgresUrl) => {
        const database = { dbPath: ":memory:", postgresUrl };
        await prepare?.(database);
        await withServerLane(backend, database, run);
      }
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

function deviceUrl(lane: Lane, suffix: string): string {
  return `${lane.asUrl}/_ref/device-exporters/${encodeURIComponent(lane.enrolled.device_id)}${suffix}`;
}

function sourceUrl(lane: Lane, suffix: string): string {
  return deviceUrl(lane, `/source-instances/${encodeURIComponent(lane.enrolled.source_instance_id)}${suffix}`);
}

function authHeaders(lane: Lane): Record<string, string> {
  return { Authorization: `Bearer ${lane.enrolled.device_token}`, ...PROTOCOL_HEADERS };
}

function canonical(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .sort()
      .filter((key) => object[key] !== undefined)
      .map((key) => [key, canonical(object[key])])
  );
}

function sessionRecords(...ids: string[]): Record<string, unknown>[] {
  return ids.map((id) => ({ data: { id }, emitted_at: EMITTED_AT, record_key: id, stream: "sessions" }));
}

function batchBody(lane: Lane, batchId: string, records: Record<string, unknown>[]): Record<string, unknown> {
  return {
    batch_id: batchId,
    batch_seq: 0,
    body_hash: createHash("sha256")
      .update(JSON.stringify(canonical(records)))
      .digest("hex"),
    connector_id: CONNECTOR_ID,
    device_id: lane.enrolled.device_id,
    records,
    source_instance_id: lane.enrolled.source_instance_id,
  };
}

function postBatch(lane: Lane, body: Record<string, unknown>): Promise<JsonResponse> {
  return postJson(deviceUrl(lane, "/ingest-batches"), body, authHeaders(lane));
}

function postFailureReport(lane: Lane, runId: string): Promise<JsonResponse> {
  return postJson(
    sourceUrl(lane, "/local-collector-gaps"),
    {
      connector_id: CONNECTOR_ID,
      first_seen_at: EMITTED_AT,
      last_run_id: runId,
      next_attempt_backoff_ms: 0,
      reason: "connector_child_failure",
      retryable: true,
      source_instance_id: lane.enrolled.source_instance_id,
    },
    authHeaders(lane)
  );
}

/** Register a run at its start, as the runtime does before its scan. Returns the issued sequence. */
async function issueRun(
  lane: Lane,
  runId: string,
  identity: { readonly deviceId?: string; readonly sourceInstanceId?: string } = {}
): Promise<number> {
  const { issued } = await issueCollectionRunSequence({
    connectorInstanceId: lane.enrolled.connector_instance_id,
    deviceId: identity.deviceId ?? lane.enrolled.device_id,
    runId,
    sourceInstanceId: identity.sourceInstanceId ?? lane.enrolled.source_instance_id,
  });
  return issued.runSequence;
}

/** A v2 terminal proof for both streams, bound to the server's release, for a run registered at its start. Returns the commit so a test can replay it. */
async function commitProof(lane: Lane, runId: string): Promise<TerminalCommit> {
  await issueRun(lane, runId);
  return await commitIssuedProof(lane, runId);
}

/** `commitProof` for a run that is already registered, or deliberately is not. */
async function commitIssuedProof(
  lane: Lane,
  runId: string,
  identity: Partial<TerminalCommit> = {}
): Promise<TerminalCommit> {
  const commit = { ...(await buildProof(lane, runId)), ...identity };
  const result = await commitTerminalRun(commit);
  assert.equal(result.replayed, false, `run ${runId} commits a new terminal proof`);
  return commit;
}

/** The device's last heartbeat: a drained outbox, as after a complete run. */
async function markDrained(lane: Lane): Promise<void> {
  await getDefaultDeviceExporterStore().markSourceInstanceHeartbeat(
    lane.enrolled.device_id,
    lane.enrolled.source_instance_id,
    {
      lastError: null,
      outboxDiagnostics: { dead_letter: 0, pending: 0, stale_leases: 0, succeeded: 1, total: 1 },
      receivedAt: new Date().toISOString(),
      recordsPending: 0,
      status: "healthy",
    }
  );
}

/** The v2 terminal commit `commitProof` sends, not yet committed. */
async function buildProof(
  lane: Lane,
  runId: string,
  stateDelta: TerminalCommit["stateDelta"] = {}
): Promise<TerminalCommit> {
  const { connector_instance_id: connectorInstanceId, device_id: deviceId } = lane.enrolled;
  const sourceInstanceId = lane.enrolled.source_instance_id;
  await markDrained(lane);
  const [instance] = await sql(
    lane,
    "SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = ?",
    "SELECT manifest_generation::integer AS manifest_generation FROM connector_instances WHERE connector_instance_id = $1",
    [connectorInstanceId]
  );
  const bindings = {
    artifact_digest: ARTIFACT_DIGEST,
    binding_generation: Number(instance?.manifest_generation),
    manifest_fingerprint: fingerprintDeviceAttemptManifest(PROFILE),
    runtime_accounting: {
      checkpoint_eligible: true,
      detail_complete: true,
      durable_admission: true,
      outstanding_debt: 0,
      stream_evidence_consistent: true,
    },
    server_artifact_digest: ARTIFACT_DIGEST,
  };
  const stream = (name: string, store: string) => ({
    ...bindings,
    checkpoint: "committed",
    collected: 0,
    considered: null,
    coverage_statuses: ["collected"],
    covered: null,
    pending_detail_gaps: 0,
    scoped: true,
    skipped: null,
    stores: [{ status: "collected", store }],
    stream: name,
  });
  // The proof measures the collection boundary the connection declares (enrolment sets a window).
  const scopeProjection = await getSyncState(
    { connector_id: CONNECTOR_ID, connector_instance_id: connectorInstanceId },
    { allowedStreams: new Set([COLLECTION_SCOPE_STATE_KEY]), grantId: null }
  );
  const declaredScope = readStoredCollectionScope({
    [COLLECTION_SCOPE_STATE_KEY]: scopeProjection.state[COLLECTION_SCOPE_STATE_KEY] ?? null,
  });
  assert.ok(declaredScope.fingerprint, "the connection declares its collection boundary");
  const commit: TerminalCommit = {
    collectionBoundary: declaredScope.fingerprint,
    commitId: `commit_${runId}`,
    connectorId: CONNECTOR_ID,
    connectorInstanceId,
    deviceId,
    envelopeHash: `envelope_${runId}`,
    normalizedFacts: [stream("sessions", "projects"), stream("messages", "derived_messages")],
    runId,
    sourceInstanceId,
    stateDelta,
    version: 2,
  };
  return commit;
}

async function projection(lane: Lane): Promise<Projection> {
  // Fault hooks call this from inside a request being handled; the repair is server work, not that request.
  await detachFromRequest(() => reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null));
  const summary = (await listConnectorSummaries(null, { scope: defaultOwnerScope })).find(
    (row) => row.connector_instance_id === lane.enrolled.connector_instance_id
  );
  assert.ok(summary, "the lane's connection is projected");
  return {
    asOf: (summary.coverage_as_of as Record<string, unknown> | null) ?? null,
    axis: summary.connection_health.axes.coverage,
    reportedCollected: hasReportedCollectedCondition(summary.connection_health),
  };
}

function hasReportedCollectedCondition(health: {
  readonly conditions: readonly { readonly type: string; readonly reason?: string }[];
}): boolean {
  return health.conditions.some(
    (condition) => condition.type === "SourceCoverageComplete" && condition.reason === "coverage_reported_collected"
  );
}

/**
 * The same projection through the connection-detail path, which reads the
 * declared scope before it reads the revision fence (the page path batches the
 * fence first). The boundary guard decides the result on this path.
 */
async function detailProjection(lane: Lane): Promise<Projection> {
  await detachFromRequest(() => reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null));
  const summary = await getConnectorSummaryForRoute(lane.enrolled.connector_instance_id);
  assert.ok(summary && "connection_health" in summary, "the lane's connection is projected by route");
  return {
    asOf: (summary.coverage_as_of as Record<string, unknown> | null) ?? null,
    axis: summary.connection_health.axes.coverage,
    reportedCollected: hasReportedCollectedCondition(summary.connection_health),
  };
}

async function assertCovered(lane: Lane, runId: string, message: string): Promise<void> {
  const projected = await projection(lane);
  assert.equal(projected.axis, "unknown", `${message}: a connector report is never complete coverage`);
  assert.equal(projected.reportedCollected, true, `${message}: the connector's report stands`);
  assert.equal(projected.asOf?.run_id, runId, `${message}: the coverage names its run`);
}

async function assertRetired(lane: Lane, message: string): Promise<void> {
  const projected = await projection(lane);
  assert.equal(projected.axis, "unknown", `${message}: ${JSON.stringify(projected)}`);
  assert.equal(projected.reportedCollected, false, `${message}: a retired report is not a standing report`);
  assert.equal(projected.asOf, null, `${message}: retired coverage carries no as-of`);
}

laneTest("placement: direct runNow refuses a local-device connection at shared admission", async (lane) => {
  assert.ok(lane.controller, "server controller is available");
  await assert.rejects(
    lane.controller.runNow(CONNECTOR_ID, {
      connectorInstanceId: lane.enrolled.connector_instance_id,
      runId: "run-local-device-server-run-refused",
    }),
    (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, "local_device_control_unsupported");
      assert.ok((error as Error).message.includes("cannot be started by the reference server"));
      return true;
    }
  );
  const [run] = await sql(
    lane,
    "SELECT run_id FROM run_history WHERE run_id = ?",
    "SELECT run_id FROM run_history WHERE run_id = $1",
    ["run-local-device-server-run-refused"]
  );
  assert.equal(run, undefined, "admission refuses before a server run record is written");
});

laneTest("placement: webhook-triggered runNow refuses a local-device connection at shared admission", async (lane) => {
  assert.ok(lane.controller, "server controller is available");
  await assert.rejects(
    lane.controller.runNow(CONNECTOR_ID, {
      connectorInstanceId: lane.enrolled.connector_instance_id,
      runId: "run-local-device-webhook-refused",
      sourceWebhookEvent: {
        action: "schedule_run",
        bodyHash: "a".repeat(64),
        eventId: "evt-local-device-webhook-refused",
        receivedAt: EMITTED_AT,
        sourceId: "source-webhook-local-device-refused",
      },
      triggerKind: "webhook",
    }),
    (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, "local_device_control_unsupported");
      assert.ok((error as Error).message.includes("cannot be started by the reference server"));
      return true;
    }
  );
  const [run] = await sql(
    lane,
    "SELECT run_id FROM run_history WHERE run_id = ?",
    "SELECT run_id FROM run_history WHERE run_id = $1",
    ["run-local-device-webhook-refused"]
  );
  assert.equal(run, undefined, "webhook admission refuses before a server run record is written");
});

async function highWater(lane: Lane): Promise<HighWater> {
  const [row] = await sql(
    lane,
    `SELECT collection_revision AS revision, collection_revision_event AS event, collection_revision_run_id AS run_id
       FROM connector_instances WHERE connector_instance_id = ?`,
    `SELECT collection_revision::text AS revision, collection_revision_event AS event,
            collection_revision_run_id AS run_id
       FROM connector_instances WHERE connector_instance_id = $1`,
    [lane.enrolled.connector_instance_id]
  );
  assert.ok(row, "the connection has a revision row");
  return {
    event: (row.event as string | null) ?? null,
    revision: Number(row.revision),
    runId: (row.run_id as string | null) ?? null,
  };
}

async function sessionRecordCount(lane: Lane): Promise<number> {
  const [row] = await sql(
    lane,
    "SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = ? AND stream = 'sessions'",
    "SELECT COUNT(*)::integer AS n FROM records WHERE connector_instance_id = $1 AND stream = 'sessions'",
    [lane.enrolled.connector_instance_id]
  );
  return Number(row?.n ?? 0);
}

async function openGapCount(lane: Lane): Promise<number> {
  const [row] = await sql(
    lane,
    "SELECT COUNT(*) AS n FROM connector_detail_gaps WHERE connector_instance_id = ?",
    "SELECT COUNT(*)::integer AS n FROM connector_detail_gaps WHERE connector_instance_id = $1",
    [lane.enrolled.connector_instance_id]
  );
  return Number(row?.n ?? 0);
}

/**
 * Make every write that advances a collection revision fail, as a storage
 * fault would. With `event`, only the advance for that event kind fails, so
 * a test can fail one step of a multi-step request after earlier steps
 * committed.
 */
async function failRevisionWrites(lane: Lane, event?: string): Promise<() => Promise<void>> {
  const only = (column: string) => (event ? ` AND ${column} = '${event}'` : "");
  if (lane.backend === "postgres") {
    await postgresQuery(`CREATE FUNCTION pdpp_test_fail_collection_revision() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected collection revision failure'; END $$`);
    await postgresQuery(`CREATE TRIGGER pdpp_test_fail_collection_revision
      BEFORE UPDATE OF collection_revision ON connector_instances FOR EACH ROW
      WHEN (NEW.collection_revision IS DISTINCT FROM OLD.collection_revision${only("NEW.collection_revision_event")})
      EXECUTE FUNCTION pdpp_test_fail_collection_revision()`);
    return async () => {
      await postgresQuery("DROP TRIGGER pdpp_test_fail_collection_revision ON connector_instances");
      await postgresQuery("DROP FUNCTION pdpp_test_fail_collection_revision()");
    };
  }
  getDb().exec(`CREATE TRIGGER pdpp_test_fail_collection_revision
    BEFORE UPDATE OF collection_revision ON connector_instances
    WHEN NEW.collection_revision IS NOT OLD.collection_revision${only("NEW.collection_revision_event")}
    BEGIN SELECT RAISE(ABORT, 'injected collection revision failure'); END`);
  return () => {
    getDb().exec("DROP TRIGGER pdpp_test_fail_collection_revision");
    return Promise.resolve();
  };
}

/** Fail run-start persistence once, then let the terminal route record its unregistered run. */
async function failRunStartWrites(lane: Lane): Promise<() => Promise<void>> {
  if (lane.backend === "postgres") {
    await postgresQuery(`CREATE FUNCTION pdpp_test_fail_run_start() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected run-start failure'; END $$`);
    await postgresQuery(`CREATE TRIGGER pdpp_test_fail_run_start
      BEFORE INSERT ON collection_run_sequences FOR EACH ROW
      EXECUTE FUNCTION pdpp_test_fail_run_start()`);
    return async () => {
      await postgresQuery("DROP TRIGGER pdpp_test_fail_run_start ON collection_run_sequences");
      await postgresQuery("DROP FUNCTION pdpp_test_fail_run_start()");
    };
  }
  getDb().exec(`CREATE TRIGGER pdpp_test_fail_run_start
    BEFORE INSERT ON collection_run_sequences
    BEGIN SELECT RAISE(ABORT, 'injected run-start failure'); END`);
  return () => {
    getDb().exec("DROP TRIGGER pdpp_test_fail_run_start");
    return Promise.resolve();
  };
}

/** A promise the test resolves to release a paused batch. */
function gate(): { readonly open: () => void; readonly wait: Promise<void> } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

/** Register one test per backend. The Postgres one skips without a dedicated test database. */
function laneTest(
  name: string,
  body: (lane: Lane, context: TestContext) => Promise<void>,
  prepare?: (database: ServerDatabase) => Promise<void>
): void {
  for (const backend of BACKENDS) {
    test(testName(backend, name), { skip: backend === "postgres" ? POSTGRES_SKIP : false }, (context) =>
      withLane(backend, (lane) => body(lane, context), prepare)
    );
  }
}

laneTest("a refused batch whose revision cannot be recorded fails the request", async (lane) => {
  await commitProof(lane, "run-a");
  await assertCovered(lane, "run-a", "run A's proof is current");
  const refused = { ...batchBody(lane, "batch-bad-hash", sessionRecords("s-1")), body_hash: "0".repeat(64) };

  const restore = await failRevisionWrites(lane);
  const failed = await postBatch(lane, refused);
  await restore();
  assert.equal(failed.status, 503, `an unrecorded refusal is not a definitive answer: ${JSON.stringify(failed.body)}`);
  assert.equal((failed.body?.error as Record<string, unknown> | undefined)?.code, "device_ingest_retryable");

  const answered = await postBatch(lane, refused);
  assert.equal(answered.status, 400, JSON.stringify(answered.body));
  await assertRetired(lane, "the recorded refusal retires run A's proof");
  assert.equal((await highWater(lane)).event, "batch_rejected");
});

laneTest("a batch whose revision cannot be recorded admits no record", async (lane) => {
  await commitProof(lane, "run-a");
  const batch = batchBody(lane, "batch-unrecorded", sessionRecords("s-1", "s-2"));
  const before = await highWater(lane);

  const restore = await failRevisionWrites(lane);
  const failed = await postBatch(lane, batch);
  await restore();
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  assert.equal(await sessionRecordCount(lane), 0, "no record is durable without its revision");
  assert.deepEqual(await highWater(lane), before, "nothing advanced the revision");
  await assertCovered(lane, "run-a", "the server admitted nothing after run A");

  const retried = await postBatch(lane, batch);
  assert.equal(retried.status, 201, JSON.stringify(retried.body));
  assert.equal(await sessionRecordCount(lane), 2);
  await assertRetired(lane, "the admitted batch retires run A's proof");
  assert.equal((await highWater(lane)).event, "batch_accepted");
});

laneTest("a crash after a batch record is durable cannot leave the earlier proof current", async (lane) => {
  await commitProof(lane, "run-a");
  const observed: Array<[string, string, boolean]> = [];
  __setDeviceIngestPhaseFaultHookForTest(async (point, inputIndex) => {
    if (point === "after-durable-record" || point === "after-durable-phase") {
      // The process could die here. What the owner would see is what is durable now.
      const projected = await projection(lane);
      observed.push([`${point}${inputIndex === undefined ? "" : `:${inputIndex}`}`, projected.axis, projected.reportedCollected]);
    }
  });
  const accepted = await postBatch(lane, batchBody(lane, "batch-crash-window", sessionRecords("s-1", "s-2")));
  __setDeviceIngestPhaseFaultHookForTest(null);
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  assert.deepEqual(observed, [
    ["after-durable-record:0", "unknown", false],
    ["after-durable-record:1", "unknown", false],
    ["after-durable-phase", "unknown", false],
  ]);
  await assertRetired(lane, "the accepted batch retires run A's proof");
});

laneTest(
  "a terminal proof committed inside a batch is retired by the batch's later record and acceptance",
  async (lane) => {
    const observed: Array<[string, string, unknown, boolean]> = [];
    __setDeviceIngestPhaseFaultHookForTest(async (point, inputIndex) => {
      if (point === "after-durable-record" && inputIndex === 0) {
        await commitProof(lane, "run-b");
        const projected = await projection(lane);
        observed.push(["proof", projected.axis, projected.asOf?.run_id, projected.reportedCollected]);
      } else if (point === "after-durable-record" && inputIndex === 1) {
        const projected = await projection(lane);
        observed.push(["record after proof", projected.axis, projected.asOf?.run_id ?? null, projected.reportedCollected]);
      }
    });
    const accepted = await postBatch(lane, batchBody(lane, "batch-straddles-proof", sessionRecords("s-1", "s-2")));
    __setDeviceIngestPhaseFaultHookForTest(null);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.deepEqual(observed, [
      ["proof", "unknown", "run-b", true],
      ["record after proof", "unknown", null, false],
    ]);
    await assertRetired(lane, "the acceptance is later than run B's proof");
    assert.equal((await highWater(lane)).event, "batch_accepted");
  }
);

laneTest("two interleaved batches and a terminal commit: the newest event decides", async (lane) => {
  const paused = gate();
  const reachedPause = gate();
  __setDeviceIngestPhaseFaultHookForTest(async (point, _inputIndex, identity) => {
    if (point === "after-durable-phase" && identity?.batchId === "batch-x") {
      reachedPause.open();
      await paused.wait;
    }
  });
  const x = postBatch(lane, batchBody(lane, "batch-x", sessionRecords("x-1")));
  await reachedPause.wait;
  const y = await postBatch(lane, batchBody(lane, "batch-y", sessionRecords("y-1")));
  assert.equal(y.status, 201, JSON.stringify(y.body));
  await commitProof(lane, "run-b");
  await assertCovered(lane, "run-b", "run B's proof is newer than batch Y");

  paused.open();
  const xResult = await x;
  __setDeviceIngestPhaseFaultHookForTest(null);
  assert.equal(xResult.status, 201, JSON.stringify(xResult.body));
  await assertRetired(lane, "batch X's acceptance is newer than run B's proof");

  await commitProof(lane, "run-c");
  await assertCovered(lane, "run-c", "run C's proof is the newest event");
});

laneTest(
  "replaying a stored terminal response allocates no revision and does not restore a retired proof",
  async (lane) => {
    const proof = await commitProof(lane, "run-b");
    await assertCovered(lane, "run-b", "run B's proof is current");
    const accepted = await postBatch(lane, batchBody(lane, "batch-after-b", sessionRecords("s-1")));
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    const retired = await highWater(lane);

    const replay = await commitTerminalRun(proof);
    assert.equal(replay.replayed, true, "the exact commit replays its stored response");
    assert.deepEqual(await highWater(lane), retired, "a replay is not a new event");
    await assertRetired(lane, "the replay does not restore run B's proof");
  }
);

laneTest("a refused resend of a batch from the proof's own run retires the proof", async (lane) => {
  const batch = batchBody(lane, "batch-run-a", sessionRecords("s-1"));
  assert.equal((await postBatch(lane, batch)).status, 201);
  await commitProof(lane, "run-a");
  await assertCovered(lane, "run-a", "run A's proof follows its own batch");

  const conflicting = batchBody(lane, "batch-run-a", sessionRecords("s-1", "s-2"));
  const refused = await postBatch(lane, conflicting);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  await assertRetired(lane, "the refused resend is a later observed attempt");
  assert.equal((await highWater(lane)).event, "batch_rejected");
});

laneTest("a failure report whose revision cannot be recorded stores no gap", async (lane) => {
  await commitProof(lane, "run-a");
  const restore = await failRevisionWrites(lane);
  const failed = await postFailureReport(lane, "run-b");
  await restore();
  assert.ok(failed.status >= 500, `the report is not acknowledged: ${failed.status} ${JSON.stringify(failed.body)}`);
  assert.equal(await openGapCount(lane), 0, "the gap is not stored without its revision");
  await assertCovered(lane, "run-a", "nothing was recorded after run A");

  const delivered = await postFailureReport(lane, "run-b");
  assert.equal(delivered.status, 201, JSON.stringify(delivered.body));
  assert.equal(await openGapCount(lane), 1);
  // The open failure gap is a coverage shortfall of its own; run A's proof no longer stands behind the axis.
  const projected = await projection(lane);
  assert.equal(projected.axis, "retryable_gap", "the delivered failure report retires run A's proof");
  assert.equal(projected.asOf, null, "retired coverage carries no as-of");
  assert.deepEqual(
    { ...(await highWater(lane)), revision: 0 },
    {
      event: "failure_report",
      revision: 0,
      runId: "run-b",
    }
  );
});

laneTest("a delayed legacy split terminal for an older run retires a newer proof", async (lane) => {
  // Run A (legacy split protocol): its state commit reaches the server.
  const state = await requestJson(sourceUrl(lane, "/state"), {
    body: JSON.stringify({ state: { sessions: { cursor: "a" } } }),
    headers: { "Content-Type": "application/json", ...authHeaders(lane) },
    method: "PUT",
  });
  assert.equal(state.status, 200, JSON.stringify(state.body));
  // Run B commits a v2 proof.
  await commitProof(lane, "run-b");
  await assertCovered(lane, "run-b", "run B's proof is current");

  // Run A's split terminal report arrives late. The server observes it after run B's proof.
  const report = await postJson(
    sourceUrl(lane, "/terminal-collection"),
    {
      connector_id: CONNECTOR_ID,
      run_id: "run-a",
      source_instance_id: lane.enrolled.source_instance_id,
      streams: [
        { coverage_statuses: ["collected"], stream: "sessions" },
        { coverage_statuses: ["collected"], stream: "messages" },
      ],
    },
    authHeaders(lane)
  );
  assert.equal(report.status, 201, JSON.stringify(report.body));
  await assertRetired(lane, "the later legacy terminal retires run B's proof");
  const after = await highWater(lane);
  assert.equal(after.runId, "run-a", "the high-water mark names the newest observed event");
  assert.notEqual(after.event, "terminal_run", "a legacy terminal is not a v2 proof");
  const [run] = await sql(
    lane,
    "SELECT facts_json FROM run_history WHERE run_id = ?",
    "SELECT facts_json::text AS facts_json FROM run_history WHERE run_id = $1",
    ["run-a"]
  );
  assert.equal(
    (JSON.parse(String(run?.facts_json)) as { collection_revision?: unknown }).collection_revision,
    after.revision,
    "the legacy run record carries its own revision"
  );
});

/** The health's coverage condition names a standing connector report. */
function reportsCollected(health: unknown): boolean {
  const conditions = (health as { conditions?: { reason?: string; type?: string }[] } | undefined)?.conditions ?? [];
  return conditions.some(
    (condition) => condition.type === "SourceCoverageComplete" && condition.reason === "coverage_reported_collected"
  );
}

laneTest("every projection that shows a connector's collected report carries its as-of", async (lane) => {
  await commitProof(lane, "run-a");
  await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
  const { revision } = await highWater(lane);
  const expected = { artifact_digest: ARTIFACT_DIGEST, collection_revision: revision, run_id: "run-a" };
  const pick = (asOf: unknown) => {
    const value = (asOf ?? {}) as Record<string, unknown>;
    assert.equal(typeof value.committed_at, "string", "the as-of names its commit time");
    return {
      artifact_digest: value.artifact_digest,
      collection_revision: value.collection_revision,
      run_id: value.run_id,
    };
  };

  const summary = (await listConnectorSummaries(null, { scope: defaultOwnerScope })).find(
    (row) => row.connector_instance_id === lane.enrolled.connector_instance_id
  );
  assert.equal(summary?.connection_health.axes.coverage, "unknown", "summary connection health");
  assert.equal(reportsCollected(summary?.connection_health), true, "summary connection health names the report");
  assert.deepEqual(pick(summary?.coverage_as_of), expected, "summary");

  const detail = await getConnectorDetail(CONNECTOR_ID, null, { scope: defaultOwnerScope });
  const detailRecord = detail as unknown as Record<string, unknown>;
  assert.equal(
    (detailRecord.connection_health as { axes: { coverage: string } }).axes.coverage,
    "unknown",
    "detail connection health"
  );
  assert.equal(reportsCollected(detailRecord.connection_health), true, "detail connection health names the report");
  assert.deepEqual(pick(detailRecord.coverage_as_of), expected, "detail");

  const diagnostics = await getOwnerConnectionDiagnostics(lane.enrolled.connector_instance_id, null, { scope: defaultOwnerScope });
  assert.ok(diagnostics, "diagnostics resolve the connection");
  assert.equal(diagnostics.health.axes.coverage, "unknown", "diagnostics health");
  assert.deepEqual(
    diagnostics.rendered_verdict?.pill,
    { code: "collected_unverified", label: "Collected, not independently checked", tone: "grey" },
    "diagnostics name the report, not a healthy source"
  );
  assert.deepEqual(pick((diagnostics as unknown as Record<string, unknown>).coverage_as_of), expected, "diagnostics");

  // A health object read on its own still names what its coverage is a fact about.
  const detailHealth = detailRecord.connection_health as Record<string, unknown>;
  const healthAsOf = (health: unknown) => (health as Record<string, unknown> | undefined)?.coverage_as_of;
  assert.deepEqual(
    {
      detailHealth: healthAsOf(detailHealth),
      diagnosticsHealth: healthAsOf(diagnostics.health),
      summaryHealth: healthAsOf(summary?.connection_health),
    },
    {
      detailHealth: detailRecord.coverage_as_of,
      diagnosticsHealth: diagnostics.coverage_as_of,
      summaryHealth: summary?.coverage_as_of,
    },
    "every embedded health carries its projection's as-of"
  );
  assert.deepEqual(diagnostics.health.coverage_as_of, summary?.coverage_as_of, "one as-of across the projections");
});

test("the older split terminal report is stored while an index step holds its source [real PostgreSQL]", {
  skip: POSTGRES_SKIP,
  timeout: 30_000,
}, async () => {
  await withLane("postgres", async (lane) => {
    const id = lane.enrolled.connector_instance_id;
    const body = {
      connector_id: CONNECTOR_ID,
      run_id: "run-old",
      source_instance_id: lane.enrolled.source_instance_id,
      streams: [{ coverage_statuses: ["collected"], stream: "sessions" }],
    };
    const reported = await duringLongIndexStep(
      (held) =>
        withConnectorInstanceWrite(
          id,
          () => withPostgresTransaction(held, { lockConnectorInstanceId: id }),
          undefined,
          { background: true, phase: "semantic-backfill" }
        ),
      () => postJson(sourceUrl(lane, "/terminal-collection"), body, authHeaders(lane))
    );
    assert.equal(reported.status, 201, JSON.stringify(reported.body));
  });
});

// ---------------------------------------------------------------------------
// Round 3: required terminal allocation, guarded advance, legacy replay,
// device diagnostics, boundary snapshot, selective failures and lock order.
// ---------------------------------------------------------------------------

async function rawRevision(lane: Lane): Promise<string> {
  const [row] = await sql(
    lane,
    "SELECT CAST(collection_revision AS TEXT) AS revision FROM connector_instances WHERE connector_instance_id = ?",
    "SELECT collection_revision::text AS revision FROM connector_instances WHERE connector_instance_id = $1",
    [lane.enrolled.connector_instance_id]
  );
  return String(row?.revision);
}

/** Store a revision value as a storage fault or a hand edit could leave it. */
async function storeRevision(lane: Lane, value: unknown): Promise<void> {
  await sql(
    lane,
    "UPDATE connector_instances SET collection_revision = ? WHERE connector_instance_id = ?",
    "UPDATE connector_instances SET collection_revision = $1::bigint WHERE connector_instance_id = $2",
    [value, lane.enrolled.connector_instance_id]
  );
}

async function runRows(lane: Lane, runId: string): Promise<{ readonly events: number; readonly runs: number }> {
  const [runs] = await sql(
    lane,
    "SELECT COUNT(*) AS n FROM run_history WHERE run_id = ?",
    "SELECT COUNT(*)::integer AS n FROM run_history WHERE run_id = $1",
    [runId]
  );
  const [events] = await sql(
    lane,
    "SELECT COUNT(*) AS n FROM spine_events WHERE run_id = ?",
    "SELECT COUNT(*)::integer AS n FROM spine_events WHERE run_id = $1",
    [runId]
  );
  return { events: Number(events?.n ?? 0), runs: Number(runs?.n ?? 0) };
}

/** The stored `sessions` cursor, or null when no state row exists. */
async function sessionsCursor(lane: Lane): Promise<unknown> {
  const [row] = await sql(
    lane,
    "SELECT state_json FROM connector_state WHERE connector_instance_id = ? AND stream = 'sessions'",
    "SELECT state_json::text AS state_json FROM connector_state WHERE connector_instance_id = $1 AND stream = 'sessions'",
    [lane.enrolled.connector_instance_id]
  );
  return row ? (JSON.parse(String(row.state_json)) as { cursor?: unknown }).cursor : null;
}

function putDeviceState(lane: Lane, cursor: string): Promise<JsonResponse> {
  return requestJson(sourceUrl(lane, "/state"), {
    body: JSON.stringify({ state: { sessions: { cursor } } }),
    headers: { "Content-Type": "application/json", ...authHeaders(lane) },
    method: "PUT",
  });
}

async function terminalOutcome(commit: TerminalCommit): Promise<string> {
  try {
    await commitTerminalRun(commit);
    return "committed";
  } catch (error) {
    return isCollectionRevisionUnavailable(error) ? "revision_unavailable" : String(error);
  }
}

laneTest("no event commits against a stored revision that is unreadable or cannot advance", async (lane) => {
  await commitProof(lane, "run-a");
  // Both schemas accept a negative revision; SQLite's INTEGER affinity also keeps text and reals.
  const stored: ReadonlyArray<readonly [string, unknown]> = [
    ["negative", -1],
    ...(lane.backend === "sqlite"
      ? ([
          ["text", "abc"],
          ["real", 1.5],
        ] as const)
      : []),
    ["exhausted", Number.MAX_SAFE_INTEGER],
  ];
  const outcomes: Record<string, unknown>[] = [];
  for (const [label, value] of stored) {
    await storeRevision(lane, value);
    const before = await rawRevision(lane);
    const runId = `run-${label}`;
    const terminal = await terminalOutcome(await buildProof(lane, runId, { sessions: { cursor: label } }));
    const state = await putDeviceState(lane, `state-${label}`);
    outcomes.push({
      label,
      revisionUnchanged: (await rawRevision(lane)) === before,
      run: await runRows(lane, runId),
      sessionsCursor: await sessionsCursor(lane),
      state: state.status >= 500 ? "refused" : state.status,
      terminal,
    });
  }
  assert.deepEqual(
    outcomes,
    stored.map(([label]) => ({
      label,
      revisionUnchanged: true,
      run: { events: 0, runs: 0 },
      sessionsCursor: null,
      state: "refused",
      terminal: "revision_unavailable",
    }))
  );
});

laneTest("a terminal commit whose revision write fails rolls back whole and keeps the prior proof", async (lane) => {
  await commitProof(lane, "run-a");
  const before = await highWater(lane);
  const restore = await failRevisionWrites(lane, "terminal_run");
  try {
    const outcome = await commitTerminalRun(await buildProof(lane, "run-b", { sessions: { cursor: "b" } })).then(
      () => "committed",
      (error: unknown) => String((error as Error).message)
    );
    assert.match(outcome, /injected collection revision failure/);
    // The trigger fails only the terminal advance: a state commit still records its own revision.
  } finally {
    await restore();
  }
  assert.deepEqual(await highWater(lane), before, "no revision was allocated");
  assert.deepEqual(await runRows(lane, "run-b"), { events: 0, runs: 0 }, "no run event or run record");
  assert.equal(await sessionsCursor(lane), null, "no state row from the rolled-back commit");
  await assertCovered(lane, "run-a", "run A's proof is still the newest event");
});

laneTest(
  "a retried legacy split terminal report neither advances the revision nor retires a newer proof",
  async (lane) => {
    const report = (statuses: string[]) =>
      postJson(
        sourceUrl(lane, "/terminal-collection"),
        {
          connector_id: CONNECTOR_ID,
          run_id: "run-a",
          source_instance_id: lane.enrolled.source_instance_id,
          streams: [
            { coverage_statuses: statuses, stream: "sessions" },
            { coverage_statuses: ["collected"], stream: "messages" },
          ],
        },
        authHeaders(lane)
      );
    const first = await report(["collected"]);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    await commitProof(lane, "run-b");
    await assertCovered(lane, "run-b", "run B's proof follows run A's report");
    const proof = await highWater(lane);

    const retried = await report(["collected"]);
    const afterRetry = { highWater: await highWater(lane), run: await runRows(lane, "run-a") };
    const conflicting = await report(["partial"]);
    const afterConflict = { highWater: await highWater(lane), run: await runRows(lane, "run-a") };
    assert.deepEqual(afterRetry, { highWater: proof, run: { events: 1, runs: 1 } }, "the retry is not a new event");
    assert.deepEqual(afterConflict, afterRetry, "a conflicting report for the run writes nothing");
    await assertCovered(lane, "run-b", "run B's proof is still current");
    assert.deepEqual(
      [
        [retried.status, retried.body],
        [conflicting.status, (conflicting.body?.error as Record<string, unknown> | undefined)?.code],
      ],
      [
        [200, { ok: true }],
        [409, "terminal_collection_conflict"],
      ],
      "an identical retry is acknowledged; a different report for the run is a conflict"
    );
  }
);

/**
 * Change the boundary between the projection's own boundary reads and its
 * fence read: a proof commits against the boundary the projection already
 * read, then the boundary changes. Runs once.
 */
function changeBoundaryMidProjection(
  lane: Lane,
  change: () => Promise<void>,
  beforeProof: () => Promise<void> = () => Promise.resolve()
): { readonly fired: () => boolean } {
  let fired = false;
  __setLocalCoverageFenceReadHookForTest(async (ids) => {
    if (fired || !ids.includes(lane.enrolled.connector_instance_id)) {
      return;
    }
    fired = true;
    __setLocalCoverageFenceReadHookForTest(null);
    await beforeProof();
    await commitProof(lane, "run-b");
    await change();
  });
  return { fired: () => fired };
}

laneTest("a scope change between the projection's reads composes no positive from two moments", async (lane) => {
  await commitProof(lane, "run-a");
  await assertCovered(lane, "run-a", "run A's proof is current");
  const hook = changeBoundaryMidProjection(lane, async () => {
    await putSyncState(
      { connector_id: CONNECTOR_ID, connector_instance_id: lane.enrolled.connector_instance_id },
      { [COLLECTION_SCOPE_STATE_KEY]: buildStoredCollectionScope(null, new Date().toISOString()) },
      { person: defaultOwnerScope }
    );
  });
  try {
    const during = await projection(lane);
    assert.ok(hook.fired(), "the boundary changed mid-projection");
    assert.deepEqual(during, { asOf: null, axis: "unknown", reportedCollected: false }, "run B's proof measured the scope that was replaced");
  } finally {
    __setLocalCoverageFenceReadHookForTest(null);
  }
  await assertRetired(lane, "run B's proof does not measure the current scope");
});

laneTest("a manifest change between the projection's reads composes no positive from two moments", async (lane) => {
  await commitProof(lane, "run-a");
  await assertCovered(lane, "run-a", "run A's proof is current");
  const hook = changeBoundaryMidProjection(lane, () => registerFixtureManifest(lane));
  try {
    const during = await projection(lane);
    assert.ok(hook.fired(), "the manifest generation changed mid-projection");
    assert.deepEqual(during, { asOf: null, axis: "unknown", reportedCollected: false }, "run B's proof is bound to the replaced generation");
  } finally {
    __setLocalCoverageFenceReadHookForTest(null);
  }
  await assertRetired(lane, "run B's proof is bound to the replaced generation");
});

laneTest(
  "detail path: a scope change between the projection's reads composes no positive from two moments",
  async (lane) => {
    await commitProof(lane, "run-a");
    assert.equal((await detailProjection(lane)).asOf?.run_id, "run-a", "run A's proof is current on the detail path");
    const hook = changeBoundaryMidProjection(lane, async () => {
      await putSyncState(
        {
          connector_id: CONNECTOR_ID,
          connector_instance_id: lane.enrolled.connector_instance_id,
        },
        {
          [COLLECTION_SCOPE_STATE_KEY]: buildStoredCollectionScope(null, new Date().toISOString()),
        },
        { person: defaultOwnerScope }
      );
    });
    try {
      const during = await detailProjection(lane);
      assert.ok(hook.fired(), "the boundary changed mid-projection");
      assert.deepEqual(
        during,
        { asOf: null, axis: "unknown", reportedCollected: false },
        "run B's proof measured the scope that was replaced"
      );
    } finally {
      __setLocalCoverageFenceReadHookForTest(null);
    }
    await assertRetired(lane, "run B's proof does not measure the current scope");
  }
);

laneTest(
  "detail path: a manifest change between the projection's reads composes no positive from two moments",
  async (lane) => {
    await commitProof(lane, "run-a");
    assert.equal((await detailProjection(lane)).asOf?.run_id, "run-a", "run A's proof is current on the detail path");
    const hook = changeBoundaryMidProjection(lane, () => registerFixtureManifest(lane));
    try {
      const during = await detailProjection(lane);
      assert.ok(hook.fired(), "the manifest generation changed mid-projection");
      assert.deepEqual(
        during,
        { asOf: null, axis: "unknown", reportedCollected: false },
        "run B's proof is bound to the replaced generation"
      );
    } finally {
      __setLocalCoverageFenceReadHookForTest(null);
    }
    await assertRetired(lane, "run B's proof is bound to the replaced generation");
  }
);

/** Bump only the manifest generation: the manifest the proof carries is unchanged. */
async function bumpManifestGenerationOnly(lane: Lane): Promise<void> {
  await sql(
    lane,
    "UPDATE connector_instances SET manifest_generation = manifest_generation + 1 WHERE connector_instance_id = ?",
    "UPDATE connector_instances SET manifest_generation = manifest_generation + 1 WHERE connector_instance_id = $1",
    [lane.enrolled.connector_instance_id]
  );
}

/** Change only the catalog manifest: the manifest generation is unchanged. */
async function changeManifestOnly(lane: Lane): Promise<void> {
  const [row] = await sql(
    lane,
    "SELECT manifest FROM connectors WHERE connector_id = ?",
    "SELECT manifest::text AS manifest FROM connectors WHERE connector_id = $1",
    [CONNECTOR_ID]
  );
  assert.ok(row, "enrolment registers the catalog manifest");
  const catalog = JSON.parse(String(row.manifest)) as Record<string, unknown>;
  await sql(
    lane,
    "UPDATE connectors SET manifest = ? WHERE connector_id = ?",
    "UPDATE connectors SET manifest = $1::jsonb WHERE connector_id = $2",
    [
      JSON.stringify({
        ...catalog,
        display_name: `${String(catalog.display_name)} (renamed)`,
      }),
      CONNECTOR_ID,
    ]
  );
}

for (const [label, change] of [
  ["only the manifest generation", bumpManifestGenerationOnly],
  ["only the manifest content", changeManifestOnly],
] as const) {
  laneTest(`detail path: a change to ${label} between the projection's reads composes no positive`, async (lane) => {
    await commitProof(lane, "run-a");
    assert.equal((await detailProjection(lane)).asOf?.run_id, "run-a", "run A's proof is current on the detail path");
    // The generation changes first, so run B's proof is bound to the new generation and
    // only the comparison with the projection's evidence generation can reject it.
    const hook = changeBoundaryMidProjection(
      lane,
      () => Promise.resolve(),
      () => change(lane)
    );
    try {
      const during = await detailProjection(lane);
      assert.ok(hook.fired(), "the boundary changed mid-projection");
      assert.deepEqual(
        during,
        { asOf: null, axis: "unknown", reportedCollected: false },
        "the proof is not composed with the other moment"
      );
    } finally {
      __setLocalCoverageFenceReadHookForTest(null);
    }
  });
}

laneTest("a batch whose acceptance cannot be recorded keeps its records and retries to acceptance", async (lane) => {
  await commitProof(lane, "run-a");
  const batch = batchBody(lane, "batch-acceptance-fails", sessionRecords("s-1", "s-2"));
  const restore = await failRevisionWrites(lane, "batch_accepted");
  let failed: JsonResponse;
  try {
    failed = await postBatch(lane, batch);
  } finally {
    await restore();
  }
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  assert.equal(await sessionRecordCount(lane), 2, "each record committed with its own revision");
  // The acceptance and its revision rolled back together. The retryable 503
  // for an attempt the server received is itself an observed refusal.
  assert.equal((await highWater(lane)).event, "batch_rejected", "no batch_accepted revision committed");
  await assertRetired(lane, "the durable records retire run A's proof");

  const retried = await postBatch(lane, batch);
  assert.equal(retried.status, 201, JSON.stringify(retried.body));
  assert.equal(await sessionRecordCount(lane), 2);
  assert.equal((await highWater(lane)).event, "batch_accepted");
  await assertRetired(lane, "the accepted batch is still later than run A's proof");
});

laneTest("a state commit whose revision write fails writes no state and keeps the prior proof", async (lane) => {
  await commitProof(lane, "run-a");
  const before = await highWater(lane);
  const restore = await failRevisionWrites(lane, "state_commit");
  let failed: JsonResponse;
  try {
    failed = await putDeviceState(lane, "unrecorded");
  } finally {
    await restore();
  }
  assert.ok(
    failed.status >= 500,
    `the state commit is not acknowledged: ${failed.status} ${JSON.stringify(failed.body)}`
  );
  assert.equal(await sessionsCursor(lane), null, "no state without its revision");
  assert.deepEqual(await highWater(lane), before);
  await assertCovered(lane, "run-a", "nothing was recorded after run A");

  const committed = await putDeviceState(lane, "recorded");
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.equal(await sessionsCursor(lane), "recorded");
  assert.equal((await highWater(lane)).event, "state_commit");
  await assertRetired(lane, "the state commit retires run A's proof");
});

// ---------------------------------------------------------------------------
// Round 4: run order decides eligibility; commit revision orders observations.
// ---------------------------------------------------------------------------

interface RunOrderRow {
  readonly event: string | null;
  readonly issued: number;
  readonly revision: number | null;
  readonly runId: string | null;
  readonly sequence: number;
  readonly storageEpoch: number;
}

async function runOrder(lane: Lane): Promise<RunOrderRow> {
  const [row] = await sql(
    lane,
    `SELECT run_order_sequence AS sequence, run_order_event AS event, run_order_run_id AS run_id,
            run_order_revision AS revision, run_sequence_issued AS issued, storage_epoch
       FROM connector_instances WHERE connector_instance_id = ?`,
    `SELECT run_order_sequence::text AS sequence, run_order_event AS event, run_order_run_id AS run_id,
            run_order_revision::text AS revision, run_sequence_issued::text AS issued,
            storage_epoch::text AS storage_epoch
       FROM connector_instances WHERE connector_instance_id = $1`,
    [lane.enrolled.connector_instance_id]
  );
  assert.ok(row, "the connection has a run-order row");
  return {
    event: (row.event as string | null) ?? null,
    issued: Number(row.issued),
    revision: row.revision === null ? null : Number(row.revision),
    runId: (row.run_id as string | null) ?? null,
    sequence: Number(row.sequence),
    storageEpoch: Number(row.storage_epoch),
  };
}

/** The run-order facts the server stored with one run record. */
async function storedRunOrder(
  lane: Lane,
  runId: string
): Promise<{ readonly collection_revision: unknown; readonly run_sequence: unknown; readonly storage_epoch: unknown }> {
  const [run] = await sql(
    lane,
    "SELECT facts_json FROM run_history WHERE run_id = ?",
    "SELECT facts_json::text AS facts_json FROM run_history WHERE run_id = $1",
    [runId]
  );
  assert.ok(run, `the server stored run ${runId}`);
  const facts = JSON.parse(String(run.facts_json)) as Record<string, unknown>;
  return {
    collection_revision: facts.collection_revision,
    run_sequence: facts.run_sequence,
    storage_epoch: facts.storage_epoch,
  };
}

function postRunStart(lane: Lane, runId: string): Promise<JsonResponse> {
  return postJson(sourceUrl(lane, "/run-starts"), { connector_id: CONNECTOR_ID, run_id: runId }, authHeaders(lane));
}

/** A v2 terminal record as the device sends it on the wire, bound to the server's release. */
async function terminalWireBody(
  lane: Lane,
  runId: string,
  stateDelta: Record<string, unknown> = {},
  coverageForScope?: (collectionScope: string) => ProducerRunCoverageVerdict
): Promise<Record<string, unknown>> {
  const scopeProjection = await getSyncState(
    { connector_id: CONNECTOR_ID, connector_instance_id: lane.enrolled.connector_instance_id },
    { allowedStreams: new Set([COLLECTION_SCOPE_STATE_KEY]), grantId: null }
  );
  const declaredCollectionScope = readStoredCollectionScope({
    [COLLECTION_SCOPE_STATE_KEY]: scopeProjection.state[COLLECTION_SCOPE_STATE_KEY] ?? null,
  }).fingerprint;
  assert.ok(declaredCollectionScope, "the connection declares its collection boundary");
  const [instance] = await sql(
    lane,
    "SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = ?",
    "SELECT manifest_generation::integer AS manifest_generation FROM connector_instances WHERE connector_instance_id = $1",
    [lane.enrolled.connector_instance_id]
  );
  const coverage = coverageForScope?.(declaredCollectionScope) ?? {
    collection_scope: declaredCollectionScope,
    streams: [
      { scoped: true, stores: [{ status: "collected", store: "derived_messages" }], stream: "messages" },
      { scoped: true, stores: [{ status: "collected", store: "projects" }], stream: "sessions" },
    ],
    version: 1,
  } satisfies ProducerRunCoverageVerdict;
  assert.equal(coverage.collection_scope, declaredCollectionScope);
  const fact = (stream: ProducerRunCoverageVerdict["streams"][number]) => ({
    artifact_digest: ARTIFACT_DIGEST,
    binding_generation: Number(instance?.manifest_generation),
    manifest_fingerprint: fingerprintDeviceAttemptManifest(PROFILE),
    runtime_accounting: {
      checkpoint_eligible: true,
      detail_complete: true,
      durable_admission: true,
      outstanding_debt: 0,
      stream_evidence_consistent: true,
    },
    server_artifact_digest: ARTIFACT_DIGEST,
    scoped: stream.scoped,
    stores: stream.stores,
    stream: stream.stream,
  });
  return {
    collection_boundary: declaredCollectionScope,
    commit_id: `wire_commit_${runId}`,
    connector_id: CONNECTOR_ID,
    connector_instance_id: lane.enrolled.connector_instance_id,
    device_id: lane.enrolled.device_id,
    run_id: runId,
    source_instance_id: lane.enrolled.source_instance_id,
    state_delta: stateDelta,
    terminal_facts: coverage.streams.map(fact),
    version: 2,
  };
}

function postTerminal(lane: Lane, body: Record<string, unknown>): Promise<JsonResponse> {
  return postJson(sourceUrl(lane, "/terminal-run-commits"), body, authHeaders(lane));
}

laneTest("bounded terminal: scoped false commits state without positive coverage for that stream", async (lane) => {
  const runId = "run-bounded-unscoped-stream";
  assert.equal((await postRunStart(lane, runId)).status, 201);
  await markDrained(lane);
  const body = await terminalWireBody(
    lane,
    runId,
    { sessions: { cursor: "bounded-cursor" } },
    (collectionScope) => ({
      collection_scope: collectionScope,
      streams: [
        { scoped: false, stores: [{ status: "collected", store: "derived_messages" }], stream: "messages" },
        { scoped: true, stores: [{ status: "collected", store: "projects" }], stream: "sessions" },
      ],
      version: 1,
    })
  );
  assert.notEqual(body.collection_boundary, "unscoped", "the fixture exercises a bounded run");

  const committed = await postTerminal(lane, body);
  assert.equal(committed.status, 201, JSON.stringify(committed.body));
  assert.equal(await sessionsCursor(lane), "bounded-cursor", "the accepted terminal commit advances state");
  const [storedRun] = await sql(
    lane,
    "SELECT facts_json FROM run_history WHERE run_id = ?",
    "SELECT facts_json::text AS facts_json FROM run_history WHERE run_id = $1",
    [runId]
  );
  assert.ok(storedRun, "the server stores the terminal run");
  const storedFacts = JSON.parse(String(storedRun.facts_json)) as {
    collection_facts?: { streams?: { scoped?: unknown; stream?: unknown }[] };
  };
  assert.deepEqual(
    storedFacts.collection_facts?.streams?.map(({ stream, scoped }) => [stream, scoped]),
    [
      ["messages", false],
      ["sessions", true],
    ],
    "the committed terminal keeps each producer scope assertion"
  );
  assert.deepEqual(
    await reportedConditions(lane),
    { messages: "unknown", sessions: "reported_collected" },
    JSON.stringify(await projection(lane))
  );
  assert.notEqual(
    (await projection(lane)).axis,
    "complete",
    "a stream without a positive scope assertion cannot make the run positive"
  );

  const beforeReplay = await highWater(lane);
  const replay = await postTerminal(lane, body);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(await sessionsCursor(lane), "bounded-cursor", "an exact replay leaves state unchanged");
  assert.deepEqual(await highWater(lane), beforeReplay, "an exact replay does not advance the revision");
});

laneTest("bounded terminal: scoped false preserves partial and failed store statuses", async (lane) => {
  const runId = "run-bounded-negative-unscoped-streams";
  assert.equal((await postRunStart(lane, runId)).status, 201);
  await markDrained(lane);
  const body = await terminalWireBody(
    lane,
    runId,
    { sessions: { cursor: "negative-cursor" } },
    (collectionScope) => ({
      collection_scope: collectionScope,
      streams: [
        { scoped: false, stores: [{ status: "partial", store: "derived_messages" }], stream: "messages" },
        { scoped: false, stores: [{ status: "failed", store: "projects" }], stream: "sessions" },
      ],
      version: 1,
    })
  );
  assert.notEqual(body.collection_boundary, "unscoped", "the fixture exercises a bounded run");

  const committed = await postTerminal(lane, body);
  assert.equal(committed.status, 201, JSON.stringify(committed.body));
  assert.equal(await sessionsCursor(lane), "negative-cursor", "negative coverage does not block state commit");
  assert.deepEqual(await reportedConditions(lane), { messages: "partial", sessions: "gaps" });
});

laneTest(
  "run order: an older run's proof that arrives after a newer run's terminal record stays history",
  async (lane) => {
    assert.equal(await issueRun(lane, "run-a"), 1, "run A starts first");
    assert.equal(await issueRun(lane, "run-b"), 2, "run B starts second");
    await commitIssuedProof(lane, "run-b");
    await assertCovered(lane, "run-b", "run B's proof is current");
    const bOrder = await runOrder(lane);

    // Run A's proof was queued on its device and reaches the server after run B's terminal record.
    await commitIssuedProof(lane, "run-a");
    const aStored = await storedRunOrder(lane, "run-a");
    const bStored = await storedRunOrder(lane, "run-b");
    assert.ok(
      Number(aStored.collection_revision) > Number(bStored.collection_revision),
      "run A's record is the newer observation in commit order"
    );
    assert.equal((await highWater(lane)).runId, "run-a", "commit order names run A's record as the newest observation");
    assert.deepEqual(
      aStored,
      { collection_revision: aStored.collection_revision, run_sequence: 1, storage_epoch: 1 },
      "run A's record keeps its own as-of: its revision, run sequence and epoch"
    );
    assert.deepEqual(await runOrder(lane), bOrder, "an older run's terminal record does not move the run-order marker");
    const projected = await projection(lane);
    assert.equal(projected.axis, "unknown", "a connector report is never complete coverage");
    assert.equal(projected.reportedCollected, true, "run B's report stays current");
    assert.equal(projected.asOf?.run_id, "run-b");
    assert.equal(projected.asOf?.run_sequence, 2, "the as-of names run B's sequence");
    assert.equal(projected.asOf?.collection_revision, bStored.collection_revision, "and run B's own revision");
  }
);

laneTest("run order: each stream's evidence_as_of dates the proof, not a late older run's terminal", async (lane, t) => {
  await issueRun(lane, "run-old");
  await issueRun(lane, "run-new");
  await commitIssuedProof(lane, "run-new");
  // The old terminal must postdate the proof by more than the clock's resolution.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(20);
  await commitIssuedProof(lane, "run-old");
  await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
  const summary = (await listConnectorSummaries(null, { scope: defaultOwnerScope })).find(
    (row) => row.connector_instance_id === lane.enrolled.connector_instance_id
  );
  assert.ok(summary?.coverage_as_of, "run B's proof stays current");
  assert.equal(summary.coverage_as_of.run_id, "run-new");
  const committedAt = summary.coverage_as_of.committed_at;
  assert.ok(committedAt, "the proof is dated");
  const dated = summary.collection_report.map((entry) => [entry.stream, entry.evidence_as_of]);
  assert.deepEqual(
    dated,
    summary.collection_report.map((entry) => [entry.stream, committedAt]),
    "every stream is dated by the proof run, not the later-arriving older terminal"
  );
});

laneTest("run order: an unregistered attempt retires prior coverage and cannot establish a proof", async (lane) => {
  await commitProof(lane, "run-covered");
  await assertCovered(lane, "run-covered", "the registered run's proof is current");

  const batch = await postBatch(lane, batchBody(lane, "unregistered-run-batch", sessionRecords("unregistered-record")));
  assert.equal(batch.status, 201, JSON.stringify(batch.body));
  assert.equal((await highWater(lane)).event, "batch_accepted");
  await assertRetired(lane, "an admitted effect from an unregistered attempt retires the prior proof");

  await commitProof(lane, "run-covered-before-unregistered-terminal");
  await assertCovered(lane, "run-covered-before-unregistered-terminal", "coverage is standing before the unregistered terminal");

  await commitIssuedProof(lane, "run-unregistered");
  assert.equal((await storedRunOrder(lane, "run-unregistered")).run_sequence, null);
  await assertRetired(lane, "an unregistered terminal retires prior coverage and cannot establish a proof");

  await commitProof(lane, "run-registered");
  await assertCovered(lane, "run-registered", "a registered run's proof is current");
});

/** A proof for a run registered at its start, narrowed or altered by `shape`. */
async function commitShapedProof(
  lane: Lane,
  runId: string,
  shape: (facts: TerminalCommit["normalizedFacts"]) => TerminalCommit["normalizedFacts"]
): Promise<void> {
  await issueRun(lane, runId);
  const commit = await buildProof(lane, runId);
  const result = await commitTerminalRun({
    ...commit,
    normalizedFacts: shape(commit.normalizedFacts),
  });
  assert.equal(result.replayed, false, `run ${runId} commits a new terminal proof`);
}

/** A complete or reported-collected claim names the proof run that dates it; otherwise it carries no as-of. */
function assertCompleteIsDated(projected: Projection, runId: string, message: string): void {
  if (projected.axis === "complete" || projected.reportedCollected) {
    assert.equal(projected.asOf?.run_id, runId, `${message}: a dated claim names its proof run`);
  } else {
    assert.equal(projected.asOf, null, `${message}: a connection with no claim carries no as-of`);
  }
}

async function streamAsOf(lane: Lane): Promise<Record<string, unknown>> {
  await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
  const summary = await getConnectorSummaryForRoute(lane.enrolled.connector_instance_id);
  assert.ok(summary && "collection_report" in summary);
  return Object.fromEntries(summary.collection_report.map((entry) => [entry.stream, entry.coverage_condition]));
}

/** Which streams the owner report shows as the connector's report, not as evidence. */
async function reportedStreams(lane: Lane): Promise<Record<string, boolean>> {
  await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
  const summary = await getConnectorSummaryForRoute(lane.enrolled.connector_instance_id);
  assert.ok(summary && "collection_report" in summary);
  return Object.fromEntries(
    summary.collection_report.map((entry) => [entry.stream, entry.coverage_reported_collected === true])
  );
}

laneTest("as-of: a proof covering only some streams dates the report it supports", async (lane) => {
  await registerFixtureManifest(lane, { nonRequired: ["messages"] });
  await commitShapedProof(lane, "run-subset", (facts) => facts.filter((fact) => fact.stream === "sessions"));
  const projected = await projection(lane);
  assert.equal((await streamAsOf(lane)).sessions, "unknown", "a connector report is not coverage evidence");
  assert.equal((await reportedStreams(lane)).sessions, true, "the covered stream shows the connector's report");
  assert.equal(projected.axis, "unknown", "a report never reaches complete");
  assert.equal(projected.reportedCollected, true, "every required stream is the connector's report");
  assertCompleteIsDated(projected, "run-subset", "a subset proof");
  assert.equal(projected.asOf?.run_id, "run-subset", "the report is dated by the proof run");
  assert.deepEqual(await detailProjection(lane), projected, "the detail path agrees");
});

laneTest(
  "as-of: a bounded proof that lost one stream's scope assertion dates the report it supports",
  async (lane) => {
    await registerFixtureManifest(lane, { nonRequired: ["messages"] });
    await commitShapedProof(lane, "run-lost-scope", (facts) =>
      facts.map((fact) => (fact.stream === "messages" ? { ...fact, scoped: false } : fact))
    );
    const projected = await projection(lane);
    const conditions = await streamAsOf(lane);
    const reported = await reportedStreams(lane);
    assert.equal(conditions.sessions, "unknown");
    assert.equal(reported.sessions, true, "the scoped stream shows the connector's report");
    assert.equal(reported.messages, false, "a stream without its scope assertion is not even a report");
    assert.equal(projected.reportedCollected, true, "the required stream carries the connection's report");
    assertCompleteIsDated(projected, "run-lost-scope", "a bounded scoped:false stream");
    assert.equal(projected.asOf?.run_id, "run-lost-scope");
  }
);

laneTest("as-of: a bounded inventory_only stream without scope assertion is unknown", async (lane) => {
  await registerFixtureManifest(lane, {
    inventoryOnly: ["messages"],
    nonRequired: ["messages"],
  });
  await commitShapedProof(lane, "run-inventory-scoped", (facts) => facts);
  assert.equal(
    (await reportedStreams(lane)).messages,
    true,
    "a scoped inventory-only stream is the connector's report like any other"
  );
  await commitShapedProof(lane, "run-inventory-lost-scope", (facts) =>
    facts.map((fact) => (fact.stream === "messages" ? { ...fact, scoped: false } : fact))
  );
  const conditions = await streamAsOf(lane);
  assert.equal((await reportedStreams(lane)).sessions, true, "the bounded proof is otherwise admitted");
  assert.equal(conditions.messages, "unknown", "inventory_only without a scope assertion is not evidence");
  assert.equal((await reportedStreams(lane)).messages, false, "nor a report");
});

laneTest("as-of: a proof that supports no stream names no run and the connection is not complete", async (lane) => {
  await commitShapedProof(lane, "run-unknown", (facts) =>
    facts.map((fact) => ({
      ...fact,
      coverage_statuses: ["unknown"],
      stores: (fact.stores as readonly { readonly store: string }[]).map((store) => ({ ...store, status: "unknown" })),
    }))
  );
  const projected = await projection(lane);
  assert.notEqual(projected.axis, "complete");
  assert.equal(projected.asOf, null);
});

laneTest("run start alone leaves earlier coverage and its as-of standing", async (lane) => {
  await commitProof(lane, "run-covered");
  const before = await projection(lane);
  assert.equal(before.axis, "unknown");
  assert.equal(before.reportedCollected, true, "the earlier report stands");
  const beforeOrder = await highWater(lane);

  const registered = await postRunStart(lane, "run-with-no-effect");
  assert.equal(registered.status, 201, JSON.stringify(registered.body));

  const after = await projection(lane);
  assert.equal(after.axis, "unknown", "registering a run is not an observed coverage effect");
  assert.equal(after.reportedCollected, true, "the earlier report still stands");
  assert.deepEqual(after.asOf, before.asOf, "the earlier proof keeps its original as-of");
  assert.deepEqual(await highWater(lane), beforeOrder, "registration takes no collection revision");
});

laneTest("coverage: a later reported-collected proof replaces an earlier partial for the same scope", async (lane) => {
  const partialRunId = "run-partial";
  await issueRun(lane, partialRunId);
  const partial = await buildProof(lane, partialRunId);
  const partialFacts = partial.normalizedFacts.map((fact) => {
    const stores = Array.isArray(fact.stores) ? fact.stores : [];
    return {
      ...fact,
      coverage_statuses: ["partial"],
      pending_detail_gaps: 1,
      stores: stores.map((store) => ({ ...(store as Record<string, unknown>), status: "partial" })),
    };
  });
  const partialResult = await commitTerminalRun({ ...partial, normalizedFacts: partialFacts });
  assert.equal(partialResult.replayed, false);
  const partialProjection = await projection(lane);
  assert.notEqual(partialProjection.axis, "complete", "the earlier partial is not positive coverage");
  assert.equal(partialProjection.reportedCollected, false, "the earlier partial is not a standing report");

  await commitProof(lane, "run-collected");
  const collected = await projection(lane);
  assert.equal(collected.axis, "unknown", "a connector report is never complete coverage");
  assert.equal(collected.reportedCollected, true, "a validated report for the same scope replaces the partial");
  assert.equal(collected.asOf?.run_id, "run-collected");
});

laneTest("run order: a second collector on one connection is ordered by run start, not by commit", async (lane) => {
  const second = { deviceId: "device-second-collector", sourceInstanceId: "src-second-collector" };
  assert.equal(await issueRun(lane, "run-first-device"), 1);
  assert.equal(await issueRun(lane, "run-second-device", second), 2, "issuance is connection-scoped");
  await commitIssuedProof(lane, "run-second-device", second);
  await assertCovered(lane, "run-second-device", "the later-started run's proof is current");
  await commitIssuedProof(lane, "run-first-device");
  await assertCovered(lane, "run-second-device", "the earlier-started run's later commit stays history");

  // A run id belongs to the device and source that registered it.
  const before = await runOrder(lane);
  await assert.rejects(issueRun(lane, "run-second-device"), RunStartConflictError);
  const conflict = await postRunStart(lane, "run-second-device");
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal((conflict.body?.error as Record<string, unknown> | undefined)?.code, "run_start_conflict");
  assert.deepEqual(await runOrder(lane), before, "a conflicting run start issues nothing");
});

laneTest("run start: the route issues a connection-scoped sequence and an exact replay returns it", async (lane) => {
  const first = await postRunStart(lane, "run-route");
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.deepEqual(first.body, {
    connector_instance_id: lane.enrolled.connector_instance_id,
    object: "device_run_start",
    run_id: "run-route",
    run_sequence: 1,
    storage_epoch: 1,
  });
  const replay = await postRunStart(lane, "run-route");
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, first.body, "a replay returns the stored sequence");
  assert.equal((await runOrder(lane)).issued, 1, "a replay issues nothing");
});

laneTest(
  "replay: an exact terminal replay after an inventory change gets its receipt; a conflicting duplicate fails atomically",
  async (lane) => {
    assert.equal((await postRunStart(lane, "run-a")).status, 201);
    await markDrained(lane);
    const body = await terminalWireBody(lane, "run-a", { sessions: { cursor: "a" } });
    const committed = await postTerminal(lane, body);
    assert.equal(committed.status, 201, JSON.stringify(committed.body));
    await assertCovered(lane, "run-a", "run A's proof is current");
    const snapshot = async () => ({
      cursor: await sessionsCursor(lane),
      highWater: await highWater(lane),
      order: await runOrder(lane),
      rows: await runRows(lane, "run-a"),
    });
    const before = await snapshot();

    // The release now declares another store, so run A's facts no longer match the current inventory.
    const changed = {
      ...PROFILE,
      streams: PROFILE.streams.map((stream) =>
        stream.name === "sessions" ? { ...stream, coverage_stores: ["projects", "archived_projects"] } : stream
      ),
    };
    __setLocalCollectorReleaseForTest(CONNECTOR_ID, { artifactDigest: ARTIFACT_DIGEST, manifest: changed });
    try {
      const replay = await postTerminal(lane, body);
      assert.equal(
        replay.status,
        200,
        `an exact authorized replay gets its stored receipt: ${JSON.stringify(replay.body)}`
      );
      assert.deepEqual(replay.body, committed.body, "the replay returns the stored receipt");
      assert.deepEqual(await snapshot(), before, "a replay moves neither the run sequence nor the revision");

      const conflicting = await postTerminal(lane, { ...body, state_delta: { sessions: { cursor: "other" } } });
      assert.equal(conflicting.status, 409, JSON.stringify(conflicting.body));
      assert.equal(
        (conflicting.body?.error as Record<string, unknown> | undefined)?.code,
        "terminal_run_commit_conflict"
      );
      assert.deepEqual(await snapshot(), before, "a conflicting duplicate writes nothing");
    } finally {
      __setLocalCollectorReleaseForTest(CONNECTOR_ID, SERVER_RELEASE);
    }
    await assertCovered(lane, "run-a", "neither request changed run A's proof");
  }
);

laneTest("restore: the restore step makes a restored proof unknown until a new eligible terminal", async (lane) => {
  await commitProof(lane, "run-a");
  await assertCovered(lane, "run-a", "run A's proof is current");
  const backup = await runOrder(lane);
  const backupHighWater = await highWater(lane);

  await commitProof(lane, "run-b");
  await assertCovered(lane, "run-b", "run B's proof replaces run A's");

  // Restore a backup taken after run A: run B's records and the connection's order columns roll back.
  const id = lane.enrolled.connector_instance_id;
  await sql(
    lane,
    `UPDATE connector_instances
        SET run_order_sequence = ?, run_order_event = ?, run_order_run_id = ?, run_order_revision = ?,
            run_sequence_issued = ?, collection_revision = ?, collection_revision_event = ?,
            collection_revision_run_id = ?
      WHERE connector_instance_id = ?`,
    `UPDATE connector_instances
        SET run_order_sequence = $1, run_order_event = $2, run_order_run_id = $3, run_order_revision = $4,
            run_sequence_issued = $5, collection_revision = $6, collection_revision_event = $7,
            collection_revision_run_id = $8
      WHERE connector_instance_id = $9`,
    [
      backup.sequence,
      backup.event,
      backup.runId,
      backup.revision,
      backup.issued,
      backupHighWater.revision,
      backupHighWater.event,
      backupHighWater.runId,
      id,
    ]
  );
  for (const table of ["run_history", "spine_events", "collection_run_sequences"]) {
    // biome-ignore lint/performance/noAwaitInLoops: the restore rewrites one table after another on one connection.
    await sql(lane, `DELETE FROM ${table} WHERE run_id = ?`, `DELETE FROM ${table} WHERE run_id = $1`, ["run-b"]);
  }
  // The restored snapshot is internally consistent, so without the restore step its proof reads as current.
  await assertCovered(lane, "run-a", "an undetected restore revives run A's proof (the disclosed limitation)");

  const { connections } = await beginStorageEpochAfterRestore(systemScope("test"));
  assert.ok(connections >= 1, "the restore step reaches the connection");
  await assertRetired(lane, "after the restore step, the pre-restore proof is unknown");
  assert.equal((await runOrder(lane)).storageEpoch, 2);

  // A replay of the pre-restore record is still only a replay.
  const replay = await commitTerminalRun(await buildProof(lane, "run-a"));
  assert.equal(replay.replayed, true);
  await assertRetired(lane, "a replay does not revive the pre-restore proof");

  // Run C, issued after the restore step, re-uses a sequence number the lost history had issued,
  // but in the new epoch, and its proof is current.
  assert.equal(await issueRun(lane, "run-c"), 2, "issuance continues from the restored counter");
  await commitIssuedProof(lane, "run-c");
  await assertCovered(lane, "run-c", "a run issued after the restore step proves coverage again");
  assert.equal((await storedRunOrder(lane, "run-c")).storage_epoch, 2);
});

laneTest(
  "crash after ingest: a later run's durable records retire an earlier positive without its terminal",
  async (lane) => {
    await commitProof(lane, "run-a");
    await assertCovered(lane, "run-a", "run A's proof is current");
    const bSequence = await issueRun(lane, "run-b");
    const accepted = await postBatch(lane, batchBody(lane, "batch-run-b", sessionRecords("b-1")));
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    // Run B dies here, before its terminal record.
    await assertRetired(lane, "run B's admitted records retire run A's proof");
    const order = await runOrder(lane);
    assert.equal(order.sequence, bSequence, "the records are attributed to the newest issued run");
    assert.equal(order.runId, null, "an attributed observation names no run, so it can never be a proof");

    // A late delivery of run A's own terminal record is only a replay; run A cannot become current again.
    const replay = await commitTerminalRun(await buildProof(lane, "run-a"));
    assert.equal(replay.replayed, true);
    await assertRetired(lane, "run A stays retired");
    await commitIssuedProof(lane, "run-b");
    await assertCovered(lane, "run-b", "run B's eventual terminal record is current");
  }
);

const STREAM_NAME_PATH = /^\/streams\/\d+$/;

laneTest(
  "coverage: a browser_collector terminal commit stores the run but cannot establish a positive",
  async (lane) => {
    await sql(
      lane,
      "UPDATE connector_instances SET source_kind = 'browser_collector' WHERE connector_instance_id = ?",
      "UPDATE connector_instances SET source_kind = 'browser_collector' WHERE connector_instance_id = $1",
      [lane.enrolled.connector_instance_id]
    );
    assert.equal((await postRunStart(lane, "run-browser-source-kind")).status, 201);
    const batch = await postBatch(lane, batchBody(lane, "batch-browser-source-kind", sessionRecords("browser-record")));
    assert.equal(batch.status, 201, JSON.stringify(batch.body));

    const committed = await postTerminal(lane, await terminalWireBody(lane, "run-browser-source-kind"));
    assert.equal(committed.status, 201, JSON.stringify(committed.body));
    assert.equal(await sessionRecordCount(lane), 1, "the device record remains stored");

    const [run] = await sql(
      lane,
      "SELECT run_id, facts_json FROM run_history WHERE run_id = ?",
      "SELECT run_id, facts_json::text AS facts_json FROM run_history WHERE run_id = $1",
      ["run-browser-source-kind"]
    );
    assert.ok(run, "the browser_collector device run remains stored");
    assert.equal(
      (JSON.parse(String(run.facts_json)).collection_facts as Record<string, unknown>).coverage_eligibility_reason,
      "connection_source_kind_not_local_device",
      "run history retains the rejected coverage reason for projection"
    );
    const [terminal] = await sql(
      lane,
      "SELECT data_json FROM spine_events WHERE event_id = ?",
      "SELECT data_json::text AS data_json FROM spine_events WHERE event_id = $1",
      [String(committed.body?.terminal_event_id)]
    );
    assert.ok(terminal, "the terminal event remains stored");
    const data = JSON.parse(String(terminal.data_json)) as Record<string, unknown>;
    const receipt = data.terminal_run_commit_receipt as Record<string, unknown>;
    const collectionFacts = data.collection_facts as Record<string, unknown>;
    const facts = collectionFacts.streams as Record<string, unknown>[];
    assert.equal(receipt.coverage_eligibility_reason, "connection_source_kind_not_local_device");
    assert.equal(collectionFacts.coverage_eligibility_reason, "connection_source_kind_not_local_device");
    assert.ok(facts.length > 0, "the terminal report retains its stream facts");
    for (const fact of facts) {
      assert.deepEqual(
        fact.coverage_statuses,
        ["reported_collected"],
        "the stored run retains the device's assertion as the connector's report"
      );
      assert.deepEqual(
        (fact.stores as Record<string, unknown>[]).map((store) => store.status),
        ["collected"],
        "the terminal record stores the device's collected assertions"
      );
    }
    await assertRetired(lane, "a browser_collector terminal record projects no store-coverage positive");
  }
);

/** Move the connection to another source kind, as an owner or migration would, and queue its evidence for repair. */
async function changeSourceKind(lane: Lane, sourceKind: string): Promise<void> {
  const id = lane.enrolled.connector_instance_id;
  await sql(
    lane,
    "UPDATE connector_instances SET source_kind = ? WHERE connector_instance_id = ?",
    "UPDATE connector_instances SET source_kind = $1 WHERE connector_instance_id = $2",
    [sourceKind, id]
  );
  await sql(
    lane,
    "UPDATE connector_summary_evidence SET dirty = 1 WHERE connector_instance_id = ?",
    "UPDATE connector_summary_evidence SET dirty = 1 WHERE connector_instance_id = $1",
    [id]
  );
}

/** The folded stream-fact cache the evidence row holds, as stored. */
async function foldedStreamFacts(lane: Lane): Promise<{ readonly streams: string[]; readonly version: number | null }> {
  const [row] = await sql(
    lane,
    "SELECT stream_latest_facts_json AS facts, stream_facts_fold_version AS version FROM connector_summary_evidence WHERE connector_instance_id = ?",
    "SELECT stream_latest_facts_json::text AS facts, stream_facts_fold_version AS version FROM connector_summary_evidence WHERE connector_instance_id = $1",
    [lane.enrolled.connector_instance_id]
  );
  assert.ok(row, "the connection has an evidence row");
  const facts = row.facts === null ? {} : (JSON.parse(String(row.facts)) as Record<string, unknown>);
  return { streams: Object.keys(facts).sort(), version: row.version === null ? null : Number(row.version) };
}

/**
 * Literal on purpose: the fold version this change introduces, and the one before it. Deriving either from the
 * current constant would let a revert of the bump pass.
 */
const PREDECESSOR_FOLD_VERSION = 7;
const UPGRADED_FOLD_VERSION = 8;

/** Pretend the predecessor fold version built the cache, and mirror the source kind so no evidence repair fires. */
async function ageFoldCache(lane: Lane, sourceKind: string): Promise<void> {
  await sql(
    lane,
    "UPDATE connector_summary_evidence SET source_kind = ?, stream_facts_fold_version = ?, dirty = 0 WHERE connector_instance_id = ?",
    "UPDATE connector_summary_evidence SET source_kind = $1, stream_facts_fold_version = $2, dirty = 0 WHERE connector_instance_id = $3",
    [sourceKind, PREDECESSOR_FOLD_VERSION, lane.enrolled.connector_instance_id]
  );
}

/** The per-stream coverage conditions the owner's collection report shows for the connection. */
async function reportedConditions(lane: Lane, repairFirst = true): Promise<Record<string, unknown>> {
  if (repairFirst) {
    await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
  }
  const summary = (await listConnectorSummaries(null, { scope: defaultOwnerScope })).find(
    (row) => row.connector_instance_id === lane.enrolled.connector_instance_id
  );
  assert.ok(summary, "the lane's connection is projected");
  // A connector report that stands reads `reported_collected`; the condition stays `unknown`
  // (the runtime holds no evidence of the source) and a retired or absent report stays `unknown`.
  return Object.fromEntries(
    summary.collection_report.map((entry) => [
      entry.stream,
      entry.coverage_reported_collected === true ? "reported_collected" : entry.coverage_condition,
    ])
  );
}

const UNKNOWN_CONDITIONS = { messages: "unknown", sessions: "unknown" };

async function assertNoDeviceCoverage(lane: Lane, message: string): Promise<void> {
  assert.deepEqual(await reportedConditions(lane), UNKNOWN_CONDITIONS, `${message}: no stream is credited`);
  await assertRetired(lane, message);
  assert.deepEqual((await foldedStreamFacts(lane)).streams, [], `${message}: the fold cache credits no stream`);
}

laneTest(
  "source kind: an unmarked device terminal credits nothing to a browser_collector connection, whatever the cache holds",
  async (lane) => {
    await commitProof(lane, "run-unmarked");
    await assertCovered(lane, "run-unmarked", "the device terminal covers its local_device connection");
    assert.deepEqual((await foldedStreamFacts(lane)).streams, ["messages", "sessions"], "the fold cached its facts");
    // The terminal carries no coverage_eligibility_reason: it predates the marker. The cache was folded by an
    // earlier fold version that accepted it.
    await changeSourceKind(lane, "browser_collector");
    await ageFoldCache(lane, "browser_collector");
    await assertNoDeviceCoverage(lane, "an unmarked device terminal on a browser_collector connection");
    const { version } = await foldedStreamFacts(lane);
    assert.equal(version, UPGRADED_FOLD_VERSION, "the fold replayed the cache");
  }
);

/** A device terminal as one stored before collection revisions: no revision stamp in its facts (it never carried a marker). */
async function stripRevisionStamp(lane: Lane, runId: string): Promise<void> {
  await sql(
    lane,
    "UPDATE run_history SET facts_json = json_remove(facts_json, '$.collection_revision') WHERE run_id = ?",
    "UPDATE run_history SET facts_json = facts_json - 'collection_revision' WHERE run_id = $1",
    [runId]
  );
}

async function runActorType(lane: Lane, runId: string): Promise<unknown> {
  const [row] = await sql(
    lane,
    "SELECT actor_type FROM run_history WHERE run_id = ?",
    "SELECT actor_type FROM run_history WHERE run_id = $1",
    [runId]
  );
  assert.ok(row, `run ${runId} has a run_history row`);
  return row.actor_type;
}

laneTest(
  "provenance: a pre-revision device terminal, with no revision stamp and no marker, credits nothing to a browser_collector connection",
  async (lane) => {
    await commitProof(lane, "run-pre-revision");
    await assertCovered(lane, "run-pre-revision", "the device terminal covers its local_device connection");
    assert.equal(await runActorType(lane, "run-pre-revision"), "local_device", "run history records the run's actor");
    await stripRevisionStamp(lane, "run-pre-revision");
    await changeSourceKind(lane, "browser_collector");
    await assertNoDeviceCoverage(lane, "a device terminal that carries neither a revision stamp nor a marker");
  }
);

laneTest(
  "provenance: a scheduler_managed device run of unknown provenance credits nothing to a browser_collector connection",
  async (lane) => {
    await commitProof(lane, "run-unknown-provenance");
    await assertCovered(lane, "run-unknown-provenance", "the device terminal covers its local_device connection");
    // The row as it stood before the actor backfill reached it, from a server that kept no revision stamp.
    // scheduler_managed is TRUE, the column default in production: device rows carry it, so it is no proof
    // of a server run.
    await stripRevisionStamp(lane, "run-unknown-provenance");
    await sql(
      lane,
      "UPDATE run_history SET actor_type = NULL, scheduler_managed = 1 WHERE run_id = ?",
      "UPDATE run_history SET actor_type = NULL, scheduler_managed = true WHERE run_id = $1",
      ["run-unknown-provenance"]
    );
    await changeSourceKind(lane, "browser_collector");
    await assertNoDeviceCoverage(
      lane,
      "a scheduler_managed device terminal whose run_history row has no provenance yet"
    );
  }
);

laneTest(
  "source kind: a behind-version cache holding an unmarked device fact reads unknown before any repair runs",
  async (lane) => {
    await commitProof(lane, "run-behind");
    await assertCovered(lane, "run-behind", "the device terminal covers its local_device connection");
    await changeSourceKind(lane, "browser_collector");
    await ageFoldCache(lane, "browser_collector");
    // No reconcile, no maintenance sweep: this is what a read sees between a deploy and the first replay.
    // Each mask on its own: the shaped evidence withholds the cached facts and marks terminal facts behind.
    const evidence = await getConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, lane.enrolled.connector_instance_id);
    assert.ok(evidence, "the connection has shaped evidence");
    assert.equal(evidence.stream_latest_facts, null, "a behind-version cache credits no stream facts");
    assert.equal(evidence.terminal_facts.state, "unobserved", "a behind-version cache is not current terminal evidence");
    assert.equal(evidence.terminal_facts.reason_code, "fold_logic_version_behind");
    assert.deepEqual(
      await reportedConditions(lane, false),
      UNKNOWN_CONDITIONS,
      "the list read credits no stream from a cache an older fold built"
    );
    const detail = await getConnectorDetail(CONNECTOR_ID, null, { scope: defaultOwnerScope });
    assert.deepEqual(
      Object.fromEntries(detail.collection_report.map((entry) => [entry.stream, entry.coverage_condition])),
      UNKNOWN_CONDITIONS,
      "the detail read credits no stream from a cache an older fold built"
    );
    assert.equal(
      (await foldedStreamFacts(lane)).version,
      PREDECESSOR_FOLD_VERSION,
      "the reads repaired nothing: the cache is still the predecessor's"
    );
  }
);

laneTest(
  "source kind: current local-device evidence reads unknown after a canonical-only kind change before repair",
  async (lane) => {
    await commitProof(lane, "run-canonical-kind-changed");
    await assertCovered(
      lane,
      "run-canonical-kind-changed",
      "the local-device terminal initially covers the connection"
    );
    const id = lane.enrolled.connector_instance_id;
    // Keep the evidence row clean and untouched: this is the read window before any repair or reconcile.
    await sql(
      lane,
      "UPDATE connector_instances SET source_kind = 'account' WHERE connector_instance_id = ?",
      "UPDATE connector_instances SET source_kind = 'account' WHERE connector_instance_id = $1",
      [id]
    );

    const evidence = await getConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, id);
    assert.ok(evidence, "the connection has shaped evidence");
    const summary = (await listConnectorSummaries(null, { scope: defaultOwnerScope })).find((row) => row.connector_instance_id === id);
    assert.ok(summary, "the list path projects the connection");
    const detail = await getConnectorDetail(CONNECTOR_ID, null, { scope: defaultOwnerScope });
    const detailHealth = detail.connection_health;
    assert.ok(detailHealth, "the detail path projects connection health");
    const diagnostics = await getOwnerConnectionDiagnostics(id, null, { scope: defaultOwnerScope });
    assert.ok(diagnostics, "the diagnostics path projects the connection");

    assert.deepEqual(
      {
        evidence: {
          dirty: evidence.dirty,
          sourceKind: evidence.source_kind,
          streamFacts: evidence.stream_latest_facts,
          terminalState: evidence.terminal_facts.state,
          terminalReason: evidence.terminal_facts.reason_code,
        },
        list: {
          coverage: summary.connection_health.axes.coverage,
          conditions: Object.fromEntries(
            summary.collection_report.map((entry) => [entry.stream, entry.coverage_condition])
          ),
          asOf: summary.coverage_as_of,
        },
        detail: {
          coverage: detailHealth.axes.coverage,
          conditions: Object.fromEntries(
            detail.collection_report.map((entry) => [entry.stream, entry.coverage_condition])
          ),
          asOf: detail.coverage_as_of,
        },
        diagnostics: {
          coverage: diagnostics.health.axes.coverage,
          asOf: diagnostics.coverage_as_of,
        },
        storedCache: await foldedStreamFacts(lane),
      },
      {
        evidence: {
          dirty: false,
          sourceKind: "local_device",
          streamFacts: null,
          terminalState: "unobserved",
          terminalReason: "source_kind_mismatch",
        },
        list: { coverage: "unknown", conditions: UNKNOWN_CONDITIONS, asOf: null },
        detail: { coverage: "unknown", conditions: UNKNOWN_CONDITIONS, asOf: null },
        diagnostics: { coverage: "unknown", asOf: null },
        storedCache: { streams: ["messages", "sessions"], version: UPGRADED_FOLD_VERSION },
      },
      "all readers withhold current cached facts when the canonical connection has left local_device"
    );
  }
);

laneTest(
  "source kind: a connection that stops being local_device projects its earlier device terminal as unknown",
  async (lane) => {
    await commitProof(lane, "run-was-local");
    await assertCovered(lane, "run-was-local", "the device terminal covers its local_device connection");
    await changeSourceKind(lane, "browser_collector");
    await assertNoDeviceCoverage(lane, "a device terminal stored while the connection was local_device");
  }
);

laneTest(
  "source kind: a fold begun under local_device cannot publish after the connection's source kind changed",
  async (lane) => {
    await commitProof(lane, "run-fenced");
    await assertCovered(lane, "run-fenced", "the device terminal covers its local_device connection");
    const id = lane.enrolled.connector_instance_id;
    // The cache as an evidence repair leaves it: no checkpoint, no facts, the current fold version.
    await sql(
      lane,
      "UPDATE connector_summary_evidence SET stream_latest_facts_json = NULL, stream_facts_event_seq = NULL, stream_facts_fold_version = ?, dirty = 0 WHERE connector_instance_id = ?",
      "UPDATE connector_summary_evidence SET stream_latest_facts_json = NULL, stream_facts_event_seq = NULL, stream_facts_fold_version = $1, dirty = 0 WHERE connector_instance_id = $2",
      [UPGRADED_FOLD_VERSION, id]
    );
    const paused = gate();
    const reached = gate();
    let held = false;
    __testOnlySetFoldPauseHook(async (point) => {
      if (point === "before_cas_write" && !held) {
        held = true;
        reached.open();
        await paused.wait;
      }
    });
    try {
      const inFlight = foldConnectorSummaryStreamFacts(TEST_SYSTEM_SCOPE, [id]);
      await Promise.race([
        reached.wait,
        inFlight.then(() => assert.fail("the fold finished without reaching its compare-and-set write")),
      ]);
      // The fold has folded the device terminal as local_device and not yet written. The source kind changes:
      // the repair writes the new kind on the evidence row and leaves checkpoint and version as they were.
      await changeSourceKind(lane, "browser_collector");
      await sql(
        lane,
        "UPDATE connector_summary_evidence SET source_kind = ? WHERE connector_instance_id = ?",
        "UPDATE connector_summary_evidence SET source_kind = $1 WHERE connector_instance_id = $2",
        ["browser_collector", id]
      );
      paused.open();
      // The write built under local_device loses its CAS; the fold's own retry rereads the new kind and refuses the
      // device terminal.
      const outcome = await inFlight;
      assert.ok(outcome.refused > 0, "the retry under the new source kind refuses the device terminal");
    } finally {
      __testOnlySetFoldPauseHook(null);
    }
    assert.deepEqual((await foldedStreamFacts(lane)).streams, [], "the stale fold published no device fact");
    await assertNoDeviceCoverage(lane, "the fold after the source kind changed");
  }
);

laneTest(
  "source kind: a canonical-only kind change fences a local-device fold before publication",
  async (lane) => {
    await commitProof(lane, "run-canonical-fold-fenced");
    await assertCovered(
      lane,
      "run-canonical-fold-fenced",
      "the local-device terminal initially covers the connection"
    );
    const id = lane.enrolled.connector_instance_id;
    await sql(
      lane,
      "UPDATE connector_summary_evidence SET stream_latest_facts_json = NULL, stream_facts_event_seq = NULL, stream_facts_fold_version = ?, dirty = 0 WHERE connector_instance_id = ?",
      "UPDATE connector_summary_evidence SET stream_latest_facts_json = NULL, stream_facts_event_seq = NULL, stream_facts_fold_version = $1, dirty = 0 WHERE connector_instance_id = $2",
      [UPGRADED_FOLD_VERSION, id]
    );

    const paused = gate();
    const reached = gate();
    let held = false;
    __testOnlySetFoldPauseHook(async (point) => {
      if (point === "before_cas_write" && !held) {
        held = true;
        reached.open();
        await paused.wait;
      }
    });
    try {
      const inFlight = foldConnectorSummaryStreamFacts(TEST_SYSTEM_SCOPE, [id]);
      await Promise.race([
        reached.wait,
        inFlight.then(() => assert.fail("the fold finished without reaching its compare-and-set write")),
      ]);
      // Change only the canonical source kind while the local-device fold is paused at its write.
      await sql(
        lane,
        "UPDATE connector_instances SET source_kind = 'account' WHERE connector_instance_id = ?",
        "UPDATE connector_instances SET source_kind = 'account' WHERE connector_instance_id = $1",
        [id]
      );
      paused.open();
      await inFlight;
    } finally {
      paused.open();
      __testOnlySetFoldPauseHook(null);
    }

    const [evidenceRow] = await sql(
      lane,
      `SELECT evidence.source_kind AS evidence_source_kind, instance.source_kind AS canonical_source_kind
         FROM connector_summary_evidence AS evidence
         JOIN connector_instances AS instance ON instance.connector_instance_id = evidence.connector_instance_id
        WHERE evidence.connector_instance_id = ?`,
      `SELECT evidence.source_kind AS evidence_source_kind, instance.source_kind AS canonical_source_kind
         FROM connector_summary_evidence AS evidence
         JOIN connector_instances AS instance ON instance.connector_instance_id = evidence.connector_instance_id
        WHERE evidence.connector_instance_id = $1`,
      [id]
    );
    assert.deepEqual(
      evidenceRow,
      { evidence_source_kind: "local_device", canonical_source_kind: "account" },
      "the evidence-row fence input stays local_device while the canonical kind changes"
    );
    assert.deepEqual(
      await foldedStreamFacts(lane),
      { streams: [], version: UPGRADED_FOLD_VERSION },
      "the fold publishes no device fact after the canonical kind changes"
    );
  }
);

laneTest("source kind: an exact replay returns the stored receipt and grants no coverage", async (lane) => {
  assert.equal((await postRunStart(lane, "run-replayed")).status, 201);
  await markDrained(lane);
  const body = await terminalWireBody(lane, "run-replayed");
  const committed = await postTerminal(lane, body);
  assert.equal(committed.status, 201, JSON.stringify(committed.body));
  await assertCovered(lane, "run-replayed", "the device terminal covers its local_device connection");

  await changeSourceKind(lane, "browser_collector");
  const replay = await postTerminal(lane, body);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, committed.body, "the replay returns the stored receipt unchanged");
  assert.equal((await runRows(lane, "run-replayed")).events, 1, "the replay writes no second terminal event");
  await assertNoDeviceCoverage(lane, "a replayed receipt is not a coverage grant");
});

laneTest(
  "source kind: a local_device connection keeps its device coverage when its fold cache is replayed",
  async (lane) => {
    await commitProof(lane, "run-local");
    await ageFoldCache(lane, "local_device");
    await assertCovered(lane, "run-local", "the replayed fold keeps the local_device positive");
    assert.deepEqual(await foldedStreamFacts(lane), {
      streams: ["messages", "sessions"],
      version: UPGRADED_FOLD_VERSION,
    });
  }
);

laneTest("contract: owner diagnostics and connector detail validate against @pdpp/reference-contract", async (lane) => {
  await commitProof(lane, "run-a");
  await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);

  const diagnostics = JSON.parse(
    JSON.stringify(await getOwnerConnectionDiagnostics(lane.enrolled.connector_instance_id, null, { scope: defaultOwnerScope }))
  ) as Record<string, unknown>;
  const diagnosticsResult = validateResponse("ownerInspectConnectionDiagnostics", { body: diagnostics, status: 200 });
  assert.deepEqual(diagnosticsResult, { ok: true, skipped: false }, "diagnostics match the contract");

  // The connector summary schema admits additional members, so the as-of is valid there. The
  // vendored schema still types `streams` as names while the detail returns stream objects; that
  // mismatch predates this change and is the only one allowed here.
  const detail = JSON.parse(JSON.stringify(await getConnectorDetail(CONNECTOR_ID, null, { scope: defaultOwnerScope }))) as Record<string, unknown>;
  assert.ok(detail.coverage_as_of, "the detail carries its as-of");
  const detailResult = validateResponse("refGetConnector", { body: detail, status: 200 });
  const detailErrors = detailResult.ok
    ? []
    : (detailResult.errors as { instancePath: string }[]).filter((error) => !STREAM_NAME_PATH.test(error.instancePath));
  assert.deepEqual(detailErrors, [], "the connector detail matches the contract outside the known streams mismatch");
});

laneTest("contract: terminal commit, replay, unregistered run and legacy receipt validate as sent", async (lane) => {
  const runId = "run-contract-fresh";
  const registered = await postRunStart(lane, runId);
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const freshWireBody = await terminalWireBody(lane, runId);
  const fresh = await postTerminal(lane, freshWireBody);
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.ok(fresh.body);
  assert.equal(typeof fresh.body.collection_revision, "number");
  assert.equal(typeof fresh.body.run_sequence, "number");
  assert.equal(typeof fresh.body.storage_epoch, "number");
  const freshValidation = validateResponse("refCommitDeviceExporterTerminalRun", {
    body: fresh.body,
    status: fresh.status,
  });
  assert.equal(freshValidation.ok, true, `fresh terminal response: ${JSON.stringify(freshValidation)}`);
  assert.deepEqual(freshValidation, { ok: true, skipped: false });

  const replay = await postTerminal(lane, freshWireBody);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, fresh.body, "an exact replay returns the stored receipt");
  const replayValidation = validateResponse("refCommitDeviceExporterTerminalRun", {
    body: replay.body,
    status: replay.status,
  });
  assert.equal(replayValidation.ok, true, `exact replay response: ${JSON.stringify(replayValidation)}`);
  assert.deepEqual(replayValidation, { ok: true, skipped: false });

  const unregisteredRunId = "run-contract-start-failed";
  const restoreRunStartWrites = await failRunStartWrites(lane);
  let failedStart: JsonResponse;
  try {
    failedStart = await postRunStart(lane, unregisteredRunId);
  } finally {
    await restoreRunStartWrites();
  }
  assert.ok(
    failedStart.status >= 500,
    `the injected START registration failure is surfaced: ${JSON.stringify(failedStart.body)}`
  );
  const unregistered = await postTerminal(lane, await terminalWireBody(lane, unregisteredRunId));
  assert.equal(unregistered.status, 201, JSON.stringify(unregistered.body));
  assert.ok(unregistered.body);
  assert.equal(unregistered.body.run_sequence, null, "the failed START registration issued no run sequence");
  const unregisteredValidation = validateResponse("refCommitDeviceExporterTerminalRun", {
    body: unregistered.body,
    status: unregistered.status,
  });
  assert.equal(
    unregisteredValidation.ok,
    true,
    `unregistered terminal response: ${JSON.stringify(unregisteredValidation)}`
  );
  assert.deepEqual(unregisteredValidation, { ok: true, skipped: false });

  const legacyRunId = "run-contract-legacy-receipt";
  assert.equal((await postRunStart(lane, legacyRunId)).status, 201);
  const legacyWireBody = await terminalWireBody(lane, legacyRunId);
  const original = await postTerminal(lane, legacyWireBody);
  assert.equal(original.status, 201, JSON.stringify(original.body));
  const [stored] = await sql(
    lane,
    "SELECT event_id, data_json FROM spine_events WHERE run_id = ? AND event_type = 'run.completed'",
    "SELECT event_id, data_json::text AS data_json FROM spine_events WHERE run_id = $1 AND event_type = 'run.completed'",
    [legacyRunId]
  );
  assert.ok(stored, "the server stored the original terminal receipt");
  const legacyEvent = JSON.parse(String(stored.data_json)) as Record<string, unknown>;
  const legacyReceipt = legacyEvent.terminal_run_commit_receipt as Record<string, unknown>;
  const legacyResponse = legacyReceipt.response as Record<string, unknown>;
  for (const field of ["collection_revision", "run_sequence", "storage_epoch"] as const) {
    delete legacyEvent[field];
    delete legacyResponse[field];
  }
  await sql(
    lane,
    "UPDATE spine_events SET data_json = ? WHERE event_id = ?",
    "UPDATE spine_events SET data_json = $1::jsonb WHERE event_id = $2",
    [JSON.stringify(legacyEvent), stored.event_id]
  );
  const legacyReplay = await postTerminal(lane, legacyWireBody);
  assert.equal(legacyReplay.status, 200, JSON.stringify(legacyReplay.body));
  assert.ok(legacyReplay.body);
  assert.deepEqual(legacyReplay.body, legacyResponse, "the legacy replay returns the stored pre-run-order receipt");
  for (const field of ["collection_revision", "run_sequence", "storage_epoch"] as const) {
    assert.equal(field in legacyReplay.body, false, `legacy replay omits ${field}`);
  }
  const legacyValidation = validateResponse("refCommitDeviceExporterTerminalRun", {
    body: legacyReplay.body,
    status: legacyReplay.status,
  });
  assert.equal(legacyValidation.ok, true, `legacy replay response: ${JSON.stringify(legacyValidation)}`);
  assert.deepEqual(legacyValidation, { ok: true, skipped: false });
});

// Bounded by the test timeout: a hang fails the test, and PostgreSQL reports a
// deadlock between the two transactions as an error (40P01) to one of them.
test("a record transaction and a terminal commit for one connection serialize without deadlock [real PostgreSQL]", {
  skip: POSTGRES_SKIP,
  timeout: 30_000,
}, async () => {
  await withLane("postgres", async (lane) => {
    await commitProof(lane, "run-a");
    const before = await highWater(lane);
    const held = gate();
    const release = gate();
    let paused = false;
    __setPostgresAdmissionLockedPhaseHookForTest(async (point: string, context: Record<string, unknown>) => {
      if (paused || point !== "after-connector-instance-admission-lock") {
        return;
      }
      if (context.connectorInstanceId !== lane.enrolled.connector_instance_id) {
        return;
      }
      paused = true;
      held.open();
      await release.wait;
    });
    try {
      const batch = postBatch(lane, batchBody(lane, "batch-holds-lock", sessionRecords("s-1")));
      await held.wait;
      const proof = await buildProof(lane, "run-b");
      const terminal = commitTerminalRun(proof);
      // The terminal commit must wait for the record save, not slip past it. It waits in the source's writer queue,
      // ahead of any database lock, so what shows from outside is that it has not finished.
      let settled = false;
      terminal.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await setTimeout(40);
      assert.equal(settled, false, "the terminal commit waits while the record transaction is open");
      release.open();
      const [accepted, committed] = await Promise.all([batch, terminal]);
      assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
      assert.equal(committed.replayed, false);
    } finally {
      release.open();
      __setPostgresAdmissionLockedPhaseHookForTest(null);
    }
    const [run] = await sql(lane, "", "SELECT facts_json::text AS facts_json FROM run_history WHERE run_id = $1", [
      "run-b",
    ]);
    const proofRevision = (JSON.parse(String(run?.facts_json)) as { collection_revision: number }).collection_revision;
    assert.ok(
      proofRevision > before.revision + 1,
      `run B's revision ${proofRevision} follows the record's revision ${before.revision + 1}`
    );
  });
});

// Exception: reads pg_locks during the wait. Another server process takes no part in this one's writer queue, so only
// the source's database lock orders the commit behind it.
test("a terminal commit waits for the source lock that another connection holds [real PostgreSQL]", {
  skip: POSTGRES_SKIP,
  timeout: 30_000,
}, async () => {
  await withLane("postgres", async (lane) => {
    await commitProof(lane, "run-a");
    const proof = await buildProof(lane, "run-b");
    const held = gate();
    const release = gate();
    const holder = withPostgresTransaction(
      async () => {
        held.open();
        await release.wait;
      },
      { lockConnectorInstanceId: lane.enrolled.connector_instance_id }
    );
    try {
      await held.wait;
      const terminal = commitTerminalRun(proof);
      terminal.catch(() => undefined);
      let waiting = 0;
      for (let attempt = 0; attempt < 100 && waiting === 0; attempt += 1) {
        const [row] = await sql(
          lane,
          "",
          "SELECT COUNT(*)::integer AS n FROM pg_locks WHERE NOT granted AND locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"
        );
        waiting = Number(row?.n ?? 0);
        if (waiting === 0) await yieldImmediate();
      }
      assert.ok(waiting > 0, "the commit's transaction waits for the source lock");
      release.open();
      assert.equal((await terminal).replayed, false);
    } finally {
      release.open();
      await holder;
    }
  });
});

// ---------------------------------------------------------------------------
// A database whose run_history.scheduler_managed column was added later.
// ---------------------------------------------------------------------------

/**
 * Give `run_history.scheduler_managed` the default a database that predates
 * the column carries (`DEFAULT true` / `DEFAULT 1`). The server starts on the
 * database afterwards: a change of the table beside a running server can
 * deadlock with its own work. SQLite cannot change a default in place, so the
 * table is rebuilt; it is empty at this point.
 */
async function restoreLegacySchedulerManagedDefault({ dbPath, postgresUrl }: ServerDatabase): Promise<void> {
  if (postgresUrl) {
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl: postgresUrl });
      await postgresQuery("ALTER TABLE run_history ALTER COLUMN scheduler_managed SET DEFAULT true");
    } finally {
      await closePostgresStorage();
    }
    return;
  }
  initDb(dbPath);
  try {
    const db = getDb();
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM run_history").get() as { n: number }).n, 0);
    const definitions = db
      .prepare("SELECT type, sql FROM sqlite_master WHERE tbl_name = 'run_history' AND sql IS NOT NULL")
      .all() as { sql: string; type: string }[];
    const table = definitions.find((row) => row.type === "table")?.sql ?? "";
    assert.match(table, /scheduler_managed\s+INTEGER NOT NULL DEFAULT 0/);
    db.exec("DROP TABLE run_history");
    db.exec(table.replace(/(scheduler_managed\s+INTEGER NOT NULL DEFAULT )0/, "$11"));
    for (const index of definitions.filter((row) => row.type === "index")) {
      db.exec(index.sql);
    }
  } finally {
    closeDb();
  }
}

/** What `run_history.scheduler_managed` gets in a row that names no value for it. */
async function schedulerManagedDefault(lane: Lane): Promise<string> {
  const [row] = await sql(
    lane,
    "SELECT dflt_value AS value FROM pragma_table_info('run_history') WHERE name = ?",
    "SELECT column_default AS value FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'run_history' AND column_name = $1",
    ["scheduler_managed"]
  );
  return String(row?.value);
}

async function schedulerManagedFlag(lane: Lane, runId: string): Promise<boolean> {
  const [row] = await sql(
    lane,
    "SELECT scheduler_managed FROM run_history WHERE run_id = ?",
    "SELECT scheduler_managed FROM run_history WHERE run_id = $1",
    [runId]
  );
  assert.ok(row, `run ${runId} has a run_history row`);
  return row.scheduler_managed === true || row.scheduler_managed === 1;
}

laneTest("legacy column default: a device proof stays covered when the flag defaulted to true", async (lane) => {
  assert.equal(
    await schedulerManagedDefault(lane),
    lane.backend === "postgres" ? "false" : "1",
    "the start repairs the legacy default on PostgreSQL; SQLite cannot change it in place and keeps it"
  );
  await commitProof(lane, "run-legacy-default");
  assert.equal(
    await schedulerManagedFlag(lane, "run-legacy-default"),
    false,
    "the run-history writer records a device run as not scheduler-managed whatever the column default"
  );
  await assertCovered(lane, "run-legacy-default", "the device proof is eligible on a legacy-default table");
}, restoreLegacySchedulerManagedDefault);

laneTest("legacy column default: a device run stamped scheduler-managed is not scheduler history", async (lane) => {
  await commitProof(lane, "run-stamped");
  await sql(
    lane,
    "UPDATE run_history SET scheduler_managed = 1 WHERE run_id = ?",
    "UPDATE run_history SET scheduler_managed = true WHERE run_id = $1",
    ["run-stamped"]
  );
  await assertCovered(lane, "run-stamped", "the proof does not depend on the flag");
  await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
  const summary = (await listConnectorSummaries(null, { scope: defaultOwnerScope })).find(
    (row) => row.connector_instance_id === lane.enrolled.connector_instance_id
  );
  assert.ok(summary, "the lane's connection is projected");
  assert.equal(summary.last_run, null, "a stamped device run is not the connection's own scheduler run");
});

// ---------------------------------------------------------------------------
// Upgrade from a database that predates the collection revision.
// ---------------------------------------------------------------------------

async function dropRevisionColumns(lane: Pick<Lane, "backend">, dbPath: string): Promise<void> {
  const statements = [
    "ALTER TABLE connector_instances DROP COLUMN collection_revision",
    "ALTER TABLE connector_instances DROP COLUMN collection_revision_event",
    "ALTER TABLE connector_instances DROP COLUMN collection_revision_run_id",
    "ALTER TABLE connector_instances DROP COLUMN collection_revision_at",
    "ALTER TABLE connector_state DROP COLUMN collection_revision",
  ];
  if (lane.backend === "postgres") {
    for (const statement of statements) {
      await postgresQuery(statement);
    }
    await postgresQuery("UPDATE run_history SET facts_json = (facts_json::jsonb - 'collection_revision')::jsonb");
    return;
  }
  const raw = new DatabaseSync(dbPath);
  try {
    for (const statement of statements) {
      raw.exec(statement);
    }
    raw.exec("UPDATE run_history SET facts_json = json_remove(facts_json, '$.collection_revision')");
  } finally {
    raw.close();
  }
}

test("upgrade: rows from before the collection revision fail closed, and the next proof is current", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-revision-upgrade-"));
  const dbPath = join(dir, "pdpp.sqlite");
  try {
    let enrolled: Enrolled | null = null;
    await withServerLane("sqlite", { dbPath }, async (lane) => {
      await commitProof(lane, "run-before-upgrade");
      await assertCovered(lane, "run-before-upgrade", "the proof is current before the downgrade");
      enrolled = lane.enrolled;
    });
    // The same rows, as a server that predates the revision columns wrote them.
    await dropRevisionColumns({ backend: "sqlite" }, dbPath);
    initDb(dbPath);
    try {
      const raw = getDb()
        .prepare(
          "SELECT collection_revision, collection_revision_event FROM connector_instances WHERE connector_instance_id = ?"
        )
        .get((enrolled as Enrolled | null)?.connector_instance_id) as
        | { collection_revision: number; collection_revision_event: string | null }
        | undefined;
      assert.deepEqual(
        { ...raw },
        { collection_revision: 0, collection_revision_event: null },
        "the migration adds a zero high-water mark and invents no event"
      );
      const lane = { asUrl: "", backend: "sqlite" as const, enrolled: enrolled as unknown as Enrolled };
      __setLocalCollectorReleaseForTest(CONNECTOR_ID, SERVER_RELEASE);
      await assertRetired(lane, "a proof without a revision is unknown after the upgrade");
      await commitProof(lane, "run-after-upgrade");
      await assertCovered(lane, "run-after-upgrade", "the first proof after the upgrade is current");
    } finally {
      __setLocalCollectorReleaseForTest(CONNECTOR_ID, null);
      closeDb();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("upgrade [real PostgreSQL]: rows from before the collection revision fail closed, and the next proof is current", {
  skip: POSTGRES_SKIP,
}, async () => {
  await withPostgresDatabase(null, async (postgresUrl) => {
    const config = { backend: "postgres" as const, databaseUrl: postgresUrl };
    let enrolled: Enrolled | null = null;
    await withServerLane("postgres", { dbPath: ":memory:", postgresUrl }, async (lane) => {
      await commitProof(lane, "run-before-upgrade");
      await assertCovered(lane, "run-before-upgrade", "the proof is current before the downgrade");
      enrolled = lane.enrolled;
    });
    // No server runs while the tables change: its own work could deadlock with the change.
    await initPostgresStorage(config);
    await dropRevisionColumns({ backend: "postgres" }, "");
    await closePostgresStorage();
    initDb(":memory:");
    try {
      await initPostgresStorage(config);
      const lane = { asUrl: "", backend: "postgres" as const, enrolled: enrolled as unknown as Enrolled };
      const [row] = await postgresQuery<{ event: string | null; revision: string }>(
        `SELECT collection_revision::text AS revision, collection_revision_event AS event
           FROM connector_instances WHERE connector_instance_id = $1`,
        [lane.enrolled.connector_instance_id]
      ).then((result) => result.rows);
      assert.deepEqual({ ...row }, { event: null, revision: "0" }, "the migration invents no event");
      __setLocalCollectorReleaseForTest(CONNECTOR_ID, SERVER_RELEASE);
      await assertRetired(lane, "a proof without a revision is unknown after the upgrade");
      await commitProof(lane, "run-after-upgrade");
      await assertCovered(lane, "run-after-upgrade", "the first proof after the upgrade is current");
    } finally {
      __setLocalCollectorReleaseForTest(CONNECTOR_ID, null);
      closeDb();
    }
  });
});
