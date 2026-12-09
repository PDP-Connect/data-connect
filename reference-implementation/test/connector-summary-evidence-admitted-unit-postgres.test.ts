// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A summary repair that already started must not throw its own work away
 * because the pass deadline went by while it waited.
 *
 * On a large instance the record counts of about a dozen sources stayed hours
 * out of date. The server log said each repair was "cancelled by Postgres
 * statement_timeout", and each cancelled repair armed an exponential back-off
 * (1, 2, 4 ... 30 minutes). The cancellations are not slow queries:
 *
 *   - A 3,199-record source was cancelled too. Its whole scan takes
 *     milliseconds.
 *   - The connection's write gate was held for 1-3 seconds at a time, over a
 *     thousand times in twelve hours, by batch ingest and search-index
 *     backfill. A repair page queues behind that gate. When it gets the gate
 *     the pass deadline has gone, so `remainingStatementBudgetMs` reports `0`
 *     and the repair wrapper threw a `PostgresStatementTimeoutError` itself,
 *     before sending Postgres any statement.
 *
 * The same refusal hit the trailing reads after a scan had finished, and the
 * first candidate that `repairCandidates` attempts on purpose after the pass
 * allowance is spent.
 *
 * These tests reproduce that shape against a real Postgres: a holder keeps the
 * connection's write gate past the admission deadline, as a search-index
 * backfill does. They drive the real `reconcileConnectorSummaryEvidence`, with
 * no fake error. Gated on `PDPP_TEST_POSTGRES_URL`; they skip when it is unset.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { withConnectorInstanceWrite } from "../server/connector-instance-write-coordinator.ts";
import {
  __testOnlyReadRepairTimeoutBackoffUntil,
  reconcileConnectorSummaryEvidence,
} from "../server/connector-summary-evidence-engine.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { systemScope } from "../server/person-scope.ts";
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const NOW = "2026-12-05T00:00:00.000Z";

const CONNECTOR_ID = "https://test.pdpp.dev/connectors/admitted-unit";
const INSTANCE_ID = "cin_admitted_unit_pg";
const STREAM_COUNT = 3;
const RECORDS_PER_STREAM = 40;
const TOTAL_RECORDS = STREAM_COUNT * RECORDS_PER_STREAM;
/** Enough one-row pages (1,200) that no single admission, with or without grace, can finish them. */
const LARGE_RECORDS_PER_STREAM = 400;

/** The admission allowance the repair is given. Short, so the gate hold below outlasts it. */
const ADMISSION_MS = 300;
/** How long the stand-in for a search-index backfill keeps the write gate. Longer than the admission. */
const GATE_HOLD_MS = 700;

async function seedConnection(recordsPerStream: number): Promise<void> {
  const streams = Array.from({ length: STREAM_COUNT }, (_, index) => ({
    coverage_strategy: "full_inventory",
    name: `stream_${index + 1}`,
    primary_key: ["id"],
    schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
  }));
  await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES($1, $2::jsonb, $3)", [
    CONNECTOR_ID,
    JSON.stringify({
      capabilities: { public_listing: { tier: "supported" } },
      connector_id: CONNECTOR_ID,
      display_name: "admitted-unit",
      protocol_version: "0.1.0",
      streams,
      version: "1.0.0",
    }),
    NOW,
  ]);
  await postgresQuery(
    `INSERT INTO connector_instances(
       connector_instance_id, owner_subject_id, connector_id, display_name, status,
       source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
     ) VALUES($1, 'owner_local', $2, 'admitted-unit', 'active', 'account', $1, '{}'::jsonb, $3, $3, NULL)`,
    [INSTANCE_ID, CONNECTOR_ID, NOW]
  );
  await postgresQuery(
    `INSERT INTO records(
       connector_id, connector_instance_id, stream, record_key, record_json,
       emitted_at, semantic_time, version, deleted, primary_key_text
     )
     SELECT $1, $2, format('stream_%s', stream_no), format('record_%s_%s', stream_no, record_no),
            '{}'::jsonb, $3, $3, 1, FALSE, format('record_%s_%s', stream_no, record_no)
       FROM generate_series(1, $4) AS streams(stream_no)
       CROSS JOIN generate_series(1, $5) AS records(record_no)`,
    [CONNECTOR_ID, INSTANCE_ID, NOW, STREAM_COUNT, recordsPerStream]
  );
}

