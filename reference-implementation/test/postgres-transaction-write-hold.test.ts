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
  await withConnectorInstanceWrite("cin_pg_bounded", () => withPostgresTransaction(async () => "done"), undefined, { purpose: "other" });
  assert.deepEqual(client.statements, [
    "BEGIN",
    "SET LOCAL statement_timeout = 120",
    "SET LOCAL idle_in_transaction_session_timeout = 120",
    "COMMIT",
  ]);
});

/** The write's cancel signal, once it has fired and every listener on it has run. */
async function cancelled(signal: AbortSignal | undefined): Promise<void> {
  assert.ok(signal, "the write has a signal");
  if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  await new Promise((resolve) => setImmediate(resolve)); // every promise reaction the cancel set off has run
}

/** The next writer on a source, once the gate is free: it is refused as stalled until the cancelled work has settled. */
async function nextWriterWhenFree<T>(instance: string, operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: each attempt follows the refusal of the one before.
      return await withConnectorInstanceWrite(instance, operation, undefined, { purpose: "other" });
    } catch (error) {
      if (!(error instanceof ConnectorInstanceStalledError)) throw error;
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  throw new Error("the gate was never freed");
}

test("a write cancelled for outliving its limit ends the connection at once and answers its caller as stalled, without a COMMIT, while its work is still going", async () => {
  let finish = () => {};
  const stuck = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let signal: AbortSignal | undefined;
  let workEnded = false;
  let started = () => {};
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const write = withConnectorInstanceWrite("cin_pg_cancelled", () => {
    signal = currentConnectorInstanceWriteSignal();
    started();
    // The work waits on something that is not a query.
    return withPostgresTransaction(() => stuck).finally(() => {
      workEnded = true;
    });
  }, undefined, { purpose: "other" }).then(
    () => null,
    (error: unknown) => error
  );
  await running;
  await cancelled(signal);
  assert.equal(client.released.length, 1, "the connection is given up exactly once, at the cancel");
  assert.ok(client.released[0] instanceof Error, "it is destroyed, not returned to the pool for reuse");
  assert.equal(workEnded, false, "the work is still going");
  assert.ok((await write) instanceof ConnectorInstanceStalledError, "the caller has its answer already");
  finish();
  assert.equal(client.statements.includes("COMMIT"), false, "a cancelled transaction never commits");
  assert.equal(
    client.statements.includes("ROLLBACK"),
    false,
    "the ended connection rolls it back; no statement is sent on it"
  );
  // The gate is free again once the work has settled.
  assert.equal(await nextWriterWhenFree("cin_pg_cancelled", async () => "free"), "free");
  assert.equal(client.released.length, 1, "the connection is not given up again when the work ends");
});

test("the caller is answered at the limit, and the next writer does not start before the cancelled writer's work, which was waiting on a timer, has settled", async () => {
  const events: string[] = [];
  let finish = () => {};
  const timer = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let signal: AbortSignal | undefined;
  let started = () => {};
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const first = withConnectorInstanceWrite("cin_pg_order", () => {
    signal = currentConnectorInstanceWriteSignal();
    started();
    return withPostgresTransaction(async () => {
      await timer; // past the limit
      events.push("first side effect");
    });
  }, undefined, { purpose: "other" }).then(
    () => null,
    (error: unknown) => error
  );
  await running;
  await cancelled(signal);
  assert.ok((await first) instanceof ConnectorInstanceStalledError, "answered while its work is pending");
  // A writer that asks while the cancelled one is still running is refused, and runs nothing.
  const second = await withConnectorInstanceWrite("cin_pg_order", async () => void events.push("second ran"), undefined, { purpose: "other" }).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(second instanceof ConnectorInstanceStalledError);
  assert.equal(events.length, 0, "nothing ran while the cancelled writer's work was still going");
  finish();
  await nextWriterWhenFree("cin_pg_order", async () => void events.push("next writer"));
  assert.deepEqual(events, ["first side effect", "next writer"]);
});

test("a transaction that starts in a write that is already cancelled never takes a connection's work", async () => {
  await withConnectorInstanceWrite("cin_pg_late", async () => {
    const signal = currentConnectorInstanceWriteSignal();
    if (!signal?.aborted) await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true })); // past the 120 ms limit
    await assert.rejects(() => withPostgresTransaction(async () => "never"), ConnectorInstanceStalledError);
    assert.equal(client.statements.includes("BEGIN"), false);
  }, undefined, { purpose: "other" }).catch((error: unknown) => {
    assert.ok(error instanceof ConnectorInstanceStalledError);
  });
});
