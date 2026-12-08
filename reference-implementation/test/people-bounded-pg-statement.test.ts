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

import {
  type BoundedPool,
  boundedPostgresStatement,
  type CancelClient,
  cancelOnNewConnection,
  cancelsOpen,
  CANCEL_BOUND_MS,
  deadlineBackstopMinMs,
  endedByDeadline,
  MAX_CANCELS_IN_FLIGHT,
  timeoutOriginOf,
} from "../server/bounded-pg-statement.ts";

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
  phaseTimeoutMs?: number;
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
    phaseTimeoutMs: options.phaseTimeoutMs ?? 2000,
    statementTimeoutMs: deadlineBackstopMinMs(options.afterMs),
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

test("a 57014 that arrives while our cancel is still being made waits for the cancel's answer, with a bound: only true is ours", async () => {
  // The configured limit fires (its own words) while our cancel is pending, and our cancel then answers false or fails.
  const pendingMs = 80;
  const answer = (sent: boolean | "throws") => async () => {
    await new Promise((resolve) => setTimeout(resolve, pendingMs));
    if (sent === "throws") {
      throw new Error("the cancel connection failed");
    }
    return sent;
  };
  for (const sent of [false, "throws"] as const) {
    const { error } = await withDeadline({
      afterMs: 20,
      cancel: answer(sent),
      externalAfterMs: 40,
      externalMessage: "canceling statement due to statement timeout",
      runsMs: 5000,
    });
    assert.equal(endedByDeadline(error), false, `our cancel answered ${String(sent)}`);
  }
  // The same instant, and our cancel does go through.
  const { error: ours } = await withDeadline({
    afterMs: 20,
    cancel: answer(true),
    externalAfterMs: 40,
    externalMessage: "canceling statement due to statement timeout",
    runsMs: 5000,
  });
  assert.equal(
    endedByDeadline(ours),
    true,
    "known, accepted limit: an outside cancel in the same instant as our accepted cancel counts as ours, the run had reached its deadline either way"
  );
  // A cancel that never answers: the wait is bounded and the stop is a failure.
  const started = performance.now();
  const { error: hung } = await withDeadline({
    afterMs: 20,
    cancel: () => new Promise<boolean>(() => undefined),
    externalAfterMs: 40,
    phaseTimeoutMs: 150,
    runsMs: 5000,
  });
  assert.equal(endedByDeadline(hung), false);
  assert.ok(performance.now() - started < 1000, "the wait for the cancel is bounded");
});

test("the configured backstop must leave room after the deadline, or the call throws and nothing is sent", async () => {
  const afterMs = 100;
  const least = deadlineBackstopMinMs(afterMs);
  assert.equal(least, afterMs + 2 * CANCEL_BOUND_MS + 1000);
  for (const statementTimeoutMs of [afterMs, afterMs + CANCEL_BOUND_MS + 1000, least - 1]) {
    const { events, pool } = fakePool({});
    await assert.rejects(
      boundedPostgresStatement(pool, "SELECT 1", [], { deadline: { afterMs, cancel: async () => true }, phaseTimeoutMs: 100, statementTimeoutMs }),
      /needs the backstop/u,
      `${statementTimeoutMs}`
    );
    assert.deepEqual(events, [], "no connection was taken: the deadline is never quietly dropped");
  }
  const { pool } = fakePool({});
  const result = await boundedPostgresStatement(pool, "SELECT 1", [], {
    deadline: { afterMs, cancel: async () => true },
    phaseTimeoutMs: 100,
    statementTimeoutMs: least,
  });
  assert.deepEqual(result.rows, [{ n: 1 }], "exactly the minimum is allowed");
});