async function cleanup(): Promise<void> {
  await postgresQuery("DELETE FROM connector_summary_evidence_repair_chunk WHERE connector_instance_id = $1", [
    INSTANCE_ID,
  ]);
  await postgresQuery("DELETE FROM connector_summary_evidence WHERE connector_instance_id = $1", [INSTANCE_ID]);
  await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [INSTANCE_ID]);
  await postgresQuery("DELETE FROM connector_instances WHERE connector_instance_id = $1", [INSTANCE_ID]);
  await postgresQuery("DELETE FROM connectors WHERE connector_id = $1", [CONNECTOR_ID]);
}

async function setUp(t: import("node:test").TestContext, recordsPerStream = RECORDS_PER_STREAM): Promise<void> {
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
  await cleanup();
  await seedConnection(recordsPerStream);
  t.after(async () => {
    await cleanup();
    await closePostgresStorage();
  });
}

/** Give the repair the per-connection receipt a large source carries: one record per page. */
async function seedOneRowPerPageReceipt(): Promise<void> {
  const revision = await postgresQuery<{ source_revision: string }>(
    "SELECT source_revision::text AS source_revision FROM connector_instances WHERE connector_instance_id = $1",
    [INSTANCE_ID]
  );
  await postgresQuery(
    `INSERT INTO connector_summary_evidence_repair_chunk(
       connector_instance_id, resume_after_id, accumulator_json, source_revision, started_at, updated_at, page_size
     ) VALUES($1, 0, '{}'::jsonb, $2, $3, $3, 1)`,
    [INSTANCE_ID, String(revision.rows[0]?.source_revision ?? "0"), NOW]
  );
}

async function readChunkPrefix(): Promise<number | null> {
  const result = await postgresQuery<{ resume_after_id: string }>(
    "SELECT resume_after_id FROM connector_summary_evidence_repair_chunk WHERE connector_instance_id = $1",
    [INSTANCE_ID]
  );
  const [row] = result.rows;
  return row === undefined ? null : Number(row.resume_after_id);
}

async function minRecordId(): Promise<number> {
  const result = await postgresQuery<{ min_id: string }>(
    "SELECT MIN(id) AS min_id FROM records WHERE connector_instance_id = $1",
    [INSTANCE_ID]
  );
  return Number(result.rows[0]?.min_id ?? 0);
}

async function readEvidence(): Promise<{ dirty: number; state: string; total_records: number } | null> {
  const result = await postgresQuery<{ dirty: number; state: string; total_records: string }>(
    "SELECT dirty, state, total_records FROM connector_summary_evidence WHERE connector_instance_id = $1",
    [INSTANCE_ID]
  );
  const [row] = result.rows;
  return row === undefined
    ? null
    : { dirty: Number(row.dirty), state: String(row.state), total_records: Number(row.total_records) };
}

/**
 * Hold the connection's write gate for `holdMs`, the way a search-index backfill
 * does, and run one bounded admission while it is held. The admission's deadline
 * has gone by when the repair gets the gate.
 */
async function runAdmissionBehindHeldWriteGate() {
  let enteredResolve: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const holder = withConnectorInstanceWrite(
    INSTANCE_ID,
    async () => {
      enteredResolve();
      await sleep(GATE_HOLD_MS);
    },
    undefined,
    { phase: "lexical-backfill", purpose: "other" }
  );
  await entered;
  const startedAt = Date.now();
  const lines: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const result = await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, [INSTANCE_ID], { deadline: startedAt + ADMISSION_MS });
    await holder;
    return { elapsedMs: Date.now() - startedAt, lines, result };
  } finally {
    console.error = originalError;
  }
}

/**
 * FAIL-BEFORE/PASS-AFTER. A small source whose repair waits behind the write
 * gate past its allowance must still publish its count. Before the fix the first
 * statement after the wait was refused, the unit was deferred, a strike and a
 * 60 s back-off were armed, and the row stayed stale.
 */
