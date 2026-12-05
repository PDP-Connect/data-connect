// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A refresh statement on PostgreSQL has a bound in every phase, not only while the statement runs: getting a
 * connection from the pool, BEGIN, the statement and COMMIT each have a limit, so a stuck one ends the run with
 * an error instead of leaving the person's refresh job unresolved. A connection whose phase timed out is
 * destroyed, never returned to the pool. Checked against a fake pool, so no database is needed.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { type BoundedPool, boundedPostgresStatement, endedByDeadline } from "../server/bounded-pg-statement.ts";

type Step = "begin" | "set" | "statement" | "commit" | "rollback";

/** A pool whose connection hangs at `hangAt`, and that records what was done to it. */
function fakePool(options: {
  hangAt?: Step | "acquire";
  failAt?: Step;
  lateAcquire?: boolean;
  cancelStatementAfterMs?: number;
  cancelMessage?: string;
}) {
  const events: string[] = [];
  const pending: (() => void)[] = [];
  const client = {
    async query(config: string | { text: string }) {
      const text = typeof config === "string" ? config : config.text;
      const step: Step = /^BEGIN/u.test(text)
        ? "begin"
        : /^SET LOCAL/u.test(text)
          ? "set"
          : /^COMMIT/u.test(text)
            ? "commit"
            : /^ROLLBACK/u.test(text)
              ? "rollback"
              : "statement";
      events.push(step);
      if (options.hangAt === step) {
        await new Promise<void>((resolve) => pending.push(resolve));
      }
      if (options.cancelStatementAfterMs !== undefined && step === "statement") {
        // The server cancelling the statement: SQLSTATE 57014, after the time it ran.
        await new Promise((resolve) => setTimeout(resolve, options.cancelStatementAfterMs));
        throw Object.assign(new Error(options.cancelMessage ?? "canceling statement due to statement timeout"), { code: "57014" });
      }
      if (options.failAt === step) {
        throw new Error(`${step} failed`);
      }
      return { rowCount: 1, rows: [{ n: 1 }] };
    },
    release(destroy?: boolean | Error) {
      events.push(destroy ? "release:destroyed" : "release");
    },
  };
  const pool: BoundedPool = {
    connect() {
      events.push("connect");
      if (options.hangAt !== "acquire") {
        return Promise.resolve(client);
      }
      return new Promise((resolve) => {
        pending.push(() => resolve(client));
      });
    },
  };
  return { events, finishHungWork: () => pending.splice(0).forEach((resolve) => resolve()), pool };
}

const BOUNDS = { phaseTimeoutMs: 40, statementTimeoutMs: 1000 };

test("a statement runs in a transaction with its statement timeout and returns its rows", async () => {
  const { events, pool } = fakePool({});
  const result = await boundedPostgresStatement(pool, "SELECT 1", [], BOUNDS);
  assert.deepEqual(result.rows, [{ n: 1 }]);
  assert.deepEqual(events, ["connect", "begin", "set", "statement", "commit", "release"]);
});

for (const phase of ["acquire", "begin", "set", "statement", "commit"] as const) {
  test(`a stuck ${phase} ends the run with an error within its bound`, async () => {
    const { events, finishHungWork, pool } = fakePool({ hangAt: phase });
    const started = Date.now();
    await assert.rejects(boundedPostgresStatement(pool, "SELECT 1", [], BOUNDS), new RegExp(phase === "set" ? "begin|set|statement" : phase, "u"));
    assert.ok(Date.now() - started < 1000, "the bound fired, not the hung call");
    finishHungWork();
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (phase !== "acquire") {
      assert.ok(events.includes("release:destroyed"), "a connection that timed out is destroyed, not reused");
      assert.ok(!events.includes("release"), "it is not handed back to the pool");
    } else {
      assert.ok(
        !events.includes("begin"),
        "a connection that arrives after the bound is not used"
      );
      assert.ok(events.includes("release") || events.includes("release:destroyed"), "it is given back, not leaked");
    }
  });
}

test("a statement that fails rolls back and returns its connection to the pool", async () => {
  const { events, pool } = fakePool({ failAt: "statement" });
  await assert.rejects(boundedPostgresStatement(pool, "SELECT 1", [], BOUNDS), /statement failed/u);
  assert.deepEqual(events, ["connect", "begin", "set", "statement", "rollback", "release"]);
});

