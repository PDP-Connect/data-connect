// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A storage transaction that runs inside a connector-instance write shares the write's liveness bound.
 *
 * - Postgres itself ends a statement or an idle transaction that outlives the hold limit
 *   (`statement_timeout`, `idle_in_transaction_session_timeout`, set `LOCAL` to the transaction).
 * - When the write is cancelled for outliving that limit, the transaction's connection is ended, which
 *   rolls the transaction back and frees its locks, and the call fails as stalled at once, even when its
 *   work is stuck on something that is not a query.
 * - Outside a write nothing changes: no extra statements.
 *
 * A fake pool stands in for the database; what is checked is the statement sequence and the connection's fate.
 */

import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import type { Pool, PoolClient } from "pg";

import {
  ConnectorInstanceStalledError,
  currentConnectorInstanceWriteSignal,
  withConnectorInstanceWrite,
} from "../server/connector-instance-write-coordinator.ts";
import { __setPostgresPoolForTest, withPostgresTransaction } from "../server/postgres-storage.ts";

interface FakeClient {
  readonly statements: string[];
  readonly released: unknown[];
  asClient: () => PoolClient;
}

function fakeClient(): FakeClient {
  const statements: string[] = [];
  const released: unknown[] = [];
  const client = {
    query: (sql: string) => {
      statements.push(sql);
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release: (reason?: unknown) => {
      released.push(reason ?? "returned");
    },
  };
  return { asClient: () => client as unknown as PoolClient, released, statements };
}

let client: FakeClient;
const savedLimit = process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS;

beforeEach(() => {
  client = fakeClient();
  __setPostgresPoolForTest({ connect: () => Promise.resolve(client.asClient()) } as unknown as Pool);
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "120";
});

afterEach(() => {
  __setPostgresPoolForTest(null);
  if (savedLimit === undefined) delete process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS;
  else process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = savedLimit;
});

test("outside a write the transaction issues only BEGIN and COMMIT", async () => {
  await withPostgresTransaction(async () => "done");
  assert.deepEqual(client.statements, ["BEGIN", "COMMIT"]);
  assert.deepEqual(client.released, ["returned"]);
});

test("inside a write the transaction is bounded in Postgres by the hold limit", async () => {
  await withConnectorInstanceWrite("cin_pg_bounded", () => withPostgresTransaction(async () => "done"));
  assert.deepEqual(client.statements, [
    "BEGIN",
    "SET LOCAL statement_timeout = 120",
    "SET LOCAL idle_in_transaction_session_timeout = 120",
    "COMMIT",
  ]);
});

test("a write cancelled for outliving its limit ends the connection and fails the transaction as stalled, without a COMMIT", async () => {
  const outcome = await withConnectorInstanceWrite("cin_pg_cancelled", () =>
    // The work is stuck on something that is not a query and never returns.
    withPostgresTransaction(() => new Promise<never>(() => undefined))
  ).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(outcome instanceof ConnectorInstanceStalledError);
  assert.equal(client.statements.includes("COMMIT"), false, "a cancelled transaction never commits");
  assert.equal(
    client.statements.includes("ROLLBACK"),
    false,
    "the ended connection rolls it back; no statement is sent on it"
  );
  assert.equal(client.released.length, 1, "the connection is given up exactly once");
  assert.ok(client.released[0] instanceof Error, "it is destroyed, not returned to the pool for reuse");
  // The gate is free again: the cancelled writer unwound.
  assert.equal(await withConnectorInstanceWrite("cin_pg_cancelled", async () => "free"), "free");
});

test("a transaction that starts in a write that is already cancelled never takes a connection's work", async () => {
  await withConnectorInstanceWrite("cin_pg_late", async () => {
    const signal = currentConnectorInstanceWriteSignal();
    if (!signal?.aborted) await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true })); // past the 120 ms limit
    await assert.rejects(() => withPostgresTransaction(async () => "never"), ConnectorInstanceStalledError);
    assert.equal(client.statements.includes("BEGIN"), false);
  }).catch((error: unknown) => {
    assert.ok(error instanceof ConnectorInstanceStalledError);
  });
});
