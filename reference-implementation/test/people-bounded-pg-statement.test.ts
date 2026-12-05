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

import { type BoundedPool, boundedPostgresStatement, endedByDeadline, timeoutOriginOf } from "../server/bounded-pg-statement.ts";

type Step = "begin" | "set" | "pid" | "statement" | "commit" | "rollback";

/** A pool whose connection hangs at `hangAt`, and that records what was done to it. */
function fakePool(options: {
  hangAt?: Step | "acquire";
  failAt?: Step;
  lateAcquire?: boolean;
  cancelStatementAfterMs?: number;
  cancelMessage?: string;
  /** The statement runs this long, then finishes by itself, unless it is aborted first. */
  statementRunsMs?: number;
}) {
  const events: string[] = [];
  const pending: (() => void)[] = [];
  let abortStatement: (error: Error) => void = () => undefined;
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
              : /^SELECT pg_backend_pid/u.test(text)
                ? "pid"
                : "statement";
      events.push(step);
      if (step === "pid") {
        return { rowCount: 1, rows: [{ pid: 4242 }] };
      }
      if (step === "statement" && options.statementRunsMs !== undefined) {
        // A statement that runs for a while and can be ended from outside, as a cancel does.
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, options.statementRunsMs);
          abortStatement = (error) => {
            clearTimeout(timer);
            reject(error);
          };
        });
      }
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
  return {
    abort: (message: string) => abortStatement(Object.assign(new Error(message), { code: "57014" })),
    events,
    finishHungWork: () => pending.splice(0).forEach((resolve) => resolve()),
    pool,
  };
}

/** Long enough that a timer wrongly left armed at a 150 or 200 ms deadline would have fired. */
const PAST_DEADLINE_MS = 250;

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

/** What a run's own deadline does to a statement, against a fake pool; `cancel` is what the helper calls at the deadline. */
async function withDeadline(options: {
  afterMs: number;
  cancel: (abort: (message: string) => void) => Promise<boolean>;
  externalAfterMs?: number;
  externalMessage?: string;
  runsMs: number;
}) {
  const fake = fakePool({ statementRunsMs: options.runsMs });
  const cancels: number[] = [];
  const started = performance.now();
  const outcome = boundedPostgresStatement(fake.pool, "SELECT 1", [], {
    deadline: {
      afterMs: options.afterMs,
      cancel: async () => {
        cancels.push(performance.now() - started);
        const sent = await options.cancel(fake.abort);
        fake.events.push("cancel:done");
        return sent;
      },
    },
    phaseTimeoutMs: 2000,
    statementTimeoutMs: 1000,
  }).then(
    (result) => ({ error: undefined, result }),
    (error: unknown) => ({ error, result: undefined })
  );
  if (options.externalAfterMs !== undefined) {
    const externalAfterMs = options.externalAfterMs;
    await new Promise((resolve) => setTimeout(resolve, externalAfterMs));
    fake.abort(options.externalMessage ?? "canceling statement due to user request");
  }
  return { ...(await outcome), cancels, events: fake.events };
}

test("a statement the helper cancelled for the run's deadline is a deadline stop, whatever language the server speaks", async () => {
  for (const message of ["canceling statement due to user request", "Abbruch der Anweisung wegen Zeitüberschreitung", "ステートメントをキャンセルしています"]) {
    const { cancels, error } = await withDeadline({
      afterMs: 30,
      cancel: async (abort) => {
        abort(message);
        return true;
      },
      runsMs: 5000,
    });
    assert.equal(cancels.length, 1, "the helper sent one cancel");
    assert.equal(endedByDeadline(error), true, message);
  }
});

test("any other 57014 is a failure: an outside cancel before the deadline, and the configured limit", async () => {
  // An administrator's pg_cancel_backend before the deadline: the helper never cancelled, whatever the words.
  for (const message of ["canceling statement due to statement timeout", "canceling statement due to user request"]) {
    const { cancels, error } = await withDeadline({
      afterMs: 200,
      cancel: async () => true,
      externalAfterMs: 20,
      externalMessage: message,
      runsMs: 5000,
    });
    assert.equal(endedByDeadline(error), false, message);
    assert.equal((error as { code?: string }).code, "57014");
    await new Promise((resolve) => setTimeout(resolve, PAST_DEADLINE_MS));
    assert.equal(cancels.length, 0, "the timer was cleared when the statement ended: no cancel at the deadline");
  }
  // The server's own timeout, the configured limit, with no deadline of the run's.
  const { pool } = fakePool({ cancelStatementAfterMs: 20 });
  const configured = await boundedPostgresStatement(pool, "SELECT 1", [], { phaseTimeoutMs: 2000, statementTimeoutMs: 100 }).then(
    () => assert.fail("the statement was cancelled"),
    (error: unknown) => endedByDeadline(error)
  );
  assert.equal(configured, false, "the configured limit firing is a failure, even though the statement timeout's own words say so");
});

