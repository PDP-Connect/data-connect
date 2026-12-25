// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Authority Slice A — kind-neutral run_history writer.
//
// Proves: a run_history row is created at run.started and finalized at
// the terminal event for every run kind (scheduled/manual/browser/
// cancelled); the write is idempotent under retried/duplicate started
// and terminal emissions; a terminal event arriving with no prior
// started row still lands (fallback insert); and scheduler-only readers
// (listRunHistory) stay scoped to scheduler_managed rows so a non-
// scheduler run does not silently start influencing scheduler cadence.
//
// See openspec/changes/generalize-run-history-write-authority and
// terminal-read-architecture-fable-0730.md §7.

import assert from "node:assert/strict";
import test from "node:test";
import { emitSpineEvent } from "../lib/spine.ts";
import { boundConnectorErrorCode, boundConnectorErrorMessage } from "../runtime/connector-gap-bounding.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { createSqliteSchedulerStore } from "../server/stores/scheduler-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

interface RunHistoryTestRow {
  readonly attempt: number;
  readonly completed_at: string | null;
  readonly connector_error_json: string | null;
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly facts_json: string | null;
  readonly failure_reason: string | null;
  readonly run_id: string;
  readonly scheduler_managed: 0 | 1;
  readonly started_at: string;
  readonly status: string;
  readonly terminal_reason: string | null;
  readonly trigger_kind: string | null;
}

function readRunHistoryRow(runId: string): RunHistoryTestRow | undefined {
  return getDb().prepare("SELECT * FROM run_history WHERE run_id = ?").get(runId) as RunHistoryTestRow | undefined;
}

function countRunHistoryRows(runId: string): number {
  const row = getDb().prepare("SELECT COUNT(*) AS n FROM run_history WHERE run_id = ?").get(runId) as {
    n: number;
  };
  return row.n;
}

const CONNECTOR_ID = "test_connector";

function startedEvent(runId: string, connectorInstanceId: string, triggerKind?: string) {
  return {
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: {
      boot_epoch: "boot-authority-slice-a",
      connection_id: connectorInstanceId,
      connector_instance_id: connectorInstanceId,
      seq: 1,
      source: { id: CONNECTOR_ID, kind: "connector" },
      ...(triggerKind ? { trigger_kind: triggerKind } : {}),
    },
    event_id: `evt_${runId}_started`,
    event_type: "run.started",
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status: "started",
  };
}

function terminalEvent(
  runId: string,
  connectorInstanceId: string,
  eventType: "run.abandoned" | "run.browser_surface_failed" | "run.cancelled" | "run.completed" | "run.failed",
  status: string
) {
  return {
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: {
      connection_id: connectorInstanceId,
      connector_instance_id: connectorInstanceId,
      records_emitted: 3,
      source: { id: CONNECTOR_ID, kind: "connector" },
    },
    event_id: `evt_${runId}_terminal`,
    event_type: eventType,
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status,
  };
}

test("run.started creates a running row; every canonical terminal event finalizes it", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-kinds-");
  initDb(dbPath);
  try {
    const cases = [
      {
        eventType: "run.completed" as const,
        runId: "run_scheduled_case",
        status: "succeeded",
        triggerKind: "scheduled",
      },
      { eventType: "run.completed" as const, runId: "run_manual_case", status: "succeeded", triggerKind: "manual" },
      { eventType: "run.completed" as const, runId: "run_browser_case", status: "succeeded", triggerKind: "webhook" },
      { eventType: "run.cancelled" as const, runId: "run_cancelled_case", status: "cancelled", triggerKind: "manual" },
      { eventType: "run.abandoned" as const, runId: "run_abandoned_case", status: "abandoned", triggerKind: "manual" },
    ];

    for (const testCase of cases) {
      const connectorInstanceId = `cin_${testCase.runId}`;
      // biome-ignore lint/performance/noAwaitInLoops: each case independently proves the started->finalized transition.
      await emitSpineEvent(startedEvent(testCase.runId, connectorInstanceId, testCase.triggerKind));
      const startedRow = readRunHistoryRow(testCase.runId);
      assert.ok(startedRow, `${testCase.runId}: run.started must create a run_history row`);
      assert.equal(startedRow?.status, "running", `${testCase.runId}: started row is status=running`);
      assert.equal(startedRow?.completed_at, null, `${testCase.runId}: started row has no completed_at yet`);
      assert.equal(startedRow?.trigger_kind, testCase.triggerKind, `${testCase.runId}: trigger_kind carried through`);
      assert.equal(startedRow?.scheduler_managed, 0, `${testCase.runId}: spine-hook row is not scheduler_managed`);

      await emitSpineEvent(terminalEvent(testCase.runId, connectorInstanceId, testCase.eventType, testCase.status));
      const finalRow = readRunHistoryRow(testCase.runId);
      assert.equal(finalRow?.status, testCase.status, `${testCase.runId}: finalized to the terminal status`);
      assert.ok(finalRow?.completed_at, `${testCase.runId}: finalized row has completed_at`);
      assert.equal(countRunHistoryRows(testCase.runId), 1, `${testCase.runId}: exactly one row for the run_id`);
    }
  } finally {
    closeDb();
  }
});

