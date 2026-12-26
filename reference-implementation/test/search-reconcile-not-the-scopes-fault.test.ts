// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A reconcile attempt that never got to run the scope's own work (the writer
 * queue for its connection was full, or the embedding child was torn down for
 * another job's deadline) is not that scope's failure: attempts and the retry
 * time stay as they were, the scope stays dirty, and the next round tries it
 * again. A job that really ran past the deadline still counts.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { registerConnector } from "../server/auth.ts";
import {
  __setConnectorInstanceWritePhaseHookForTest,
  ConnectorInstanceAdmissionError,
  withConnectorInstanceWrite,
} from "../server/connector-instance-write-coordinator.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { LocalTransformerExecutorError } from "../server/local-transformer-executor.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  __setRecordIndexFaultHookForTest,
  drainConnectorInstanceIndexWorkForTests,
  ingestRecord,
} from "../server/records.ts";
import { runSearchIndexDirtyReconcileRound } from "../server/search-index-reconcile.ts";
import { configureSemanticBackend, makeStubBackend, SemanticWorkAdmissionError } from "../server/search-semantic.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

// Index writes wait until a source was not saved to for a while. No test here is about that wait.
process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "1";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
let usingPostgres = false;
const POSTGRES_SKIP = TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set";
const CONNECTOR_ID = "reconcile-not-the-scopes-fault";

interface DirtyRow {
  attempts: number;
  dirty: number;
  last_error: string | null;
  next_attempt_at: string | null;
}

function manifest() {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: CONNECTOR_ID,
      display_name: CONNECTOR_ID,
      manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
      protocol_version: "0.1.0",
      streams: [
        {
          name: "items",
          primary_key: ["id"],
          query: { search: { lexical_fields: ["subject"], semantic_fields: ["subject"] } },
          schema: {
            properties: { id: { type: "string" }, subject: { type: "string" } },
            required: ["id", "subject"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "0.1.0",
    },
    { sourceId: `https://sources.example/${CONNECTOR_ID}` }
  );
}

async function readRow(connectorInstanceId: string): Promise<DirtyRow> {
  if (usingPostgres) {
    const { rows } = await postgresQuery<DirtyRow>(
      "SELECT attempts, dirty, last_error, next_attempt_at FROM search_index_dirty WHERE connector_instance_id = $1 AND stream = 'items'",
      [connectorInstanceId]
    );
    return rows[0] as DirtyRow;
  }
  return getDb()
    .prepare(
      "SELECT attempts, dirty, last_error, next_attempt_at FROM search_index_dirty WHERE connector_instance_id = ? AND stream = 'items'"
    )
    .get(connectorInstanceId) as DirtyRow;
}

async function ingestDirty(connectorInstanceId: string, subject: string): Promise<void> {
  __setRecordIndexFaultHookForTest((point: string) => {
    if (point === "after-lexical-index") {
      throw new Error("keep derived work dirty");
    }
  });
  try {
    await ingestRecord(
      { connector_id: CONNECTOR_ID, connector_instance_id: connectorInstanceId },
      { data: { id: subject, subject }, emitted_at: "2026-08-09T00:00:00.000Z", key: subject, stream: "items" }
    );
    // The index work runs on a deferred lane after ingestRecord returns. Settle
    // it while the fault is armed, or a slow lane runs it after the fault is
    // cleared, indexes the scope fully, and the scope is no longer dirty-and-behind.
    await drainConnectorInstanceIndexWorkForTests();
  } finally {
    __setRecordIndexFaultHookForTest(null);
  }
}

function backendFailing(failures: Record<string, string>): ReturnType<typeof makeStubBackend> {
  const stub = makeStubBackend();
  return {
    ...stub,
    embedDocument: (text: string) => {
      const code = Object.entries(failures).find(([needle]) => text.includes(needle))?.[1];
      return code ? Promise.reject(new LocalTransformerExecutorError(code)) : stub.embedDocument(text);
    },
  };
}

async function scenarioBusyWriterQueueIsNotTheScopesFailure(): Promise<void> {
  await registerConnector(manifest());
  configureSemanticBackend(makeStubBackend());
  await ingestDirty("cin_busy_a", "alpha");
  await ingestDirty("cin_busy_b", "beta");

  let refusals = 0;
  __setConnectorInstanceWritePhaseHookForTest((stage) => {
    if (stage === "before_key_acquire") {
      refusals += 1;
      throw new ConnectorInstanceAdmissionError();
    }
  });
  let round: Awaited<ReturnType<typeof runSearchIndexDirtyReconcileRound>>;
  try {
    round = await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 10 });
  } finally {
    __setConnectorInstanceWritePhaseHookForTest(null);
  }

  assert.equal(round.failed, 0, "a refused writer is not counted as a failed scope");
  assert.equal(round.succeeded, 0);
  assert.equal(round.attempted, 2, "each scope is attempted once per round");
  assert.ok(refusals >= 2 && refusals <= 4, `each scope hit the busy writer once, not in a loop (saw ${refusals})`);
  for (const id of ["cin_busy_a", "cin_busy_b"]) {
    const row = await readRow(id);
    assert.equal(row.dirty, 1, "the scope stays dirty");
    assert.equal(row.attempts, 0, "busy-ness does not climb attempts");
    assert.equal(row.next_attempt_at, null, "busy-ness does not push the retry time out");
    assert.match(String(row.last_error), /writer admission is saturated/, "the owner can still see why");
  }

  const retry = await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 10 });
  assert.equal(retry.succeeded, 2, "the next round converges both scopes");
  assert.equal((await readRow("cin_busy_a")).dirty, 0);
}