test("a rollback that fails destroys the connection and keeps the original error", async () => {
  const { events, pool } = fakePool({ failAt: "rollback" });
  const failing: BoundedPool = {
    async connect() {
      const client = await pool.connect();
      const query = client.query.bind(client);
      return {
        query: async (config: string | { text: string; values?: unknown[] }) => {
          const text = typeof config === "string" ? config : config.text;
          if (!/^(BEGIN|SET LOCAL|ROLLBACK)/u.test(text)) {
            throw new Error("the statement failed");
          }
          return await query(config);
        },
        release: client.release,
      };
    },
  };
  await assert.rejects(boundedPostgresStatement(failing, "SELECT 1", [], BOUNDS), /the statement failed/u);
  assert.ok(events.includes("release:destroyed"));
});

test("only a cancellation that the run's own deadline armed, and that ran to it, is a deadline stop", async () => {
  const outcome = async (limitedBy: "deadline" | "configured" | undefined, cancelAfterMs: number, phaseTimeoutMs = 2000) => {
    const { pool } = fakePool({ cancelStatementAfterMs: cancelAfterMs });
    return await boundedPostgresStatement(pool, "SELECT 1", [], {
      phaseTimeoutMs,
      statementTimeoutMs: 100,
      ...(limitedBy === undefined ? {} : { limitedBy }),
    }).then(
      () => assert.fail("the statement was cancelled"),
      (error: unknown) => endedByDeadline(error)
    );
  };
  assert.equal(await outcome("deadline", 110), true, "the deadline armed it and it ran to the deadline");
  assert.equal(await outcome("configured", 110), false, "a configured limit that lands at the same moment is a failure, not a stop");
  assert.equal(await outcome(undefined, 110), false, "a caller that does not say what set the limit gets no stop");
  assert.equal(await outcome("deadline", 5), false, "another cancellation with the same SQLSTATE, long before the deadline, is not the deadline");
});

test("a cancel the server words as a user request is never a deadline stop, however late it lands", async () => {
  const outcome = async (cancelMessage: string, cancelAfterMs: number) => {
    const { pool } = fakePool({ cancelMessage, cancelStatementAfterMs: cancelAfterMs });
    return await boundedPostgresStatement(pool, "SELECT 1", [], { limitedBy: "deadline", phaseTimeoutMs: 2000, statementTimeoutMs: 100 }).then(
      () => assert.fail("the statement was cancelled"),
      (error: unknown) => endedByDeadline(error)
    );
  };
  assert.equal(await outcome("canceling statement due to statement timeout", 110), true, "the server says the timeout did it");
  assert.equal(await outcome("canceling statement due to user request", 110), false, "pg_cancel_backend at the deadline: same SQLSTATE, not ours");
  assert.equal(await outcome("canceling statement due to user request", 95), false, "and at 95% of the bound");
  assert.equal(await outcome("the connection was reset", 110), false, "a message that does not say it is not shown to be ours");
});

test("a phase limit is never a deadline stop, whichever bound set the statement's limit", async () => {
  for (const hangAt of ["acquire", "begin", "statement", "commit"] as const) {
    const { finishHungWork, pool } = fakePool({ hangAt });
    const error = await boundedPostgresStatement(pool, "SELECT 1", [], { limitedBy: "deadline", phaseTimeoutMs: 30, statementTimeoutMs: 20 }).then(
      () => assert.fail("a phase hung"),
      (caught: unknown) => caught
    );
    assert.equal(endedByDeadline(error), false, hangAt);
    finishHungWork();
  }
  assert.equal(endedByDeadline(new Error("not a timeout")), false);
  assert.equal(endedByDeadline(undefined), false);
});

test("the time a statement ran is measured on a monotonic clock, so a clock step cannot make an early cancel look like the deadline", async () => {
  const realNow = Date.now;
  let wall = realNow();
  // A wall clock that jumps forward a second every time it is read, as when it is stepped by a time sync.
  Date.now = () => {
    wall += 1000;
    return wall;
  };
  try {
    const { pool } = fakePool({ cancelStatementAfterMs: 5 });
    const early = await boundedPostgresStatement(pool, "SELECT 1", [], { limitedBy: "deadline", phaseTimeoutMs: 2000, statementTimeoutMs: 100 }).then(
      () => assert.fail("the statement was cancelled"),
      (error: unknown) => endedByDeadline(error)
    );
    assert.equal(early, false, "5 ms into a 100 ms bound is not the deadline, whatever the wall clock says");
  } finally {
    Date.now = realNow;
  }
});