test("a terminal-only browser-surface failure is durable with its bounded nested facts", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-browser-surface-terminal-");
  initDb(dbPath);
  try {
    const runId = "run_browser_surface_terminal_only";
    const connectorInstanceId = "cin_browser_surface_terminal_only";
    // Browser acquisition fails before connector execution, so this is the
    // canonical terminal event and intentionally has no run.started row.
    await emitSpineEvent({
      ...terminalEvent(runId, connectorInstanceId, "run.browser_surface_failed", "surface_failed"),
      data: {
        browser_surface: {
          browser_surface_lease_id: "lease_terminal_only",
          browser_surface_profile_key: `${CONNECTOR_ID}:${connectorInstanceId}`,
          browser_surface_status: "surface_failed",
          browser_surface_wait_reason: "surface_unhealthy",
        },
        connection_id: connectorInstanceId,
        connector_instance_id: connectorInstanceId,
        source: { id: CONNECTOR_ID, kind: "connector" },
      },
    });

    const row = readRunHistoryRow(runId);
    assert.equal(row?.status, "surface_failed", "the pre-launch terminal event must not be dropped or normalized away");
    assert.deepEqual(JSON.parse(row?.facts_json ?? "{}"), {
      browser_surface_lease_id: "lease_terminal_only",
      browser_surface_profile_key: `${CONNECTOR_ID}:${connectorInstanceId}`,
      browser_surface_status: "surface_failed",
      browser_surface_wait_reason: "surface_unhealthy",
    });
    assert.equal(countRunHistoryRows(runId), 1, "terminal fallback creates exactly one fenced row");
  } finally {
    closeDb();
  }
});

// Regression for run_1786242751717 (live UAT, 2026-08-08): a run the RUNTIME
// failed stored terminal_reason=connector_protocol_violation with
// connector_error_json EMPTY. The connector had reported DONE with no error of
// its own, so there were no `connector_error_*` fields to reassemble and the
// column was written NULL — while the runtime's precise explanation
// ("Connector detail coverage incomplete: ...") sat on the terminal spine event
// as `failure_message` and reached nothing the owner could see. A terminal
// failure must never be stored without its reason.
test("a runtime-authored terminal failure stores its failure_message as the connector error", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-runtime-failure-message-");
  initDb(dbPath);
  try {
    const runId = "run_runtime_authored_failure";
    const connectorInstanceId = "cin_runtime_authored_failure";
    const failureMessage = "Connector detail coverage incomplete: state_stream=holdings stream=valuations";
    await emitSpineEvent(startedEvent(runId, connectorInstanceId));
    await emitSpineEvent({
      ...terminalEvent(runId, connectorInstanceId, "run.failed", "failed"),
      data: {
        connection_id: connectorInstanceId,
        connector_instance_id: connectorInstanceId,
        // The live shape: runtime-authored explanation, and NO connector_error_*
        // field anywhere because the connector itself reported no error.
        failure_message: failureMessage,
        failure_origin: "runtime",
        reason: "connector_protocol_violation",
        records_emitted: 5,
        source: { id: CONNECTOR_ID, kind: "connector" },
      },
    });

    const row = readRunHistoryRow(runId);
    assert.equal(row?.status, "failed");
    assert.equal(row?.terminal_reason, "connector_protocol_violation");
    // The product read model surfaces `failure_reason`; it must carry the
    // runtime's terminal explanation, not stay null.
    assert.equal(row?.failure_reason, failureMessage);
    assert.ok(row?.connector_error_json, "a terminal failure must not be stored with an empty error");
    assert.deepEqual(JSON.parse(row?.connector_error_json ?? "null"), {
      code: null,
      message: failureMessage,
      origin: "runtime",
      retryable: null,
    });
  } finally {
    closeDb();
  }
});

// failure_message/failure_origin are failure semantics. A succeeded terminal
// event that carries them (a stale or misrouted payload) must not leave a
// failure reason or runtime error on a succeeded row, whether the row was
// finalized from running or inserted by the missing-start fallback.
const RUNTIME_FAILURE_DATA = {
  failure_message: "stale runtime failure",
  failure_origin: "runtime",
  reason: "connector_protocol_violation",
  runtime_failure: { code: "runtime_code", retryable: true },
};

function runtimeFailurePayload(runId: string, connectorInstanceId: string, eventType: "run.completed" | "run.failed") {
  const status = eventType === "run.completed" ? "succeeded" : "failed";
  const base = terminalEvent(runId, connectorInstanceId, eventType, status);
  return { ...base, data: { ...base.data, ...RUNTIME_FAILURE_DATA } };
}

// run.progress_reported and run.batch_ingested merge into a running row only.
// The status='running' fence must make them no-ops once the terminal event has
// finalized the row, so a late in-flight event never rewrites final facts.
function inFlightEvent(
  runId: string,
  connectorInstanceId: string,
  eventType: "run.batch_ingested" | "run.progress_reported",
  suffix: string,
  data: Record<string, unknown>
) {
  return {
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: {
      connection_id: connectorInstanceId,
      connector_instance_id: connectorInstanceId,
      source: { id: CONNECTOR_ID, kind: "connector" },
      ...data,
    },
    event_id: `evt_${runId}_${suffix}`,
    event_type: eventType,
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status: eventType === "run.batch_ingested" ? "succeeded" : "in_progress",
  };
}

interface MergeFenceRow {
  readonly facts: Record<string, unknown>;
  readonly recordsEmitted: number;
  readonly status: string;
}