test("a cancel that found nothing running does not leave the statement marked: an outside cancel after it is a failure", async () => {
  const { cancels, error } = await withDeadline({
    afterMs: 20,
    cancel: async () => false,
    externalAfterMs: 90,
    runsMs: 5000,
  });
  assert.ok(cancels.length >= 2, "the helper asked again while the statement ran");
  assert.equal(endedByDeadline(error), false);
});

test("a statement that finishes first is never cancelled, and a cancel in flight is waited for before anything else is sent", async () => {
  const quick = await withDeadline({ afterMs: 150, cancel: async () => true, runsMs: 10 });
  assert.equal(quick.error, undefined);
  await new Promise((resolve) => setTimeout(resolve, PAST_DEADLINE_MS));
  assert.equal(quick.cancels.length, 0, "no cancel after the statement was done");
  // The deadline arrives just before the statement finishes, and the cancel is slow to answer.
  const slowMs = 60;
  const racing = await withDeadline({
    afterMs: 20,
    cancel: async () => {
      await new Promise((resolve) => setTimeout(resolve, slowMs));
      return false;
    },
    runsMs: 30,
  });
  assert.equal(racing.error, undefined, "the statement finished");
  assert.equal(racing.cancels.length, 1);
  assert.ok(
    racing.events.indexOf("cancel:done") !== -1 && racing.events.indexOf("cancel:done") < racing.events.indexOf("commit"),
    `the cancel in flight was waited for before COMMIT: ${racing.events.join(",")}`
  );
});

test("a deadline stop of one call never marks the next call's cancel", async () => {
  const first = await withDeadline({
    afterMs: 20,
    cancel: async (abort) => {
      abort("canceling statement due to user request");
      return true;
    },
    runsMs: 5000,
  });
  assert.equal(endedByDeadline(first.error), true);
  const second = await withDeadline({ afterMs: 500, cancel: async () => true, externalAfterMs: 20, runsMs: 5000 });
  assert.equal(endedByDeadline(second.error), false, "an outside cancel of the next call is a failure");
});

test("a phase limit is never a deadline stop, whichever bound set the statement's limit", async () => {
  for (const hangAt of ["acquire", "begin", "statement", "commit"] as const) {
    const { finishHungWork, pool } = fakePool({ hangAt });
    const error = await boundedPostgresStatement(pool, "SELECT 1", [], { deadline: { afterMs: 20, cancel: async () => true }, phaseTimeoutMs: 30, statementTimeoutMs: 20 }).then(
      () => assert.fail("a phase hung"),
      (caught: unknown) => caught
    );
    assert.equal(endedByDeadline(error), false, hangAt);
    finishHungWork();
  }
  assert.equal(endedByDeadline(new Error("not a timeout")), false);
  assert.equal(endedByDeadline(undefined), false);
});

test("the time a statement ran is measured on a monotonic clock, so a clock step cannot change what is reported", async () => {
  const realNow = Date.now;
  let wall = realNow();
  // A wall clock that jumps forward a second every time it is read, as when it is stepped by a time sync.
  Date.now = () => {
    wall += 1000;
    return wall;
  };
  try {
    const { pool } = fakePool({ cancelStatementAfterMs: 5 });
    const error = await boundedPostgresStatement(pool, "SELECT 1", [], { phaseTimeoutMs: 2000, statementTimeoutMs: 100 }).then(
      () => assert.fail("the statement was cancelled"),
      (caught: unknown) => caught
    );
    assert.ok((timeoutOriginOf(error)?.ranMs ?? 9999) < 500, "the statement ran milliseconds, whatever the wall clock says");
  } finally {
    Date.now = realNow;
  }
});
