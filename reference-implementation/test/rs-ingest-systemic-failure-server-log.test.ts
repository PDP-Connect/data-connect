// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Diagnosability proof for the ingest-rejection contract.
//
// RecordsIngestSystemicFailureError's client-visible `.message` is
// deliberately a fixed, bounded template (see
// rs-ingest-systemic-failure-redaction.test.ts) — the underlying driver
// error's own message (which can carry SQL fragments or bound-parameter
// values) must never reach the HTTP response or the persisted
// mutation.rejected event.
//
// Before this fix, that redaction left the real cause of a systemic/retryable
// ingest failure visible NOWHERE AT ALL: `ingestRecordsWithinCoordinator`'s
// per-record catch (server/records.ts) classified the error and stored it
// only on the in-memory outcome — no log statement, no structured evidence.
// Operators had only "ingest_batch_storage_error" and a fixed count to go on,
// with zero way to tell a transient storage hiccup from (e.g.) a
// statement_timeout or a schema-shape defect specific to one connector's
// records. This suite proves the fix: the real classified failure (connector
// instance, run id, stream, code, message) is written to the server log,
// while the external redaction contract from
// rs-ingest-systemic-failure-redaction.test.ts is untouched.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { emitSpineEvent, listSpineCorrelations } from "../lib/spine.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { systemScope } from "../server/person-scope.ts";
import { __setPostgresAdmissionLockedPhaseHookForTest } from "../server/postgres-records.ts";
import { __setIngestFaultHookForTest } from "../server/records.ts";
import { writeSqliteRunHistoryForSpineEvent } from "../server/stores/run-history-writer.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

function withoutOwnerPassword(t: TestContext): void {
  const previous = process.env.PDPP_OWNER_PASSWORD;
  delete process.env.PDPP_OWNER_PASSWORD;
  t.after(() => {
    if (previous !== undefined) {
      process.env.PDPP_OWNER_PASSWORD = previous;
    }
  });
}

// Deliberately NOT credential-shaped. This marker only has to be distinctive
// enough to find in a log line and prove it never reaches the HTTP body — the
// assertions below are plain `includes` checks and never parse it. An earlier
// value was shaped like a live Stripe key, which is a better story but made
// every push of this file trip GitHub's secret scanner: a pattern matcher
// cannot tell a canary from a real key, so it blocked the whole push. The
// redaction contract itself is owned by
// `rs-ingest-systemic-failure-redaction.test.ts`, not by this string's shape.
const SECRET_MARKER = "canary_ServerLogOnlyMarkerNeverInHttpBody";

async function fetchJson(
  url: string,
  init?: RequestInit
): Promise<{ body: unknown; status: number; headers: Headers }> {
  const resp = await fetch(url, init);
  const text = await resp.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { body, headers: resp.headers, status: resp.status };
}

interface ClosableServer {
  asServer: { close: (cb: () => void) => void; closeAllConnections?: () => void };
  rsServer: { close: (cb: () => void) => void; closeAllConnections?: () => void };
}

async function closeServer(server: ClosableServer): Promise<void> {
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  const closeOne = (srv: { close: (cb: () => void) => void }) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      srv.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  await Promise.allSettled([closeOne(server.asServer), closeOne(server.rsServer)]);
}