async function assertInFlightMergeFence(readRow: (runId: string) => Promise<MergeFenceRow | undefined>) {
  const runId = "run_merge_fence";
  const cin = "cin_merge_fence";
  await emitSpineEvent(startedEvent(runId, cin));
  await emitSpineEvent(
    inFlightEvent(runId, cin, "run.progress_reported", "p1", { collection_rate: { per_minute: 4 } })
  );
  await emitSpineEvent(inFlightEvent(runId, cin, "run.batch_ingested", "b1", { records_emitted: 5 }));
  const running = await readRow(runId);
  assert.equal(running?.status, "running");
  assert.equal(running?.recordsEmitted, 5, "a batch merges records_emitted while running");
  assert.deepEqual(running?.facts, { collection_rate: { per_minute: 4 }, records_emitted: 5 });

  await emitSpineEvent({
    ...terminalEvent(runId, cin, "run.completed", "succeeded"),
    data: {
      connection_id: cin,
      connector_instance_id: cin,
      records_emitted: 7,
      source: { id: CONNECTOR_ID, kind: "connector" },
    },
  });
  const finalized = await readRow(runId);
  assert.equal(finalized?.status, "succeeded");
  assert.equal(finalized?.recordsEmitted, 7);
  assert.deepEqual(finalized?.facts, { records_emitted: 7 });

  await emitSpineEvent(
    inFlightEvent(runId, cin, "run.progress_reported", "p2", { collection_rate: { per_minute: 9 } })
  );
  await emitSpineEvent(inFlightEvent(runId, cin, "run.batch_ingested", "b2", { records_emitted: 99 }));
  assert.deepEqual(await readRow(runId), finalized, "late progress and batch events do not change a finalized row");
}

// A non-finite terminal records_emitted is stored as 0, the same as an absent
// one, on both the running-row finalize and the missing-start insert.
async function assertNonFiniteTerminalRecordsEmitted(readRow: (runId: string) => Promise<MergeFenceRow | undefined>) {
  const cases = [
    { recordsEmitted: Number.NaN, runId: "run_nan_running", started: true },
    { recordsEmitted: Number.POSITIVE_INFINITY, runId: "run_inf_running", started: true },
    { recordsEmitted: Number.NaN, runId: "run_nan_insert", started: false },
    { recordsEmitted: Number.POSITIVE_INFINITY, runId: "run_inf_insert", started: false },
  ];
  for (const testCase of cases) {
    const cin = `cin_${testCase.runId}`;
    if (testCase.started) {
      // biome-ignore lint/performance/noAwaitInLoops: each case proves one write path in order.
      await emitSpineEvent(startedEvent(testCase.runId, cin));
    }
    const base = terminalEvent(testCase.runId, cin, "run.failed", "failed");
    await emitSpineEvent({ ...base, data: { ...base.data, records_emitted: testCase.recordsEmitted } });
    const row = await readRow(testCase.runId);
    assert.equal(row?.status, "failed", testCase.runId);
    assert.equal(row?.recordsEmitted, 0, testCase.runId);
  }
}

function readSqliteMergeFenceRow(runId: string): Promise<MergeFenceRow | undefined> {
  const row = getDb()
    .prepare("SELECT status, records_emitted, facts_json FROM run_history WHERE run_id = ?")
    .get(runId) as { facts_json: string | null; records_emitted: number; status: string } | undefined;
  return Promise.resolve(
    row && {
      facts: JSON.parse(row.facts_json ?? "{}") as Record<string, unknown>,
      recordsEmitted: row.records_emitted,
      status: row.status,
    }
  );
}

interface PostgresMergeFenceRow {
  readonly facts_json: Record<string, unknown> | null;
  readonly records_emitted: number | string;
  readonly status: string;
}

async function readPostgresMergeFenceRow(runId: string): Promise<MergeFenceRow | undefined> {
  const row = (
    await postgresQuery<PostgresMergeFenceRow>(
      "SELECT status, records_emitted, facts_json FROM run_history WHERE run_id = $1",
      [runId]
    )
  ).rows[0];
  return row && { facts: row.facts_json ?? {}, recordsEmitted: Number(row.records_emitted), status: row.status };
}

async function withPostgresRunHistory(body: () => Promise<void>) {
  assert.ok(POSTGRES_URL, "Postgres URL is configured when this test runs");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await body();
  } finally {
    await postgresQuery("DELETE FROM spine_events WHERE actor_id = $1", [CONNECTOR_ID]).catch(() => undefined);
    await postgresQuery("DELETE FROM run_history WHERE connector_id = $1", [CONNECTOR_ID]).catch(() => undefined);
    await closePostgresStorage();
  }
}

test("SQLite: progress and batch events merge while running and are fenced off after finalize", async () => {
  initDb(makeTemporaryDbPath("pdpp-run-history-writer-merge-fence-"));
  try {
    await assertInFlightMergeFence(readSqliteMergeFenceRow);
  } finally {
    closeDb();
  }
});

test("PostgreSQL: progress and batch events merge while running and are fenced off after finalize", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgresRunHistory(() => assertInFlightMergeFence(readPostgresMergeFenceRow));
});

test("SQLite: a NaN or Infinity terminal records_emitted is stored as 0", async () => {
  initDb(makeTemporaryDbPath("pdpp-run-history-writer-nonfinite-records-"));
  try {
    await assertNonFiniteTerminalRecordsEmitted(readSqliteMergeFenceRow);
  } finally {
    closeDb();
  }
});

test("PostgreSQL: a NaN or Infinity terminal records_emitted is stored as 0", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgresRunHistory(() => assertNonFiniteTerminalRecordsEmitted(readPostgresMergeFenceRow));
});