async function scenarioOnlyTheJobThatRanPastTheDeadlineCounts(): Promise<void> {
  await registerConnector(manifest());
  configureSemanticBackend(makeStubBackend());
  await ingestDirty("cin_deadline_slow", "SLOW");
  await ingestDirty("cin_deadline_wait1", "WAIT1");
  await ingestDirty("cin_deadline_wait2", "WAIT2");

  configureSemanticBackend(
    backendFailing({ SLOW: "transformer_deadline", WAIT1: "transformer_session_restarted", WAIT2: "transformer_session_restarted" })
  );
  const round = await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 10 });
  assert.equal(round.failed, 1, "exactly one scope failed");

  const slow = await readRow("cin_deadline_slow");
  assert.equal(slow.attempts, 1, "the job that ran past the deadline counts");
  assert.match(String(slow.last_error), /transformer_deadline/);
  for (const id of ["cin_deadline_wait1", "cin_deadline_wait2"]) {
    const row = await readRow(id);
    assert.equal(row.attempts, 0, "a job that only waited on the torn-down child is not charged");
    assert.equal(row.next_attempt_at, null);
    assert.equal(row.dirty, 1);
  }

  configureSemanticBackend(makeStubBackend());
}

async function scenarioWaitTimeoutBehindASlowHolderIsNotTheScopesFailure(): Promise<void> {
  await registerConnector(manifest());
  configureSemanticBackend(makeStubBackend());
  await ingestDirty("cin_slow_holder", "alpha");

  // Index upkeep first gives way for the longest allowed time, then waits for the holder. The defaults add up to 50 s.
  const waits = ["PDPP_INGEST_LOCK_WAIT_MS", "PDPP_INGEST_BACKGROUND_MAX_DEFER_MS", "PDPP_INGEST_BACKGROUND_WAIT_MS"] as const;
  const previousWaits = waits.map((name) => process.env[name]);
  for (const name of waits) {
    process.env[name] = "20";
  }
  let releaseHolder!: () => void;
  const released = new Promise<void>((resolve) => {
    releaseHolder = resolve;
  });
  const holder = withConnectorInstanceWrite("cin_slow_holder", () => released, undefined, { purpose: "other" });
  try {
    const round = await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 10 });
    assert.equal(round.failed, 0, "waiting out the lock wait behind a slow holder is not the scope's failure");
  } finally {
    releaseHolder();
    await holder;
    for (const [index, name] of waits.entries()) {
      const previous = previousWaits[index];
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
    }
  }
  const row = await readRow("cin_slow_holder");
  assert.equal(row.attempts, 0);
  assert.equal(row.next_attempt_at, null);
  assert.equal(row.dirty, 1);

  const retry = await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 10 });
  assert.equal(retry.succeeded, 1, "once the holder is gone the scope converges");
}