async function registerManifest(asUrl: string, connectorManifest: Record<string, unknown>): Promise<void> {
  const resp = await fetchJson(`${asUrl}/connectors`, {
    body: JSON.stringify(connectorManifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  // Assert rather than ignore: a rejected manifest leaves the connector
  // unregistered, and the ingest POST below then 404s instead of reaching the
  // fault hook — which reads as a redaction failure rather than the setup
  // error it actually is.
  assert.ok(
    resp.status >= 200 && resp.status < 300,
    `manifest registration must succeed, got ${String(resp.status)}: ${JSON.stringify(resp.body)}`
  );
}

interface DeviceAuthorizationBody {
  device_code: string;
  user_code: string;
}

interface TokenBody {
  access_token: string;
}

async function issueOwnerToken(asUrl: string, subjectId = "owner_local"): Promise<string> {
  const clientId = "pdpp_cli";
  const { body } = await fetchJson(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: clientId }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const device = body as DeviceAuthorizationBody;
  await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ subject_id: subjectId, user_code: device.user_code }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: clientId,
      device_code: device.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  return (tokenBody as TokenBody).access_token;
}

function manifest(connectorId: string) {
  return withFixtureSourceDeclaration(
    {
      connector_id: connectorId,
      display_name: "Server Log Probe Connector",
      manifest_uri: `https://sources.example/${connectorId}`,
      protocol_version: "0.1.0",
      streams: [
        {
          name: "items",
          primary_key: ["id"],
          schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
          selection: { fields: true, resources: false },
          semantics: "append_only",
        },
      ],
      version: "1.0.0",
    },
    { sourceId: `https://sources.example/${connectorId}` }
  );
}

test("a systemic ingest failure's real cause is written to the server log even though the HTTP response stays redacted", async (t) => {
  withoutOwnerPassword(t);
  const server = await startServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
  const { asPort, rsPort } = server;
  const asUrl = `http://localhost:${asPort}`;
  const rsUrl = `http://localhost:${rsPort}`;
  const connectorId = "server-log-probe";
  await registerManifest(asUrl, manifest(connectorId));
  const ownerToken = await issueOwnerToken(asUrl);

  __setIngestFaultHookForTest((point: string) => {
    if (point === "after-records-mutation") {
      throw new Error(
        `duplicate key value violates unique constraint "records_pkey": Key (record_key)=(${SECRET_MARKER}) already exists`
      );
    }
  });

  // ingestFailureLogLevel (server/records.ts, pinned by
  // ingest-failure-log-level.test.ts) routes retryable classifications to
  // console.warn and only non-retryable ones to console.error. The fault
  // above throws a plain Error with no `.code`, which classifyIngestFailure
  // defaults to retryable — the common, unknown-code path — so the line this
  // test proves lands on console.warn, not console.error. Capturing both
  // keeps this test about "is the real cause logged at all", the same
  // question its title asks, independent of which of the two levels that
  // classification resolves to.
  const capturedErrorLogs: string[] = [];
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;
  console.error = (...args: unknown[]) => {
    capturedErrorLogs.push(args.map((a) => String(a)).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    capturedErrorLogs.push(args.map((a) => String(a)).join(" "));
  };

  try {
    const resp = await fetchJson(`${rsUrl}/v1/ingest/items?connector_id=${connectorId}`, {
      body: JSON.stringify({ data: { id: "r1" }, key: "r1" }),
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/x-ndjson" },
      method: "POST",
    });
    assert.equal(resp.status, 503, "a systemic failure must still surface as a non-2xx retryable status");

    // FAIL-BEFORE / PASS-AFTER: before this fix, ingestRecordsWithinCoordinator's
    // per-record catch stored the classified failure only on the in-memory
    // outcome — nothing was ever written to the server log. This assertion is
    // what a pre-fix checkout fails.
    const matching = capturedErrorLogs.filter(
      (line) => line.includes("[records] ingest") && line.includes(SECRET_MARKER)
    );
    assert.ok(
      matching.length > 0,
      `expected the server log to contain the real (unredacted) failure detail; got logs: ${JSON.stringify(capturedErrorLogs)}`
    );
    assert.ok(
      matching.some((line) => line.includes("stream=items") && line.includes("retryable=true")),
      `expected the log line to name the stream and retryability; got: ${JSON.stringify(matching)}`
    );

    // The external redaction contract (rs-ingest-systemic-failure-redaction.test.ts)
    // must be completely unaffected by this change: the HTTP body still never
    // contains the secret marker or SQL-internal detail.
    const rawBody = JSON.stringify(resp.body);
    assert.ok(
      !rawBody.includes(SECRET_MARKER),
      `HTTP response body must never contain the driver error's marker; got: ${rawBody}`
    );
  } finally {
    console.error = originalConsoleError;
    console.warn = originalConsoleWarn;
    __setIngestFaultHookForTest(null);
    await closeServer(server);
  }
});

async function assertMutationObservation(t: TestContext, databaseUrl?: string): Promise<void> {
  withoutOwnerPassword(t);
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    quiet: true,
    rsPort: 0,
    ...(databaseUrl ? { databaseUrl, storageBackend: "postgres" as const } : {}),
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  const connectorId = "event-context-probe";
  const instanceId = "cin_event_context_probe";
  const runId = "run_event_context_probe";
  try {
    await registerManifest(asUrl, manifest(connectorId));
    const ownerToken = await issueOwnerToken(asUrl);
    const now = new Date().toISOString();
    if (databaseUrl) {
      await postgresQuery(
        `INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name,
         status, source_kind, source_binding_key, source_binding_json, created_at, updated_at)
         VALUES ($1, 'owner_local', $2, 'Event Context Probe', 'active', 'account', $3, '{}', $4, $4)`,
        [instanceId, connectorId, instanceId, now]
      );
      await postgresQuery(
        `INSERT INTO run_history (run_id, connector_instance_id, connector_id, source_json, status, known_gaps_json, started_at, attempt)
         VALUES ($1, $2, $3, '{}'::jsonb, 'running', '[]'::jsonb, $4, 1)`,
        [runId, instanceId, connectorId, now]
      );
    } else {
      getDb()
        .prepare(`INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name,
          status, source_kind, source_binding_key, source_binding_json, created_at, updated_at)
          VALUES (?, 'owner_local', ?, 'Event Context Probe', 'active', 'account', ?, '{}', ?, ?)`)
        .run(instanceId, connectorId, instanceId, now, now);
      writeSqliteRunHistoryForSpineEvent(systemScope("test ingest event context"), {
        actorType: "runtime",
        connectorId,
        connectorInstanceId: instanceId,
        data: {},
        eventType: "run.started",
        occurredAt: now,
        runId,
        status: "started",
      });
    }
    let postgresFaultReached = false;
    if (databaseUrl) {
      __setPostgresAdmissionLockedPhaseHookForTest((point: string, context: Record<string, unknown>) => {
        if (point === "after-connector-instance-admission-lock" && context.connectorInstanceId === instanceId) {
          postgresFaultReached = true;
          throw new Error("synthetic transient store failure");
        }
      });
    } else {
      __setIngestFaultHookForTest((point: string) => {
        if (point === "after-records-mutation") {
          throw new Error("synthetic transient store failure");
        }
      });
    }
    const query = new URLSearchParams({
      connector_id: connectorId,
      connector_instance_id: instanceId,
      run_id: runId,
    });
    const resp = await fetchJson(`${rsUrl}/v1/ingest/items?${query}`, {
      body: JSON.stringify({ data: { id: "correlation-row" }, key: "correlation-row" }),
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/x-ndjson" },
      method: "POST",
    });
    if (databaseUrl) {
      assert.ok(postgresFaultReached, "PostgreSQL must execute the fault inside the scoped writer transaction");
    }
    assert.equal(resp.status, 503);
    const traceId = resp.headers.get("PDPP-Reference-Trace-Id");
    const requestId = resp.headers.get("Request-Id");
    assert.ok(traceId);
    assert.ok(requestId);
    type EventIdentity = {
      connector_instance_id: string;
      event_type: string;
      request_id: string;
      run_id: string;
    };
    const events = databaseUrl
      ? (await postgresQuery<EventIdentity>(
        "SELECT event_type, request_id, run_id, connector_instance_id FROM spine_events WHERE trace_id = $1",
        [traceId]
      )).rows
      : getDb()
          .prepare("SELECT event_type, request_id, run_id, connector_instance_id FROM spine_events WHERE trace_id = ?")
          .all(traceId) as EventIdentity[];
    for (const eventType of ["mutation.requested", "mutation.rejected"]) {
      const event = events.find((row) => row.event_type === eventType);
      assert.ok(event, `missing ${eventType}`);
      assert.equal(event.request_id, requestId, eventType);
      assert.equal(event.run_id, runId, eventType);
      assert.equal(event.connector_instance_id, instanceId, eventType);
    }
    await emitSpineEvent({
      actor_id: connectorId,
      actor_type: "runtime",
      data: { connector_instance_id: instanceId, reason: "fixture_run_stopped" },
      event_type: "run.failed",
      object_id: runId,
      object_type: "run",
      run_id: runId,
      status: "failed",
      subject_id: "owner_local",
    });
    const { summaries } = await listSpineCorrelations("run", { limit: 10, subjectId: "owner_local" });
    const run = summaries.find((summary) => summary.run_id === runId);
    assert.ok(run);
    assert.equal(run.failure?.event_type, "run.failed");
    assert.equal(run.failure?.reason, "fixture_run_stopped");
  } finally {
    __setIngestFaultHookForTest(null);
    __setPostgresAdmissionLockedPhaseHookForTest(null);
    await closeServer(server);
    if (databaseUrl) {
      await closePostgresStorage();
    }
  }
}

test("SQLite ingest HTTP 503 observes the requesting run, request and instance", async (t) => {
  await assertMutationObservation(t);
});

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated";
test("PostgreSQL ingest HTTP 503 observes the requesting run, request and instance", { skip: POSTGRES_SKIP }, async (t) => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_test_ingest_event_identity_${process.pid}`,
    },
    async (databaseUrl) => assertMutationObservation(t, databaseUrl)
  );
});