test("SQLite: a succeeded terminal event stores no runtime failure fields (running row and missing-start insert)", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-succeeded-gate-");
  initDb(dbPath);
  try {
    await emitSpineEvent(startedEvent("run_ok_running", "cin_ok_running"));
    await emitSpineEvent(runtimeFailurePayload("run_ok_running", "cin_ok_running", "run.completed"));
    await emitSpineEvent(runtimeFailurePayload("run_ok_insert", "cin_ok_insert", "run.completed"));
    for (const runId of ["run_ok_running", "run_ok_insert"]) {
      const row = readRunHistoryRow(runId);
      assert.equal(row?.status, "succeeded", runId);
      assert.equal(row?.failure_reason, null, runId);
      assert.equal(row?.connector_error_json, null, runId);
    }

    // The identical payload as run.failed keeps the exact reason and error.
    await emitSpineEvent(startedEvent("run_bad_running", "cin_bad_running"));
    await emitSpineEvent(runtimeFailurePayload("run_bad_running", "cin_bad_running", "run.failed"));
    await emitSpineEvent(runtimeFailurePayload("run_bad_insert", "cin_bad_insert", "run.failed"));
    for (const runId of ["run_bad_running", "run_bad_insert"]) {
      const row = readRunHistoryRow(runId);
      assert.equal(row?.status, "failed", runId);
      assert.equal(row?.failure_reason, "stale runtime failure", runId);
      assert.equal(row?.terminal_reason, "connector_protocol_violation", runId);
      assert.deepEqual(
        JSON.parse(row?.connector_error_json ?? "null"),
        { code: "runtime_code", message: "stale runtime failure", origin: "runtime", retryable: true },
        runId
      );
    }
  } finally {
    closeDb();
  }
});

test("PostgreSQL: a succeeded terminal event stores no runtime failure fields (running row and missing-start insert)", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(POSTGRES_URL, "Postgres URL is configured when this test runs");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await emitSpineEvent(startedEvent("run_pg_ok_running", "cin_pg_ok_running"));
    await emitSpineEvent(runtimeFailurePayload("run_pg_ok_running", "cin_pg_ok_running", "run.completed"));
    await emitSpineEvent(runtimeFailurePayload("run_pg_ok_insert", "cin_pg_ok_insert", "run.completed"));
    await emitSpineEvent(startedEvent("run_pg_bad_running", "cin_pg_bad_running"));
    await emitSpineEvent(runtimeFailurePayload("run_pg_bad_running", "cin_pg_bad_running", "run.failed"));
    await emitSpineEvent(runtimeFailurePayload("run_pg_bad_insert", "cin_pg_bad_insert", "run.failed"));
    const read = async (runId: string) =>
      (
        await postgresQuery<{ connector_error_json: unknown; failure_reason: string | null; status: string }>(
          "SELECT status, failure_reason, connector_error_json FROM run_history WHERE run_id = $1",
          [runId]
        )
      ).rows[0];
    const okIds = ["run_pg_ok_running", "run_pg_ok_insert"];
    const okRows = await Promise.all(okIds.map(read));
    for (const [i, runId] of okIds.entries()) {
      const row = okRows[i];
      assert.equal(row?.status, "succeeded", runId);
      assert.equal(row?.failure_reason, null, runId);
      assert.equal(row?.connector_error_json, null, runId);
    }
    const badIds = ["run_pg_bad_running", "run_pg_bad_insert"];
    const badRows = await Promise.all(badIds.map(read));
    for (const [i, runId] of badIds.entries()) {
      const row = badRows[i];
      assert.equal(row?.status, "failed", runId);
      assert.equal(row?.failure_reason, "stale runtime failure", runId);
      assert.deepEqual(
        typeof row?.connector_error_json === "string"
          ? JSON.parse(row.connector_error_json)
          : row?.connector_error_json,
        { code: "runtime_code", message: "stale runtime failure", origin: "runtime", retryable: true },
        runId
      );
    }
  } finally {
    await postgresQuery("DELETE FROM spine_events WHERE actor_id = $1", [CONNECTOR_ID]).catch(() => undefined);
    await postgresQuery("DELETE FROM run_history WHERE connector_id = $1", [CONNECTOR_ID]).catch(() => undefined);
    await closePostgresStorage();
  }
});

// The connector's own DONE.error stays authoritative when it exists: the
// runtime-authored fallback must not overwrite a more specific,
// connector-reported explanation.
test("only the claims that ask for the person are retained in the connector error", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-display-claim-");
  initDb(dbPath);
  try {
    const base = { code: null, message: "Synthetic source asked for replacement details.", retryable: false };
    let oldShape: string | null | undefined;
    for (const [name, hint, kept] of [
      ["absent", undefined, null],
      ["bare", "refresh_credentials", "refresh_credentials"],
      ["object", { action: "refresh_credentials" }, "refresh_credentials"],
      ["step", "manual_action_required", "manual_action_required"],
      ["other", "retry_by_runtime", null],
      ["unknown", "made_up", null],
    ] as const) {
      const runId = "run_display_claim_" + name, connectorInstanceId = "cin_display_claim_" + name;
      await emitSpineEvent(startedEvent(runId, connectorInstanceId));
      await emitSpineEvent({
        ...terminalEvent(runId, connectorInstanceId, "run.failed", "failed"),
        data: {
          connection_id: connectorInstanceId,
          connector_instance_id: connectorInstanceId,
          connector_error_message: base.message,
          connector_error_retryable: base.retryable,
          ...(hint === undefined ? {} : { connector_error_recovery_hint: hint }),
          reason: "connector_reported_failed",
          source: { id: CONNECTOR_ID, kind: "connector" },
        },
      });
      const stored = readRunHistoryRow(runId)?.connector_error_json;
      assert.deepEqual(JSON.parse(stored ?? "null"), kept ? { ...base, recovery_hint: kept } : base);
      if (name === "absent") oldShape = stored;
      else if (!kept) assert.equal(stored, oldShape, "unsupported claims do not change the stored bytes");
    }
  } finally {
    closeDb();
  }
});