async function scenarioBusyEmbeddingSlotIsNotTheScopesFailure(refusal: () => Error): Promise<void> {
  await registerConnector(manifest());
  configureSemanticBackend(makeStubBackend());
  await ingestDirty("cin_slot_a", "alpha");
  await ingestDirty("cin_slot_b", "beta");

  const stub = makeStubBackend();
  configureSemanticBackend({ ...stub, embedDocument: () => Promise.reject(refusal()) });
  const round = await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 10 });
  assert.equal(round.failed, 0, "a busy embedding slot is not a failed scope");
  for (const id of ["cin_slot_a", "cin_slot_b"]) {
    const row = await readRow(id);
    assert.equal(row.dirty, 1, "the scope stays dirty");
    assert.equal(row.attempts, 0, "a busy slot does not climb attempts");
    assert.equal(row.next_attempt_at, null, "a busy slot does not push the retry time out");
  }

  configureSemanticBackend(stub);
  const retry = await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 10 });
  assert.equal(retry.succeeded, 2, "once the slot frees the next round converges both scopes");
}

async function withSqlite(scenario: () => Promise<void>): Promise<void> {
  initDb(":memory:");
  try {
    await scenario();
  } finally {
    configureSemanticBackend(null);
    closeDb();
  }
}

async function withPostgres(scenario: () => Promise<void>): Promise<void> {
  assert.ok(TEST_POSTGRES_URL);
  const databaseName = `pdpp_test_reconcile_fault_${randomBytes(4).toString("hex")}_1`;
  await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
    initDb(":memory:");
    usingPostgres = true;
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await scenario();
    } finally {
      usingPostgres = false;
      configureSemanticBackend(null);
      await closePostgresStorage();
      closeDb();
    }
  });
}

test("a refused writer during reconcile does not count against the scope (SQLite)", () =>
  withSqlite(scenarioBusyWriterQueueIsNotTheScopesFailure));
test("only the embedding job that ran past the deadline counts against its scope (SQLite)", () =>
  withSqlite(scenarioOnlyTheJobThatRanPastTheDeadlineCounts));
test("a refused writer during reconcile does not count against the scope (PostgreSQL)", { skip: POSTGRES_SKIP }, () =>
  withPostgres(scenarioBusyWriterQueueIsNotTheScopesFailure));
test("only the embedding job that ran past the deadline counts against its scope (PostgreSQL)", { skip: POSTGRES_SKIP }, () =>
  withPostgres(scenarioOnlyTheJobThatRanPastTheDeadlineCounts));
test("a wait that times out behind a slow holder does not count against the scope (SQLite)", () =>
  withSqlite(scenarioWaitTimeoutBehindASlowHolderIsNotTheScopesFailure));
test("a wait that times out behind a slow holder does not count against the scope (PostgreSQL)", { skip: POSTGRES_SKIP }, () =>
  withPostgres(scenarioWaitTimeoutBehindASlowHolderIsNotTheScopesFailure));
const SLOT_REFUSALS: readonly [string, () => Error][] = [
  ["the shared embedding slot", () => new SemanticWorkAdmissionError()],
  ["the transformer queue", () => new LocalTransformerExecutorError("transformer_work_busy")],
];
for (const [what, refusal] of SLOT_REFUSALS) {
  test(`a busy ${what} during reconcile does not count against the scope (SQLite)`, () =>
    withSqlite(() => scenarioBusyEmbeddingSlotIsNotTheScopesFailure(refusal)));
  test(`a busy ${what} during reconcile does not count against the scope (PostgreSQL)`, { skip: POSTGRES_SKIP }, () =>
    withPostgres(() => scenarioBusyEmbeddingSlotIsNotTheScopesFailure(refusal)));
}
