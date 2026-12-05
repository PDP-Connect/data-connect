// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The COMMIT-versus-abort race, as a model checked against the real `withPostgresTransaction`.
 *
 * A write that outlives its hold limit is cancelled by ending its database connection. That cannot undo a
 * COMMIT the database already accepted. The states a transaction can be in when the cancel arrives, and what
 * the caller must be told:
 *
 *   phase at cancel                        what the database did      the caller is told
 *   -------------------------------------  -------------------------  ---------------------------------
 *   before BEGIN / while the work runs     rolls back (session ends)  stalled, outcome `rolled_back`
 *   work done, COMMIT not yet sent         rolls back (never sent)    stalled, outcome `rolled_back`
 *   COMMIT sent, no answer (connection     may have committed, may    stalled, outcome `unknown`
 *     ended, the answer is lost)             not: the client cannot see which
 *   COMMIT acknowledged (even as the       committed                  the work's value (success)
 *     connection ends)
 *   COMMIT refused by the database         rolled back                the database's own error, as before
 *     (no cancel involved)
 *
 * Invariants: success is never reported unless the database acknowledged COMMIT; `rolled_back` is never
 * reported once COMMIT was sent; COMMIT is never sent on a connection being ended; the connection is given
 * up exactly once; and after the cancel the pool holds no dead connection and serves the next writer.
 * The two fates of a lost COMMIT cannot be told apart from the client, so both must give the same answer:
 * `unknown`, settled by replaying the write (see rs-ingest-replay-after-lost-commit.test.ts).
 *
 * The pool is a real `pg-pool` over a fake client, so the pool's own handling of a destroyed connection is
 * what is checked, not a stand-in for it.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { afterEach } from "node:test";
import pg from "pg";

import { __runInWriteScopeForTest, ConnectorInstanceStalledError } from "../server/connector-instance-write-coordinator.ts";
import { __setPostgresPoolForTest, withPostgresTransaction } from "../server/postgres-storage.ts";

type CommitBehaviour = "ack" | "hang" | "hang_then_ack_on_end" | "refuse";

class FakeClient extends EventEmitter {
  static commit: CommitBehaviour = "ack";
  static readonly all: FakeClient[] = [];
  readonly statements: string[] = [];
  ended = false;
  _queryable = true;
  _ending = false;
  private pendingCommit: { reject: (error: Error) => void; resolve: (value: unknown) => void } | null = null;
  private commit: CommitBehaviour = FakeClient.commit;

  constructor() {
    super();
    FakeClient.all.push(this);
  }

  connect(callback: (error: Error | null) => void): void {
    process.nextTick(() => callback(null));
  }

  query(sql: string): Promise<unknown> {
    if (this.ended) {
      return Promise.reject(new Error("Client has encountered a connection error and is not queryable"));
    }
    this.statements.push(sql);
    if (sql !== "COMMIT") {
      return Promise.resolve({ rowCount: 0, rows: [] });
    }
    this.commit = FakeClient.commit;
    if (this.commit === "refuse") {
      return Promise.reject(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
    }
    if (this.commit === "ack") {
      return Promise.resolve({ rowCount: 0, rows: [] });
    }
    return new Promise((resolve, reject) => {
      this.pendingCommit = { reject, resolve };
    });
  }

  end(callback?: () => void): void {
    this.ended = true;
    this._ending = true;
    this._queryable = false;
    const pending = this.pendingCommit;
    this.pendingCommit = null;
    if (pending) {
      if (this.commit === "hang_then_ack_on_end") {
        pending.resolve({ rowCount: 0, rows: [] }); // the database's answer was already on its way
      } else {
        pending.reject(new Error("Connection terminated"));
      }
    }
    process.nextTick(() => {
      this.emit("end");
      callback?.();
    });
  }
}

/** Errors the pool reported instead of throwing, as `createPostgresPool` does in production. */
const lostConnections: string[] = [];

function makePool(max = 2): pg.Pool {
  const pool = new pg.Pool({ Client: FakeClient as unknown as typeof pg.Client, max });
  // The same two listeners `createPostgresPool` installs: without them a late error on a destroyed client throws.
  const reportLostConnection = (error: Error) => lostConnections.push(error.message);
  pool.on("error", reportLostConnection);
  pool.on("connect", (client) => client.on("error", reportLostConnection));
  __setPostgresPoolForTest(pool as unknown as Parameters<typeof __setPostgresPoolForTest>[0]);
  return pool;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  __setPostgresPoolForTest(null);
  FakeClient.all.length = 0;
  FakeClient.commit = "ack";
  lostConnections.length = 0;
});

async function outcomeOf(promise: Promise<unknown>): Promise<{ error: unknown; value: unknown }> {
  return promise.then(
    (value) => ({ error: null, value }),
    (error: unknown) => ({ error, value: undefined })
  );
}

test("cancel before the transaction starts: rolled back, nothing was sent", async () => {
  const pool = makePool();
  const controller = new AbortController();
  controller.abort(new ConnectorInstanceStalledError());
  const done = await outcomeOf(__runInWriteScopeForTest("cin", controller.signal, () => withPostgresTransaction(async () => "v")));
  assert.ok(done.error instanceof ConnectorInstanceStalledError);
  assert.equal(done.error.outcome, "rolled_back");
  assert.deepEqual(FakeClient.all[0]?.statements, []);
  await pool.end();
});