test("a connector-reported terminal error is preserved verbatim over the runtime fallback", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-connector-error-wins-");
  initDb(dbPath);
  try {
    const runId = "run_connector_error_wins";
    const connectorInstanceId = "cin_connector_error_wins";
    await emitSpineEvent(startedEvent(runId, connectorInstanceId));
    await emitSpineEvent({
      ...terminalEvent(runId, connectorInstanceId, "run.failed", "failed"),
      data: {
        connection_id: connectorInstanceId,
        connector_error_code: "session_failed",
        connector_error_message: "otp_not_provided",
        connector_error_retryable: false,
        connector_instance_id: connectorInstanceId,
        failure_message: "a less specific runtime line",
        failure_origin: "runtime",
        reason: "connector_reported_failed",
        source: { id: CONNECTOR_ID, kind: "connector" },
      },
    });

    assert.deepEqual(JSON.parse(readRunHistoryRow(runId)?.connector_error_json ?? "null"), {
      code: "session_failed",
      message: "otp_not_provided",
      retryable: false,
    });
  } finally {
    closeDb();
  }
});

// Regression for the apple_contacts UAT failure (2026-08-09): the free-form
// `connector_error_message` field is redacted (stderr-redact.ts's
// long-opaque-token rule, meant for generated secrets, previously also
// destroyed a connector's own long snake_case error-class identifier — a
// REJECTED fix attempt tried exempting pure-lowercase-underscore text from
// that redaction, which a security review correctly rejected: shape alone
// cannot prove absence of a secret). The actual fix routes a stable
// diagnostic class through `error.code` — a SEPARATE, typed, validated
// channel that is never redacted (see `boundConnectorErrorCode`) precisely
// because it is constrained to a strict charset a real secret cannot take.
// These tests exercise that channel through the real production path:
// `boundConnectorErrorCode`/`boundConnectorErrorMessage` (what
// `buildTerminalConnectorFields` in runtime/index.ts calls) feeding into
// the same writer the tests above exercise.

test("a well-formed connector error code survives end to end while the message stays fully redacted", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-typed-code-survives-");
  initDb(dbPath);
  try {
    const runId = "run_apple_contacts_typed_code_survives";
    const connectorInstanceId = "cin_apple_contacts_typed_code_survives";
    const rawCode = "carddav_request_failed";
    const secret = ["sk", "live", "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"].join("_"); // runtime-constructed so secret scanners don't flag the synthetic fixture
    const rawMessage = `status=401, token=${secret}`;
    const boundedCode = boundConnectorErrorCode(rawCode);
    const boundedMessage = boundConnectorErrorMessage(rawMessage);
    assert.equal(boundedCode, rawCode, "a well-formed code must survive validation unchanged");
    assert.ok(!boundedMessage?.includes(secret), "the message-channel secret must still be redacted");

    await emitSpineEvent(startedEvent(runId, connectorInstanceId));
    await emitSpineEvent({
      ...terminalEvent(runId, connectorInstanceId, "run.failed", "failed"),
      data: {
        connection_id: connectorInstanceId,
        connector_error_code: boundedCode,
        connector_error_message: boundedMessage,
        connector_error_retryable: true,
        connector_instance_id: connectorInstanceId,
        reason: "connector_reported_failed",
        source: { id: CONNECTOR_ID, kind: "connector" },
      },
    });

    const stored = JSON.parse(readRunHistoryRow(runId)?.connector_error_json ?? "null");
    assert.equal(stored.code, "carddav_request_failed", "the typed code must survive verbatim");
    assert.ok(!stored.message.includes(secret), "the credential in the adjacent message must not leak");
    assert.ok(stored.message.includes("[REDACTED]"), "the message must show redaction happened, not silently vanish");
    assert.equal(stored.retryable, true);
  } finally {
    closeDb();
  }
});

test("boundConnectorErrorCode fails closed on a malformed/secret-shaped code (the actual runtime gate)", () => {
  // This is the real gate: runtime/index.ts's buildTerminalConnectorFields
  // calls boundConnectorErrorCode BEFORE constructing the spine event's
  // `data` — a malformed code never reaches `data.connector_error_code`,
  // so it can never reach run_history in any form. (The writer test below
  // proves the OTHER half: the writer itself trusts whatever `code` is
  // already present in `data`, exactly like it trusts `message` is
  // already-bounded text — it is not a second validation layer.)
  const secretShapedCode = "sk_LIVE_AbCdEfGhIjKlMnOpQrStUvWxYz012345"; // mixed case: a real secret's shape
  assert.equal(boundConnectorErrorCode(secretShapedCode), null);
});

test("a malformed connector error code omitted upstream never reaches connector_error_json", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-malformed-code-omitted-");
  initDb(dbPath);
  try {
    const runId = "run_malformed_code_omitted_upstream";
    const connectorInstanceId = "cin_malformed_code_omitted_upstream";
    const secretShapedCode = "sk_LIVE_AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    // Mirrors buildTerminalConnectorFields's real gate exactly: only set
    // connector_error_code on the terminal data when boundConnectorErrorCode
    // returns non-null. A malformed code is OMITTED, not passed through as
    // null-in-the-object — matching what the production code path does.
    const boundedCode = boundConnectorErrorCode(secretShapedCode);
    assert.equal(boundedCode, null, "sanity: this fixture must actually be invalid");

    await emitSpineEvent(startedEvent(runId, connectorInstanceId));
    await emitSpineEvent({
      ...terminalEvent(runId, connectorInstanceId, "run.failed", "failed"),
      data: {
        connection_id: connectorInstanceId,
        ...(boundedCode ? { connector_error_code: boundedCode } : {}),
        connector_error_message: "a normal failure message",
        connector_error_retryable: false,
        connector_instance_id: connectorInstanceId,
        reason: "connector_reported_failed",
        source: { id: CONNECTOR_ID, kind: "connector" },
      },
    });

    const stored = JSON.parse(readRunHistoryRow(runId)?.connector_error_json ?? "null");
    assert.equal(stored.code, null, "no code reached the stored row");
    assert.ok(!JSON.stringify(stored).includes(secretShapedCode), "the raw invalid code text must not leak anywhere");
    // The (redacted-as-normal) message still carries the failure explanation
    // — omitting an invalid code does not blank the whole diagnostic.
    assert.equal(stored.message, "a normal failure message");
  } finally {
    closeDb();
  }
});