test("no cancel is asked for after one cancel bound past the deadline, retries included", async () => {
  const afterMs = 20;
  const retryWaitMs = 120;
  let skewMs = 0;
  const asked: number[] = [];
  const fake = fakePool({ statementRunsMs: 5000 });
  const started = performance.now();
  const outcome = boundedPostgresStatement(fake.pool, "SELECT 1", [], {
    deadline: {
      afterMs,
      cancel: async () => {
        asked.push(performance.now() - started);
        return false; // nothing to cancel, or the cap was reached: the helper asks again
      },
    },
    now: () => performance.now() + skewMs,
    phaseTimeoutMs: 2000,
    statementTimeoutMs: deadlineBackstopMinMs(afterMs),
  }).then(
    () => undefined,
    (error: unknown) => error
  );
  await new Promise((resolve) => setTimeout(resolve, retryWaitMs));
  assert.ok(asked.length >= 3, "inside the window the helper keeps asking");
  skewMs = afterMs + CANCEL_BOUND_MS; // the clock now says the window has closed
  await new Promise((resolve) => setTimeout(resolve, retryWaitMs));
  const askedAtClose = asked.length;
  await new Promise((resolve) => setTimeout(resolve, retryWaitMs));
  assert.equal(asked.length, askedAtClose, "after the window no cancel is asked for");
  fake.abort("canceling statement due to statement timeout");
  assert.equal(endedByDeadline(await outcome), false, "the statement's own limit ending it is a failure");
});

test("a cancel is not sent once the cutoff has passed", async () => {
  // Connect resolves after the cutoff: the query is not sent.
  const { client, events } = fakeCancelClient({});
  let cutoffPassed = false;
  const connecting: CancelClient = {
    ...client,
    connect: async () => {
      await client.connect();
      cutoffPassed = true; // the cutoff passed while the connection was being made
    },
  };
  const cancel = cancelOnNewConnection({ options: {} }, { boundMs: 200, newClient: () => connecting });
  assert.equal(await cancel(1, "deadline-c", () => !cutoffPassed), false);
  assert.ok(!events.includes("query"), "no pg_cancel_backend was sent after the cutoff");
  assert.equal(cancelsOpen(), 0);
});

/**
 * A statement run through the real `cancelOnNewConnection` on a fake client, with one injected clock that the client's
 * steps move: `lateQuery` moves it inside the query (the answer is received after the cutoff), `lateClose` inside
 * end() (the answer was received on time and only the close ran late).
 */
async function runWithCancelClient(steps: { lateClose?: boolean; lateQuery?: boolean }) {
  const afterMs = 20;
  const pastCutoffMs = afterMs + CANCEL_BOUND_MS;
  let skewMs = 0;
  const now = () => performance.now() + skewMs;
  const base = fakeCancelClient({}).client;
  const client: CancelClient = {
    ...base,
    end: async () => {
      if (steps.lateClose) {
        skewMs += pastCutoffMs;
      }
      await base.end();
    },
    query: async (text, values) => {
      const answer = await base.query(text, values);
      if (steps.lateQuery) {
        skewMs += pastCutoffMs;
      }
      return answer;
    },
  };
  const fake = fakePool({ statementRunsMs: 5000 });
  const outcome = boundedPostgresStatement(fake.pool, "SELECT 1", [], {
    deadline: { afterMs, cancel: cancelOnNewConnection({ options: {} }, { newClient: () => client, now }) },
    now,
    phaseTimeoutMs: 2000,
    statementTimeoutMs: deadlineBackstopMinMs(afterMs),
  }).then(
    () => undefined,
    (error: unknown) => error
  );
  const settleMs = 150;
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  fake.abort("canceling statement due to user request"); // the statement ends with a 57014 whoever caused it
  return endedByDeadline(await outcome);
}

test("a true received after the cutoff is not ours, and its 57014 is a failure", async () => {
  assert.equal(await runWithCancelClient({ lateQuery: true }), false);
});

test("a true received on time stays ours when only the close runs late", async () => {
  assert.equal(await runWithCancelClient({}), true, "control: everything on time");
  assert.equal(await runWithCancelClient({ lateClose: true }), true, "the receipt was on time; closing the connection late does not undo it");
});