test("FAIL-BEFORE/PASS-AFTER: a repair that waits behind the write gate past its allowance still publishes", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL not set",
}, async (t) => {
  await setUp(t);

  const { elapsedMs, lines, result } = await runAdmissionBehindHeldWriteGate();

  assert.ok(
    elapsedMs >= GATE_HOLD_MS,
    `the admission must have waited behind the held gate (${GATE_HOLD_MS} ms); it took ${elapsedMs} ms, so the test never reproduced the wait`
  );
  assert.equal(result.failed, 0, "waiting for the gate is not a failed projection");
  assert.deepEqual(
    lines.filter((line) => line.includes("cancelled by") || line.includes("backing off")),
    [],
    "no statement was sent to Postgres and cancelled, so no timeout may be logged or counted as a strike"
  );
  assert.equal(
    __testOnlyReadRepairTimeoutBackoffUntil(INSTANCE_ID),
    undefined,
    "a repair that did no slow database work must not arm a back-off window"
  );
  assert.equal(result.repaired, 1, "the repair must publish in this pass");
  assert.deepEqual(await readEvidence(), { dirty: 0, state: "fresh", total_records: TOTAL_RECORDS });
});

/**
 * FAIL-BEFORE/PASS-AFTER. A large source (one record per page here, the shape
 * the adaptive page size gives a source that has timed out before) whose repair
 * waits behind the write gate must still bank progress. Before the fix the wait
 * used up the allowance and no page was ever sent, so the saved prefix did not
 * move. After the fix the unit banks more than one page and the next pass
 * resumes from there.
 */
test("FAIL-BEFORE/PASS-AFTER: a large source's repair banks more than one page after waiting behind the write gate", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL not set",
}, async (t) => {
  await setUp(t, LARGE_RECORDS_PER_STREAM);
  await seedOneRowPerPageReceipt();

  const { lines, result } = await runAdmissionBehindHeldWriteGate();

  assert.equal(result.failed, 0, "a deferred scan is never a failed projection");
  assert.deepEqual(
    lines.filter((line) => line.includes("backing off")),
    [],
    "banking progress must not arm a back-off"
  );
  const prefix = await readChunkPrefix();
  const firstPageBoundary = await minRecordId();
  assert.ok(
    prefix !== null && prefix > firstPageBoundary,
    `expected the unit to bank more than its first page (first boundary ${firstPageBoundary}); saved prefix ${JSON.stringify(prefix)}`
  );

  // A partial scan never publishes a count folded from a prefix.
  assert.equal(await readEvidence(), null, "a partial scan must not publish a count folded from a prefix");
});

/**
 * FAIL-BEFORE/PASS-AFTER. The extra window to bank pages is for a scan that was
 * admitted with its allowance already spent. A scan admitted with time left,
 * whose first page then overruns the deadline, must not get it: it banks that
 * one page and yields. Before the fix the grant was decided after the first
 * page finished, so a late first page earned a second window.
 *
 * The first page is slowed to 0.45 s with a 300 ms admission. Postgres still
 * allows that page (its own statement bound is the 500 ms floor), so it
 * finishes after the deadline.
 */
test("FAIL-BEFORE/PASS-AFTER: a first page that overruns the deadline does not earn a second window", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL not set",
}, async (t) => {
  await setUp(t, LARGE_RECORDS_PER_STREAM);
  await seedOneRowPerPageReceipt();

  const previousSeconds = process.env.PDPP_TEST_SLOW_CANONICAL_SCAN_SECONDS;
  const previousMinLimit = process.env.PDPP_TEST_SLOW_CANONICAL_SCAN_MIN_LIMIT;
  process.env.PDPP_TEST_SLOW_CANONICAL_SCAN_SECONDS = "0.45";
  process.env.PDPP_TEST_SLOW_CANONICAL_SCAN_MIN_LIMIT = "1";
  t.after(() => {
    if (previousSeconds === undefined) {
      delete process.env.PDPP_TEST_SLOW_CANONICAL_SCAN_SECONDS;
    } else {
      process.env.PDPP_TEST_SLOW_CANONICAL_SCAN_SECONDS = previousSeconds;
    }
    if (previousMinLimit === undefined) {
      delete process.env.PDPP_TEST_SLOW_CANONICAL_SCAN_MIN_LIMIT;
    } else {
      process.env.PDPP_TEST_SLOW_CANONICAL_SCAN_MIN_LIMIT = previousMinLimit;
    }
  });

  const result = await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, [INSTANCE_ID], { deadline: Date.now() + ADMISSION_MS });

  assert.equal(result.failed, 0);
  assert.equal(
    await readChunkPrefix(),
    await minRecordId(),
    "exactly the first page is banked: a scan admitted with time left gets no second window"
  );
});