test("retried run.started is idempotent (no duplicate row, no error)", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-retry-started-");
  initDb(dbPath);
  try {
    const runId = "run_retry_started";
    const connectorInstanceId = "cin_retry_started";
    await emitSpineEvent(startedEvent(runId, connectorInstanceId));
    const firstRow = readRunHistoryRow(runId);
    assert.ok(firstRow, "first run.started creates the row");

    // A retried emission of the identical run.started (same run_id) must
    // not throw and must not create a second row.
    await emitSpineEvent({ ...startedEvent(runId, connectorInstanceId), event_id: "evt_retry_started_dup" });
    assert.equal(countRunHistoryRows(runId), 1, "retried run.started stays a no-op");
    const secondRow = readRunHistoryRow(runId);
    assert.equal(secondRow?.started_at, firstRow?.started_at, "the original started_at is preserved");
  } finally {
    closeDb();
  }
});

test("retried terminal event is idempotent (finalize no-ops once already terminal)", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-retry-terminal-");
  initDb(dbPath);
  try {
    const runId = "run_retry_terminal";
    const connectorInstanceId = "cin_retry_terminal";
    await emitSpineEvent(startedEvent(runId, connectorInstanceId));
    await emitSpineEvent(terminalEvent(runId, connectorInstanceId, "run.completed", "succeeded"));
    const firstFinal = readRunHistoryRow(runId);
    assert.equal(firstFinal?.status, "succeeded");

    // A duplicate terminal emission (retry/at-least-once delivery) must not
    // resurrect the row to 'running' or create a second row — the UPDATE
    // targets `status = 'running'` only, so this is a no-op once terminal.
    await emitSpineEvent({
      ...terminalEvent(runId, connectorInstanceId, "run.failed", "failed"),
      event_id: "evt_retry_terminal_dup",
    });
    const afterRetry = readRunHistoryRow(runId);
    assert.equal(afterRetry?.status, "succeeded", "first terminal status wins; retry does not flip it");
    assert.equal(countRunHistoryRows(runId), 1, "still exactly one row");
  } finally {
    closeDb();
  }
});

test("a terminal event with no prior started row still lands (fallback insert covers a lost/raced run.started)", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-terminal-only-");
  initDb(dbPath);
  try {
    const runId = "run_terminal_only";
    const connectorInstanceId = "cin_terminal_only";
    // No run.started emitted at all — simulates a lost/raced started write.
    await emitSpineEvent(terminalEvent(runId, connectorInstanceId, "run.completed", "succeeded"));
    const row = readRunHistoryRow(runId);
    assert.ok(row, "the terminal-only fallback insert still creates a row");
    assert.equal(row?.status, "succeeded");
    assert.equal(countRunHistoryRows(runId), 1);
  } finally {
    closeDb();
  }
});

test("scheduler.appendRunHistory upserts scheduler-only enrichment onto the spine-hook row instead of creating a duplicate", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-scheduler-merge-");
  initDb(dbPath);
  try {
    const runId = "run_scheduler_merge";
    const connectorInstanceId = "cin_scheduler_merge";
    await emitSpineEvent(startedEvent(runId, connectorInstanceId, "scheduled"));
    await emitSpineEvent(terminalEvent(runId, connectorInstanceId, "run.completed", "succeeded"));
    assert.equal(countRunHistoryRows(runId), 1, "spine hook alone produced exactly one row");
    const beforeMerge = readRunHistoryRow(runId);
    assert.equal(beforeMerge?.scheduler_managed, 0, "not yet scheduler_managed before the scheduler's own append");

    const store = createSqliteSchedulerStore();
    await store.appendRunHistory({
      attempt: 2,
      checkpointSummary: { streams: 3 },
      completedAt: "2026-04-29T04:00:00.000Z",
      connectorError: null,
      connectorId: CONNECTOR_ID,
      connectorInstanceId,
      knownGaps: [],
      recordsEmitted: 3,
      runId,
      source: { id: CONNECTOR_ID, kind: "connector" },
      startedAt: "2026-04-29T03:59:00.000Z",
      status: "succeeded",
    });

    assert.equal(countRunHistoryRows(runId), 1, "scheduler append merges into the existing row, no duplicate");
    const merged = readRunHistoryRow(runId);
    assert.equal(merged?.scheduler_managed, 1, "scheduler's own write marks the row scheduler_managed");
    assert.equal(merged?.attempt, 2, "scheduler enrichment (attempt) is applied");
  } finally {
    closeDb();
  }
});