test("the deadline is armed at afterMs on whatever the clock's offset is", async () => {
  const afterMs = 40;
  const offsetMs = 1_000_000;
  const askedAt: number[] = [];
  const fake = fakePool({ statementRunsMs: 5000 });
  const started = performance.now();
  const outcome = boundedPostgresStatement(fake.pool, "SELECT 1", [], {
    deadline: {
      afterMs,
      cancel: async () => {
        askedAt.push(performance.now() - started);
        fake.abort("canceling statement due to user request");
        return true;
      },
    },
    now: () => performance.now() + offsetMs,
    phaseTimeoutMs: 2000,
    statementTimeoutMs: deadlineBackstopMinMs(afterMs),
  }).then(
    () => undefined,
    (error: unknown) => error
  );
  const waitMs = 400;
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  assert.equal(askedAt.length, 1, "the timer fired once, at about afterMs, not at once and not an offset late");
  assert.ok((askedAt[0] ?? 0) >= afterMs - 10 && (askedAt[0] ?? 0) < afterMs + 150, `asked at ${askedAt[0]} ms`);
  assert.equal(endedByDeadline(await outcome), true);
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
    const error = await boundedPostgresStatement(pool, "SELECT 1", [], { deadline: { afterMs: 20, cancel: async () => true }, phaseTimeoutMs: 30, statementTimeoutMs: deadlineBackstopMinMs(20) }).then(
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

/** A cancel client whose steps can be made to hang or fail, that counts what was done to it. */
function fakeCancelClient(options: {
  connect?: "hang" | "fail";
  connectMs?: number;
  destroy?: "throws";
  end?: "hang";
  query?: "hang" | "fail";
  sent?: boolean;
}) {
  const events: string[] = [];
  const never = () => new Promise<never>(() => undefined);
  const client: CancelClient = {
    connect: () => {
      events.push("connect");
      if (options.connectMs !== undefined) {
        const connectMs = options.connectMs;
        return new Promise<void>((resolve) => setTimeout(resolve, connectMs));
      }
      return options.connect === "hang" ? never() : options.connect === "fail" ? Promise.reject(new Error("no connection")) : Promise.resolve();
    },
    destroy: () => {
      events.push("destroy");
      if (options.destroy === "throws") {
        throw new Error("destroy failed");
      }
    },
    end: () => {
      events.push("end");
      return options.end === "hang" ? never() : Promise.resolve();
    },
    query: () => {
      events.push("query");
      return options.query === "hang"
        ? never()
        : options.query === "fail"
          ? Promise.reject(new Error("query failed"))
          : Promise.resolve({ rows: [{ sent: options.sent ?? true }] });
    },
  };
  return { client, events };
}

test("a cancel connection is bounded in every step, destroyed when it is past its bound, and counted until it is gone", async () => {
  const boundMs = 40;
  const run = async (options: Parameters<typeof fakeCancelClient>[0]) => {
    const { client, events } = fakeCancelClient(options);
    const cancel = cancelOnNewConnection({ options: {} }, { boundMs, newClient: () => client });
    const started = performance.now();
    const sent = await cancel(4242, "deadline-x", () => true);
    return { elapsed: performance.now() - started, events, open: cancelsOpen(), sent };
  };
  const fine = await run({});
  assert.deepEqual([fine.sent, fine.events, fine.open], [true, ["connect", "query", "end"], 0]);
  assert.equal((await run({ sent: false })).sent, false, "pg_cancel_backend found nothing: false");
  for (const [name, options] of [
    ["connect hangs", { connect: "hang" }],
    ["query hangs", { query: "hang" }],
    ["connect fails", { connect: "fail" }],
    ["query fails", { query: "fail" }],
  ] as const) {
    const outcome = await run(options);
    assert.equal(outcome.sent, false, name);
    assert.ok(outcome.events.includes("destroy"), `${name}: the client is destroyed`);
    assert.ok(!outcome.events.includes("end"), `${name}: no polite close of a client that is past its bound`);
    assert.ok(outcome.elapsed < boundMs * 10, `${name}: bounded`);
    assert.equal(outcome.open, 0, `${name}: the connection is no longer counted`);
  }
  const closing = await run({ end: "hang" });
  assert.equal(closing.sent, true, "the cancel was sent before the close hung");
  assert.ok(closing.events.includes("destroy"), "a close that hangs ends in a destroyed client");
  assert.equal(closing.open, 0);
});

test("no more cancel connections are open than the process cap, and a refused cancel creates none", async () => {
  const created: string[] = [];
  const cancel = cancelOnNewConnection(
    { options: {} },
    {
      boundMs: 60,
      newClient: () => {
        created.push("client");
        return fakeCancelClient({ connect: "hang" }).client;
      },
    }
  );
  const calls = Array.from({ length: MAX_CANCELS_IN_FLIGHT + 3 }, () => cancel(1, "deadline-y", () => true));
  assert.equal(cancelsOpen(), MAX_CANCELS_IN_FLIGHT, "the cap is reached and held");
  assert.equal(created.length, MAX_CANCELS_IN_FLIGHT, "the calls over the cap opened no connection");
  assert.deepEqual(await Promise.all(calls), calls.map(() => false));
  assert.equal(cancelsOpen(), 0, "every connection is gone once its bound has passed");
});

test("the count of open cancel connections goes down exactly once on every path, even when the factory or destroy throws", async () => {
  const boundMs = 40;
  const throwingFactory = cancelOnNewConnection(
    { options: {} },
    {
      boundMs,
      newClient: () => {
        throw new Error("no client could be made");
      },
    }
  );
  for (let attempt = 0; attempt < MAX_CANCELS_IN_FLIGHT * 3; attempt += 1) {
    assert.equal(await throwingFactory(1, "deadline-z", () => true), false);
    assert.equal(cancelsOpen(), 0, "a factory that throws leaves nothing counted, however often it fails");
  }
  // A destroy that throws: the connection is treated as closed and the count still goes down once.
  const { client, events } = fakeCancelClient({ connect: "hang", destroy: "throws" });
  const cancel = cancelOnNewConnection({ options: {} }, { boundMs, newClient: () => client });
  assert.equal(await cancel(1, "deadline-z", () => true), false);
  assert.equal(cancelsOpen(), 0);
  assert.equal(events.filter((event) => event === "destroy").length, 1, "destroy is called once, whatever it does");
  // Many failures in a row never use up the cap.
  for (let attempt = 0; attempt < MAX_CANCELS_IN_FLIGHT * 3; attempt += 1) {
    const failing = fakeCancelClient({ destroy: "throws", query: "fail" });
    assert.equal(await cancelOnNewConnection({ options: {} }, { boundMs, newClient: () => failing.client })(1, "deadline-z", () => true), false);
  }
  assert.equal(cancelsOpen(), 0);
  const { client: fine } = fakeCancelClient({});
  assert.equal(await cancelOnNewConnection({ options: {} }, { boundMs, newClient: () => fine })(1, "deadline-z", () => true), true, "the cap is still free");
});

test("one deadline covers the whole cancel: what connect and query use is taken from the close", async () => {
  const boundMs = 120;
  const connectMs = 70;
  const { client, events } = fakeCancelClient({ connectMs, end: "hang" });
  const cancel = cancelOnNewConnection({ options: {} }, { boundMs, newClient: () => client });
  const started = performance.now();
  const sent = await cancel(1, "deadline-w", () => true);
  const took = performance.now() - started;
  assert.equal(sent, true, "the cancel was sent before the close hung");
  assert.ok(took < boundMs + 60, `the whole cancel took ${Math.round(took)} ms against a bound of ${boundMs}, not connect plus a fresh bound`);
  assert.ok(events.includes("destroy"), "the close that ran out of time ended in destroy");
  assert.equal(cancelsOpen(), 0);
});