test("cancel while the work runs: the call waits for the work to stop, then rolled back, COMMIT never sent", async () => {
  const pool = makePool();
  const controller = new AbortController();
  let stop = () => {};
  const work = new Promise<void>((resolve) => {
    stop = resolve;
  });
  let settled = false;
  const running = outcomeOf(__runInWriteScopeForTest("cin", controller.signal, () => withPostgresTransaction(() => work)));
  void running.then(() => {
    settled = true;
  });
  await tick();
  controller.abort(new ConnectorInstanceStalledError());
  await tick();
  assert.equal(settled, false, "the call does not return while its work is still running");
  stop();
  const done = await running;
  assert.ok(done.error instanceof ConnectorInstanceStalledError);
  assert.equal(done.error.outcome, "rolled_back");
  assert.ok(!FakeClient.all[0]?.statements.includes("COMMIT"));
  await pool.end();
});

test("cancel as the work finishes, before COMMIT is sent: rolled back, and COMMIT is not sent on a connection being ended", async () => {
  const pool = makePool();
  const controller = new AbortController();
  const done = await outcomeOf(
    __runInWriteScopeForTest("cin", controller.signal, () =>
      withPostgresTransaction(
        () =>
          new Promise<string>((resolve) => {
            resolve("v");
            queueMicrotask(() => controller.abort(new ConnectorInstanceStalledError()));
          })
      )
    )
  );
  assert.ok(done.error instanceof ConnectorInstanceStalledError, `got ${String(done.error)}`);
  assert.equal(done.error.outcome, "rolled_back");
  assert.ok(!FakeClient.all[0]?.statements.includes("COMMIT"), "COMMIT must not be sent once the write is cancelled");
  await pool.end();
});

// The database may have committed or not: the client sees the same thing either way, so both fates give one answer.
for (const fate of ["the database had committed it", "the database had rolled it back"]) {
  test(`cancel with COMMIT in flight and its answer lost (${fate}): outcome unknown, never saved-or-not`, async () => {
    FakeClient.commit = "hang";
    const pool = makePool();
    const controller = new AbortController();
    const running = outcomeOf(__runInWriteScopeForTest("cin", controller.signal, () => withPostgresTransaction(async () => "v")));
    await tick();
    assert.ok(FakeClient.all[0]?.statements.includes("COMMIT"), "COMMIT is in flight");
    controller.abort(new ConnectorInstanceStalledError());
    const done = await running;
    assert.ok(done.error instanceof ConnectorInstanceStalledError, `got ${String(done.error)}`);
    assert.equal(done.error.outcome, "unknown", "never claimed as not saved once COMMIT was sent");
    assert.equal(done.value, undefined, "never reported as success without an acknowledgement");
    assert.equal(FakeClient.all[0]?.ended, true);
    await pool.end();
  });
}

test("COMMIT acknowledged as the connection ends: the work's value, not an error", async () => {
  FakeClient.commit = "hang_then_ack_on_end";
  const pool = makePool();
  const controller = new AbortController();
  const running = outcomeOf(__runInWriteScopeForTest("cin", controller.signal, () => withPostgresTransaction(async () => "v")));
  await tick();
  controller.abort(new ConnectorInstanceStalledError());
  const done = await running;
  assert.equal(done.error, null);
  assert.equal(done.value, "v");
  await pool.end();
});

test("COMMIT refused by the database with no cancel involved: the database's own error, rolled back, connection returned", async () => {
  FakeClient.commit = "refuse";
  const pool = makePool();
  const done = await outcomeOf(withPostgresTransaction(async () => "v"));
  assert.equal((done.error as { code?: string }).code, "57014");
  assert.ok(FakeClient.all[0]?.statements.includes("ROLLBACK"));
  assert.equal(FakeClient.all[0]?.ended, false, "a healthy connection goes back to the pool");
  assert.equal(pool.idleCount, 1);
  await pool.end();
});

test("pool health after a destroyed connection: no dead client kept, the next writer is served, a late error on the dead client is absorbed, and release is not doubled", async () => {
  FakeClient.commit = "hang";
  const pool = makePool(1); // one connection: a second writer can only be served if the dead one left the pool
  const controller = new AbortController();
  const stuck = outcomeOf(__runInWriteScopeForTest("cin", controller.signal, () => withPostgresTransaction(async () => "v")));
  await tick();
  const waiting = pool.connect(); // queued behind the stuck transaction
  controller.abort(new ConnectorInstanceStalledError());
  const done = await stuck;
  // A double release would throw "Release called on client which has already been released" here instead.
  assert.ok(done.error instanceof ConnectorInstanceStalledError, `got ${String(done.error)}`);
  const dead = FakeClient.all[0];
  assert.ok(dead);
  assert.equal(pool.idleCount, 0, "the destroyed connection is not parked as idle");
  const next = await waiting;
  assert.notEqual(next as unknown, dead, "the waiting writer got a fresh connection");
  assert.equal(FakeClient.all.length, 2);
  assert.doesNotThrow(() => dead.emit("error", new Error("late socket error")), "a late error on the dead client does not crash the process");
  assert.ok(lostConnections.includes("late socket error"), "it is reported, not thrown");
  next.release();
  FakeClient.commit = "ack";
  const again = await outcomeOf(withPostgresTransaction(async () => "again"));
  assert.equal(again.value, "again", "the pool serves a normal transaction after the destroy");
  await pool.end();
});