for (const order of ["scheduler first", "runtime first"] as const) {
  test("scheduler failure classification wins when " + order, async () => {
    const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-failure-order-");
    initDb(dbPath);
    try {
      const runId = "run_failure_order";
      const connectorInstanceId = "cin_failure_order";
      const failureReason = "The scheduler timed out while waiting for completion.";
      const connectorError = { code: "scheduler_timeout", message: failureReason, retryable: true };
      const runtimeMessage = "The runtime reported a different terminal failure.";
      const store = createSqliteSchedulerStore();
      await emitSpineEvent(startedEvent(runId, connectorInstanceId, "scheduled"));

      const schedulerFailed = () => {
        const entry = {
          attempt: 2,
          checkpointSummary: { streams: 0 },
          completedAt: "2026-04-29T04:00:00.000Z",
          connectorError,
          connectorId: CONNECTOR_ID,
          connectorInstanceId,
          failureReason,
          knownGaps: [],
          recordsEmitted: 0,
          runId,
          source: { id: CONNECTOR_ID, kind: "connector" as const },
          startedAt: "2026-04-29T03:59:00.000Z",
          status: "failed" as const,
        };
        return store.appendRunHistory(entry);
      };
      const runtimeFailed = () => {
        const event = terminalEvent(runId, connectorInstanceId, "run.failed", "failed");
        return emitSpineEvent({
          ...event,
          data: { ...event.data, failure_origin: "runtime", failure_message: runtimeMessage },
        });
      };

      if (order === "scheduler first") {
        await schedulerFailed();
        assert.equal(readRunHistoryRow(runId)?.failure_reason, failureReason);
        await runtimeFailed();
      } else {
        await runtimeFailed();
        assert.equal(readRunHistoryRow(runId)?.failure_reason, runtimeMessage);
        await schedulerFailed();
      }

      assert.equal(countRunHistoryRows(runId), 1);
      const row = readRunHistoryRow(runId);
      assert.equal(row?.status, "failed");
      assert.equal(row?.scheduler_managed, 1);
      assert.equal(row?.failure_reason, failureReason);
      assert.deepEqual(JSON.parse(row?.connector_error_json ?? "null"), connectorError);
    } finally {
      closeDb();
    }
  });
}

test("listRunHistory (scheduler cadence hydration) stays scoped to scheduler_managed rows", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-scoped-list-");
  initDb(dbPath);
  try {
    const store = createSqliteSchedulerStore();

    // A manual run driven only by the spine hook (e.g. controller.runNow)
    // — never touches scheduler.appendRunHistory.
    await emitSpineEvent(startedEvent("run_direct_manual", "cin_direct_manual", "manual"));
    await emitSpineEvent(terminalEvent("run_direct_manual", "cin_direct_manual", "run.completed", "succeeded"));

    // A scheduled run that also goes through the scheduler's own append.
    await emitSpineEvent(startedEvent("run_via_scheduler", "cin_via_scheduler", "scheduled"));
    await emitSpineEvent(terminalEvent("run_via_scheduler", "cin_via_scheduler", "run.completed", "succeeded"));
    await store.appendRunHistory({
      attempt: 1,
      checkpointSummary: null,
      completedAt: "2026-04-29T04:00:00.000Z",
      connectorError: null,
      connectorId: CONNECTOR_ID,
      connectorInstanceId: "cin_via_scheduler",
      knownGaps: [],
      recordsEmitted: 3,
      runId: "run_via_scheduler",
      source: { id: CONNECTOR_ID, kind: "connector" },
      startedAt: "2026-04-29T03:59:00.000Z",
      status: "succeeded",
    });

    const history = await store.listRunHistory(500);
    const runIds = history.map((row) => row.runId);
    assert.ok(runIds.includes("run_via_scheduler"), "the scheduler-managed run is visible to listRunHistory");
    assert.ok(
      !runIds.includes("run_direct_manual"),
      "the direct/manual run (never scheduler-managed) stays invisible to listRunHistory"
    );
  } finally {
    closeDb();
  }
});

// Regression coverage for the REVISE gate finding (2026-07-30): a database
// migrated from the legacy scheduler_run_history schema carries over
// completed_at TEXT NOT NULL. The generalized writer's run.started INSERT
// deliberately leaves completed_at unset (the row sits in status='running'
// until the terminal event finalizes it), so on a migrated-but-not-rebuilt
// table that INSERT violates the surviving NOT NULL constraint and every
// run of every kind throws at the moment it starts. This is the majority
// deploy path — every already-running instance has scheduler_run_history,
// not a fresh install. migrateRunHistoryRename / migratePostgresRunHistoryRename
// must rebuild/relax the constraint, not just rename + add columns.

