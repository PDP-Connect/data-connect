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
import pg from "pg";
import type { Pool, PoolClient } from "pg";

import {
  ConnectorInstanceStalledError,
  currentConnectorInstanceWriteSignal,
  withConnectorInstanceWrite,
} from "../server/connector-instance-write-coordinator.ts";
import { __setPostgresPoolForTest, withPostgresTransaction } from "../server/postgres-storage.ts";
import { runPostgresTransaction } from "../server/postgres-transaction.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

interface FakeClient {
  readonly statements: string[];
  readonly released: unknown[];
  readonly releaseObserved: Promise<void>;
  asClient: () => PoolClient;
}

/** A promise settled from outside: the tests wait on it until the fake client sees its connection released. */
function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeClient(): FakeClient {
  const statements: string[] = [];
  const released: unknown[] = [];
  const releaseObserved = deferred();
  const client = {
    query: (sql: string) => {
      statements.push(sql);
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release: (reason?: unknown) => {
      released.push(reason ?? "returned");
      releaseObserved.resolve();
    },
  };
  return { asClient: () => client as unknown as PoolClient, released, statements, releaseObserved: releaseObserved.promise };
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

test("a work phase limit that is reached first ends the connection, but the call still waits for the work and never commits", { timeout: 1_000 }, async () => {
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "5000"; // the write's own limit is far away: only the phase limit fires
  let finish = () => {};
  const stuck = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let settled = false;
  const call = withConnectorInstanceWrite(
    "cin_pg_phase_join",
    () => withPostgresTransaction(() => stuck.then(() => "done"), { bounds: { phaseTimeoutMs: 40 } }),
    undefined,
    { purpose: "other" }
  ).then(
    (value: unknown) => value,
    (error: unknown) => error
  ).then((outcome) => {
    settled = true;
    return outcome;
  });
  await client.releaseObserved;
  assert.equal(client.released.length, 1, "the connection is ended at the phase limit, once");
  assert.ok(client.released[0] instanceof Error, "it is destroyed, not returned to the pool");
  assert.equal(settled, false, "the call has not returned: its work is still running");
  finish();
  const outcome = await call;
  assert.ok(outcome instanceof Error && /postgres work did not finish within 40 ms/.test(outcome.message), String(outcome));
  assert.equal(client.statements.includes("COMMIT"), false, "a transaction whose work timed out never commits");
  assert.equal(client.statements.includes("ROLLBACK"), false, "the ended connection rolls it back; no statement is sent on it");
  assert.equal(client.released.length, 1, "the connection is not given up again when the work ends");
});

test("a COMMIT that does not answer within its phase limit inside a write is a commit in doubt", async () => {
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "5000";
  const query = client.asClient().query;
  const hung = {
    query: (sql: string) => (sql === "COMMIT" ? new Promise(() => {}) : query(sql)),
    release: (reason?: unknown) => {
      client.released.push(reason ?? "returned");
    },
  };
  __setPostgresPoolForTest({ connect: () => Promise.resolve(hung as unknown as PoolClient) } as unknown as Pool);
  const error = await withConnectorInstanceWrite(
    "cin_pg_commit_doubt",
    () => withPostgresTransaction(async () => "done", { bounds: { phaseTimeoutMs: 40 } }),
    undefined,
    { purpose: "other" }
  ).then(
    () => null,
    (caught: unknown) => caught
  );
  assert.ok(error instanceof ConnectorInstanceStalledError);
  assert.equal(error.outcome, "unknown", "never reported as not saved");
  assert.deepEqual(client.released, [true], "the connection in doubt is destroyed, once");
});

/** A pool that hands out one fake client whose statements the test decides, and the cancel signal for `liveness`. */
function scriptedTransaction(answer: (sql: string, cancel: AbortController) => Promise<unknown>) {
  const cancel = new AbortController();
  const released: unknown[] = [];
  const releaseObserved = deferred();
  const statements: string[] = [];
  const pool = {
    connect: () =>
      Promise.resolve({
        query: (sql: string) => {
          statements.push(sql);
          return answer(sql, cancel);
        },
        release: (reason?: unknown) => {
          released.push(reason ?? "returned");
          releaseObserved.resolve();
        },
      }),
  };
  const liveness = {
    boundMs: 5000,
    commitInDoubt: (cause: unknown) => new ConnectorInstanceStalledError({ cause, outcome: "unknown" }),
    signal: cancel.signal,
  };
  return { cancel, liveness, pool, released, statements, releaseObserved: releaseObserved.promise };
}

test("a failed COMMIT is classified by its error alone: only an explicit rollback guarantee is definite, everything else is a commit in doubt on a destroyed connection", async () => {
  for (const abort of [false, true]) {
    for (const [code, inDoubt] of [
      ["40001", false], // serialization_failure: PostgreSQL guarantees a rollback
      ["40002", false], // transaction_integrity_constraint_violation
      ["23505", false], // class 23, a deferred constraint failing at COMMIT
      ["40P01", false], // deadlock_detected
      ["57014", true], // query_canceled: a cancel while COMMIT waits on synchronous replication leaves it committed locally
      ["40003", true], // statement_completion_unknown
      ["57P01", true], // admin_shutdown
      ["08006", true], // connection_failure
      ["53300", true], // too_many_connections
      ["XX999", true], // a code we do not know
      ["ECONNRESET", true], // a transport error carries no SQLSTATE
    ] as const) {
      const t = scriptedTransaction((sql, cancel) => {
        if (sql !== "COMMIT") return Promise.resolve({ rowCount: 0, rows: [] });
        if (abort) cancel.abort(new Error("the write was cancelled")); // the cancel lands as COMMIT is answered
        return Promise.reject(Object.assign(new Error(`refused ${code}`), { code }));
      });
      const error = await runPostgresTransaction(t.pool, async () => "done", { liveness: t.liveness }).then(
        () => null,
        (caught: unknown) => caught
      );
      const label = `${code}${abort ? " with a cancel" : " alone"}`;
      assert.equal(t.released.length, 1, `${label}: the connection is given up once`);
      if (inDoubt) {
        assert.ok(error instanceof ConnectorInstanceStalledError, `${label} is in doubt`);
        assert.equal(error.outcome, "unknown");
        assert.notEqual(t.released[0], "returned", `${label}: the connection is destroyed, not returned to the pool`);
      } else {
        assert.ok(error instanceof Error && !(error instanceof ConnectorInstanceStalledError), `${label} is the plain failure`);
        assert.equal((error as { code?: string }).code, code);
      }
    }
  }
});

test("a cancel that lands before COMMIT is dispatched never sends COMMIT, wherever in the gap after the work it lands", async () => {
  const reason = new Error("the write was cancelled");
  let neverSent = 0;
  // The cancel lands `hops` microtasks after the work returns: every depth from inside the gap to after COMMIT.
  for (let hops = 0; hops <= 12; hops += 1) {
    let cancelledAtCommit: boolean | undefined;
    const t = scriptedTransaction((sql, cancel) => {
      if (sql === "COMMIT") cancelledAtCommit = cancel.signal.aborted;
      return Promise.resolve({ rowCount: 0, rows: [] });
    });
    const error = await runPostgresTransaction(
      t.pool,
      async () => {
        let left = hops;
        const hop = () => (left-- > 0 ? queueMicrotask(hop) : t.cancel.abort(reason));
        queueMicrotask(hop);
        return "done";
      },
      { liveness: t.liveness }
    ).then(
      () => null,
      (caught: unknown) => caught
    );
    assert.notEqual(cancelledAtCommit, true, `COMMIT was sent after the cancel (${hops} microtasks after the work)`);
    if (cancelledAtCommit === undefined) {
      neverSent += 1;
      assert.equal(error, reason, `the call throws the cancel's reason (${hops})`);
    }
  }
  assert.ok(neverSent > 0, "some depths land before COMMIT is dispatched");
});

test("a lock acquisition that outlives its phase limit ends the connection, but the call waits for it, never runs the work and never commits", { timeout: 1_000 }, async () => {
  let finish = () => {};
  const hanging = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const t = scriptedTransaction(() => Promise.resolve({ rowCount: 0, rows: [] }));
  let workRan = false;
  let settled = false;
  const call = runPostgresTransaction(
    t.pool,
    async () => {
      workRan = true;
      return "done";
    },
    { bounds: { phaseTimeoutMs: 40 }, liveness: t.liveness, prepare: () => hanging }
  ).then(
    (value: unknown) => value,
    (error: unknown) => error
  ).then((outcome) => {
    settled = true;
    return outcome;
  });
  await t.releaseObserved;
  assert.equal(t.released.length, 1, "the connection is ended at the phase limit, once");
  assert.ok(t.released[0] instanceof Error, "it is destroyed, not returned to the pool");
  assert.equal(settled, false, "the call has not returned: the lock acquisition is still running");
  finish();
  const outcome = await call;
  assert.ok(outcome instanceof Error && /postgres prepare did not finish within 40 ms/.test(outcome.message), String(outcome));
  assert.equal(workRan, false, "the work never starts on a connection that was ended");
  assert.equal(t.statements.includes("COMMIT"), false);
  assert.equal(t.released.length, 1, "the connection is not given up again");
});

/** What Postgres reports for the limits in effect inside a transaction run by `withPostgresTransaction`. */
async function limitsInEffect(
  holdLimitMs: number,
  statementTimeoutMs: number
): Promise<{ statement: string; idle: string }> {
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = String(holdLimitMs);
  return await withConnectorInstanceWrite(
    "cin_pg_limits",
    () =>
      withPostgresTransaction(
        async (txClient) => ({
          idle: (await txClient.query("SHOW idle_in_transaction_session_timeout")).rows[0].idle_in_transaction_session_timeout,
          statement: (await txClient.query("SHOW statement_timeout")).rows[0].statement_timeout,
        }),
        { bounds: { phaseTimeoutMs: 30_000, statementTimeoutMs } }
      ),
    undefined,
    { purpose: "other" }
  );
}

const postgresUrl = configuredPostgresTestUrl;
if (postgresUrl) {
  test("inside a write the statement limit in effect is the smaller of the hold limit and the bounds' limit", async () => {
    let pool: pg.Pool | undefined;
    await withTemporaryPostgresDatabase(
      {
        closeConnections: async () => {
          __setPostgresPoolForTest(null);
          await pool?.end();
        },
        connectionString: postgresUrl,
        databaseName: `pdpp_tx_limits_${Date.now().toString(36)}`,
      },
      async (url) => {
        pool = new pg.Pool({ connectionString: url, max: 2 });
        __setPostgresPoolForTest(pool as unknown as Pool);
        assert.deepEqual(await limitsInEffect(7000, 3000), { idle: "7s", statement: "3s" }, "bounds smaller than the hold");
        assert.deepEqual(await limitsInEffect(7000, 20_000), { idle: "7s", statement: "7s" }, "bounds larger than the hold");
      }
    );
  });
} else {
  test("inside a write the statement limit in effect is the smaller one (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => {});
}