test("SQLite: a run.started write succeeds against a database migrated from legacy scheduler_run_history", async () => {
  const dbPath = makeTemporaryDbPath("pdpp-run-history-writer-legacy-completed-at-");
  initDb(dbPath);
  try {
    const db = getDb();
    // Reproduce the real pre-migration production shape exactly:
    // completed_at TEXT NOT NULL, no trigger_kind/facts_json/scheduler_managed.
    db.exec(`
      DROP TABLE run_history;
      CREATE TABLE scheduler_run_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connector_instance_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        source_json TEXT NOT NULL,
        status TEXT NOT NULL,
        records_emitted INTEGER NOT NULL DEFAULT 0,
        reported_records_emitted INTEGER,
        checkpoint_summary_json TEXT,
        known_gaps_json TEXT NOT NULL DEFAULT '[]',
        connector_error_json TEXT,
        run_id TEXT,
        trace_id TEXT,
        failure_reason TEXT,
        terminal_reason TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        error TEXT,
        attempt INTEGER NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO scheduler_run_history(connector_instance_id, connector_id, source_json, status, records_emitted, known_gaps_json, run_id, started_at, completed_at, attempt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      "cin_legacy_history",
      CONNECTOR_ID,
      "{}",
      "succeeded",
      1,
      "[]",
      "run_legacy_history",
      "2026-04-29T03:00:00.000Z",
      "2026-04-29T03:00:01.000Z",
      1
    );
    closeDb();

    // Re-open: this drives migrateRunHistoryRename against the legacy table.
    initDb(dbPath);

    const notNullBefore = getDb()
      .prepare("SELECT \"notnull\" FROM pragma_table_info('run_history') WHERE name = 'completed_at'")
      .get() as { notnull: number };
    assert.equal(notNullBefore.notnull, 0, "completed_at is nullable on the migrated table");

    // The exact failure mode the gate reproduced: a run.started INSERT
    // (completed_at unset) against the migrated table.
    const runId = "run_after_legacy_migration";
    const connectorInstanceId = "cin_after_legacy_migration";
    const event = await emitSpineEvent(startedEvent(runId, connectorInstanceId, "scheduled"));
    assert.ok(event, "run.started succeeds against the migrated-from-legacy table");

    const row = readRunHistoryRow(runId);
    assert.equal(row?.status, "running");
    assert.equal(row?.completed_at, null, "the started row's completed_at is NULL, not a fabricated value");

    // The pre-existing legacy row survives the rebuild with its own
    // (real, non-null) completed_at intact.
    const legacyRow = readRunHistoryRow("run_legacy_history");
    assert.equal(legacyRow?.completed_at, "2026-04-29T03:00:01.000Z", "pre-existing legacy row data is preserved");
    assert.equal(legacyRow?.scheduler_managed, 1, "pre-existing legacy row is marked scheduler_managed");

    await emitSpineEvent(terminalEvent(runId, connectorInstanceId, "run.completed", "succeeded"));
    const finalRow = readRunHistoryRow(runId);
    assert.equal(finalRow?.status, "succeeded");
    assert.ok(finalRow?.completed_at, "the terminal write finalizes completed_at");
  } finally {
    closeDb();
  }
});

test("PostgreSQL: a run.started write succeeds against a database migrated from legacy scheduler_run_history", {
  skip: !POSTGRES_URL,
}, async () => {
  assert.ok(POSTGRES_URL, "Postgres URL is configured when this test runs");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await postgresQuery("DROP TABLE IF EXISTS run_history CASCADE");
    await postgresQuery("DROP TABLE IF EXISTS scheduler_run_history CASCADE");
    // Reproduce the real pre-migration production shape exactly:
    // completed_at TEXT NOT NULL, no trigger_kind/facts_json/scheduler_managed.
    await postgresQuery(`
        CREATE TABLE scheduler_run_history (
          id BIGSERIAL PRIMARY KEY,
          connector_instance_id TEXT NOT NULL,
          connector_id TEXT NOT NULL,
          source_json JSONB NOT NULL,
          status TEXT NOT NULL,
          records_emitted INTEGER NOT NULL DEFAULT 0,
          reported_records_emitted INTEGER,
          checkpoint_summary_json JSONB,
          known_gaps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
          connector_error_json JSONB,
          run_id TEXT,
          trace_id TEXT,
          failure_reason TEXT,
          terminal_reason TEXT,
          started_at TEXT NOT NULL,
          completed_at TEXT NOT NULL,
          error TEXT,
          attempt INTEGER NOT NULL
        )
      `);
    await postgresQuery(
      `INSERT INTO scheduler_run_history(
           connector_instance_id, connector_id, source_json, status, records_emitted,
           known_gaps_json, run_id, started_at, completed_at, attempt
         ) VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb, $7, $8, $9, $10)`,
      [
        "cin_legacy_history_pg",
        CONNECTOR_ID,
        "{}",
        "succeeded",
        1,
        "[]",
        "run_legacy_history_pg",
        "2026-04-29T03:00:00.000Z",
        "2026-04-29T03:00:01.000Z",
        1,
      ]
    );

    // Re-run the schema bootstrap: drives migratePostgresRunHistoryRename
    // against the legacy table (mirrors what happens on server restart
    // against a real deployed database).
    await closePostgresStorage();
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });

    const notNullBefore = await postgresQuery<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'run_history' AND column_name = 'completed_at'`
    );
    assert.equal(notNullBefore.rows[0]?.is_nullable, "YES", "completed_at is nullable on the migrated table");

    // The exact failure mode the gate reproduced: a run.started INSERT
    // (completed_at unset) against the migrated table.
    const runId = "run_after_legacy_migration_pg";
    const connectorInstanceId = "cin_after_legacy_migration_pg";
    const event = await emitSpineEvent(startedEvent(runId, connectorInstanceId, "scheduled"));
    assert.ok(event, "run.started succeeds against the migrated-from-legacy table");

    const startedRow = await postgresQuery<{ completed_at: string | null; status: string }>(
      "SELECT status, completed_at FROM run_history WHERE run_id = $1",
      [runId]
    );
    assert.equal(startedRow.rows[0]?.status, "running");
    assert.equal(startedRow.rows[0]?.completed_at, null, "the started row's completed_at is NULL");

    // The pre-existing legacy row survives with its own data intact.
    const legacyRow = await postgresQuery<{ completed_at: string; scheduler_managed: boolean }>(
      "SELECT completed_at, scheduler_managed FROM run_history WHERE run_id = $1",
      ["run_legacy_history_pg"]
    );
    assert.equal(legacyRow.rows[0]?.completed_at, "2026-04-29T03:00:01.000Z");
    assert.equal(legacyRow.rows[0]?.scheduler_managed, true);

    await emitSpineEvent(terminalEvent(runId, connectorInstanceId, "run.completed", "succeeded"));
    const finalRow = await postgresQuery<{ completed_at: string | null; status: string }>(
      "SELECT status, completed_at FROM run_history WHERE run_id = $1",
      [runId]
    );
    assert.equal(finalRow.rows[0]?.status, "succeeded");
    assert.ok(finalRow.rows[0]?.completed_at, "the terminal write finalizes completed_at");
  } finally {
    // Best-effort cleanup: swallow errors here so a cleanup failure never
    // masks the test's real assertion failure above.
    await postgresQuery("DELETE FROM spine_events WHERE actor_id = $1", [CONNECTOR_ID]).catch(() => undefined);
    await postgresQuery("DELETE FROM run_history WHERE connector_id = $1", [CONNECTOR_ID]).catch(() => undefined);
    await closePostgresStorage();
  }
});
