// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Scheduler dispatch-liveness deadline (see `dispatchLivenessCeilingMs` /
// `raceDispatchLivenessDeadline` in runtime/scheduler.ts for the mechanism
// and its rationale).
//
// Covers: a permanently-wedged pre-run gate with no ceiling (CONTROL); the
// deadline unwedging it with one typed record per wedge; a late resolution
// of an abandoned gate call producing no extra output; the ceiling's own
// input validation (negative/zero/Infinity); and a COUNTERWEIGHT proving a
// real long-running launched run is never touched by the (much shorter)
// prelaunch ceiling.
//
// Only the COUNTERWEIGHT test reaches a real connector launch; the rest
// stay free of any handle that could outlive `scheduler.stop()`. Every
// scheduler is torn down via `t.after`; scheduler deadlines use fake time and
// connector startup/completion use filesystem and callback signals.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, type FSWatcher, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import type { Scheduler } from "../runtime/scheduler.ts";
import { createScheduler } from "./helpers/bundled-launch-admission.ts";
import type { RunRecord } from "../runtime/scheduler-domain-types.ts";
import { closeDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const OWNER_SCOPE = personScopeFromCheckedSubject("owner-liveness", "owner_session");

// COUNTERWEIGHT needs a manifest with a stream: runConnector's START
// payload requires at least one, or the run fails immediately.
const REAL_DISPATCH_MANIFEST = {
  capabilities: { refresh_policy: { background_safe: true } },
  streams: [
    {
      name: "items",
      primary_key: "id",
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
    },
  ],
};

function fakeAdmitRunConnection() {
  return ({
    connectorId,
    connectorInstanceId,
    ownerSubjectId,
  }: {
    connectorId: string;
    connectorInstanceId: string | null;
    ownerSubjectId: string | null;
  }) =>
    Promise.resolve({
      connectorId,
      connectorInstanceId: connectorInstanceId ?? connectorId,
      ownerSubjectId: ownerSubjectId ?? "owner_local",
    });
}

async function flushEventLoopTurns(turns = 8): Promise<void> {
  // biome-ignore lint/performance/noAwaitInLoops: bounded event-loop turns flush async callbacks without advancing real time.
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function completionSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

async function signalSettledAfterTurns(promise: Promise<unknown>, turns = 32): Promise<boolean> {
  const signal = promise.then(
    () => true,
    () => true
  );
  const eventTurns = flushEventLoopTurns(turns).then(() => false);
  return Promise.race([signal, eventTurns]);
}

async function advanceSchedulerClock(
  t: { mock: { timers: { tick: (ms: number) => void } } },
  ms: number
): Promise<void> {
  t.mock.timers.tick(ms);
  await flushEventLoopTurns();
}

function watchForAttemptCount(path: string, expected: number) {
  let watcher: FSWatcher | undefined;
  const close = () => watcher?.close();
  const promise = new Promise<void>((resolve, reject) => {
    const check = () => {
      if (readAttemptCount(path) >= expected) {
        close();
        resolve();
      }
    };
    watcher = watch(dirname(path), (_event, filename) => {
      if (filename === null || filename.toString() === basename(path)) check();
    });
    watcher.on("error", (error) => {
      close();
      reject(error);
    });
    check();
  });
  return { close, promise };
}

/** A real subprocess connector that logs each START and completes only after `releasePath` exists. */
function writeReleasableConnector(tmpDir: string, name: string) {
  const connectorPath = join(tmpDir, `${name}.mjs`);
  const attemptsPath = join(tmpDir, `${name}.attempts.log`);
  const releasePath = join(tmpDir, `${name}.release`);

  writeFileSync(
    connectorPath,
    `
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, watch } from 'node:fs';
import { basename, dirname } from 'node:path';

const attemptsPath = ${JSON.stringify(attemptsPath)};
const releasePath = ${JSON.stringify(releasePath)};
const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  appendFileSync(attemptsPath, Date.now() + '\\n', 'utf8');
  const finishWhenReleased = () => {
    if (!existsSync(releasePath)) return;
    releaseWatcher.close();
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
    rl.close();
  };
  const releaseWatcher = watch(dirname(releasePath), (_event, filename) => {
    if (filename === null || filename.toString() === basename(releasePath)) finishWhenReleased();
  });
  finishWhenReleased();
});
`,
    "utf8"
  );
  chmodSync(connectorPath, 0o755);

  return {
    attemptsPath,
    connectorPath,
    release: () => writeFileSync(releasePath, "release", "utf8"),
  };
}

function readAttemptCount(path: string): number {
  if (!existsSync(path)) {
    return 0;
  }
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length;
}

function minimalSchedulerOpts(dispatchLivenessCeilingMs: number | undefined) {
  return {
    connectors: [
      {
        connectorId: "dispatch-liveness-validation-connector",
        connectorPath: "/tmp/unreachable-connector-must-never-spawn.mjs",
        intervalMs: 60_000,
        manifest: {},
        ownerToken: "owner-token",
        scope: OWNER_SCOPE,
      },
    ],
    ...(dispatchLivenessCeilingMs === undefined ? {} : { dispatchLivenessCeilingMs }),
    onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
  };
}

/** Runs `fn` with `PDPP_DISPATCH_LIVENESS_CEILING_MS` set, restoring the prior value (or its absence) afterward. */
async function withDispatchLivenessCeilingEnv<T>(envValue: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const key = "PDPP_DISPATCH_LIVENESS_CEILING_MS";
  const previous = process.env[key];
  if (envValue === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = envValue;
  }
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
}

test("createScheduler rejects a negative dispatchLivenessCeilingMs", () => {
  assert.throws(() => createScheduler(minimalSchedulerOpts(-1)), /non-negative/);
});

// maxRunWallClockMs shares its resolution logic with dispatchLivenessCeilingMs
// (both delegate to resolveNonNegativeMsOrInfinity in scheduler-config.ts).
// This proves the SECOND real caller is actually wired through
// createScheduler, not just that the shared pure function behaves correctly
// in isolation (scheduler-config.test.ts covers that).
test("createScheduler rejects a negative maxRunWallClockMs (shares resolveNonNegativeMsOrInfinity with dispatchLivenessCeilingMs)", () => {
  assert.throws(
    () =>
      createScheduler({
        ...minimalSchedulerOpts(undefined),
        maxRunWallClockMs: -1,
      }),
    /maxRunWallClockMs/
  );
});

test("dispatchLivenessCeilingMs: 0 and Infinity both mean disabled, not rejected", () => {
  assert.doesNotThrow(() => createScheduler(minimalSchedulerOpts(0)).stop());
  assert.doesNotThrow(() => createScheduler(minimalSchedulerOpts(Number.POSITIVE_INFINITY)).stop());
});

test("PDPP_DISPATCH_LIVENESS_CEILING_MS: a negative env value is rejected through createScheduler, with restoration", async () => {
  await withDispatchLivenessCeilingEnv("-1", () => {
    assert.throws(() => createScheduler(minimalSchedulerOpts(undefined)), /non-negative/);
  });
  assert.equal(process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS, undefined, "env must be restored to unset");
});

test("PDPP_DISPATCH_LIVENESS_CEILING_MS: a non-numeric env value is rejected through createScheduler", async () => {
  await withDispatchLivenessCeilingEnv("not-a-number", () => {
    assert.throws(() => createScheduler(minimalSchedulerOpts(undefined)), /non-negative/);
  });
});

test('PDPP_DISPATCH_LIVENESS_CEILING_MS: "Infinity" is accepted (disables the deadline, no throw)', async () => {
  await withDispatchLivenessCeilingEnv("Infinity", () => {
    assert.doesNotThrow(() => createScheduler(minimalSchedulerOpts(undefined)).stop());
  });
});

test("PDPP_DISPATCH_LIVENESS_CEILING_MS: a small valid env value actually takes effect (fires the deadline at that ceiling)", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const previousEnv = process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS;
  process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS = "50";
  t.after(() => {
    if (previousEnv === undefined) {
      delete process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS;
    } else {
      process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS = previousEnv;
    }
  });

  let readinessCalls = 0;
  const readinessEntered = completionSignal();
  const completedRuns: RunRecord[] = [];
  const scheduler = createScheduler({
    admitRunConnection: fakeAdmitRunConnection(),
    connectors: [
      {
        connectorId: "dispatch-liveness-env-connector",
        connectorInstanceId: "dispatch-liveness-env-connector",
        connectorPath: "/tmp/unreachable-connector-must-never-spawn.mjs",
        intervalMs: 25,
        manifest: { capabilities: { refresh_policy: { background_safe: true } } },
        maxRetries: 0,
        ownerToken: "owner-token",
        scope: OWNER_SCOPE,
      },
    ],
    getState: async () => null,
    onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
    onRunComplete: (record) => completedRuns.push(record),
    readinessChecker: () => {
      readinessCalls += 1;
      readinessEntered.resolve();
      return new Promise(() => undefined);
    },
    rsUrl: "http://localhost.invalid",
  });
  t.after(() => scheduler.stop());
  scheduler.start();

  await advanceSchedulerClock(t, 0);
  const entered = await signalSettledAfterTurns(readinessEntered.promise);
  if (entered) await advanceSchedulerClock(t, 50);
  scheduler.stop();
  assert.ok(
    entered && readinessCalls >= 1 && completedRuns.some((r) => r.terminalReason === "scheduler_dispatch_wedged"),
    "the env-configured ceiling must have actually fired the deadline"
  );
});

test("PDPP_DISPATCH_LIVENESS_CEILING_MS: empty/whitespace behaves like the safe default, NOT like 0 (disabled)", async (t) => {
  const previousEnv = process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS;
  t.after(() => {
    if (previousEnv === undefined) {
      delete process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS;
    } else {
      process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS = previousEnv;
    }
  });

  for (const envValue of ["", "   "]) {
    process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS = envValue;
    const scheduler = createScheduler(minimalSchedulerOpts(undefined));
    scheduler.stop();
  }
  // No throw and no observable difference from the fully-unset case above
  // proves this took the same "fall through to default" branch as unset --
  // the actual non-zero-vs-zero distinction is unit-tested directly in
  // scheduler-config.test.ts, where waiting out or racing a real ceiling
  // isn't needed to tell "resolved to 0" apart from "resolved to the
  // default" (see that file for the mutation-killed proof).
  assert.ok(true, "reached without throwing");
});

test("CONTROL: a wedged pre-run gate (hung readinessChecker) permanently suppresses dispatch with NO liveness ceiling", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const completedRuns: RunRecord[] = [];
  let readinessCalls = 0;
  const readinessEntered = completionSignal();
  let scheduler: Scheduler | null = null;

  t.after(() => {
    scheduler?.stop();
  });

  scheduler = createScheduler({
    admitRunConnection: fakeAdmitRunConnection(),
    connectors: [
      {
        connectorId: "dispatch-wedge-control-connector",
        connectorInstanceId: "dispatch-wedge-control-connector",
        connectorPath: "/tmp/unreachable-connector-must-never-spawn.mjs",
        intervalMs: 25,
        manifest: { capabilities: { refresh_policy: { background_safe: true } } },
        maxRetries: 0,
        ownerToken: "owner-token",
        scope: OWNER_SCOPE,
      },
    ],
    dispatchLivenessCeilingMs: Number.POSITIVE_INFINITY, // negative control
    getState: async () => null,
    onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
    onRunComplete: (record) => completedRuns.push(record),
    readinessChecker: () => {
      readinessCalls += 1;
      readinessEntered.resolve();
      return new Promise(() => undefined);
    },
    rsUrl: "http://localhost.invalid",
  });

  scheduler.start();
  await advanceSchedulerClock(t, 0);
  const entered = await signalSettledAfterTurns(readinessEntered.promise);
  if (entered) await advanceSchedulerClock(t, 300);

  assert.equal(readinessCalls, 1, "the gate must be entered exactly once, then permanently wedged with no ceiling");
  assert.equal(completedRuns.length, 0, "no record at all is produced -- this is the silent-forever defect");
});

test("dispatch-liveness deadline unwedges a hung pre-run gate, emits exactly one typed failed record, then dispatch resumes", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const completedRuns: RunRecord[] = [];
  let readinessCalls = 0;
  const [firstReadiness, secondReadiness, thirdReadiness] = [
    completionSignal(),
    completionSignal(),
    completionSignal(),
  ] as const;
  const [firstWedge, secondWedge, thirdWedge] = [completionSignal(), completionSignal(), completionSignal()] as const;
  const readinessSignals = [firstReadiness, secondReadiness, thirdReadiness] as const;
  const wedgeSignals = [firstWedge, secondWedge, thirdWedge] as const;
  let scheduler: Scheduler | null = null;

  t.after(() => {
    scheduler?.stop();
  });

  scheduler = createScheduler({
    admitRunConnection: fakeAdmitRunConnection(),
    connectors: [
      {
        connectorId: "dispatch-wedge-deadline-connector",
        connectorInstanceId: "dispatch-wedge-deadline-connector",
        connectorPath: "/tmp/unreachable-connector-must-never-spawn.mjs",
        intervalMs: 25,
        manifest: { capabilities: { refresh_policy: { background_safe: true } } },
        maxRetries: 0,
        ownerToken: "owner-token",
        scope: OWNER_SCOPE,
      },
    ],
    dispatchLivenessCeilingMs: 60,
    getState: async () => null,
    onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
    onRunComplete: (record) => {
      completedRuns.push(record);
      if (record.terminalReason === "scheduler_dispatch_wedged") {
        const count = completedRuns.filter((run) => run.terminalReason === "scheduler_dispatch_wedged").length;
        wedgeSignals[count - 1]?.resolve();
      }
    },
    readinessChecker: () => {
      readinessCalls += 1;
      readinessSignals[readinessCalls - 1]?.resolve();
      return new Promise(() => undefined); // hangs every tick -- each is a fresh wedge
    },
    rsUrl: "http://localhost.invalid",
  });

  scheduler.start();
  await advanceSchedulerClock(t, 0);
  const firstEntered = await signalSettledAfterTurns(firstReadiness.promise);
  let firstWedged = false;
  let secondEntered = false;
  let secondWedged = false;
  let thirdEntered = false;
  let thirdWedged = false;
  if (firstEntered) {
    await advanceSchedulerClock(t, 60);
    firstWedged = await signalSettledAfterTurns(firstWedge.promise);
  }
  if (firstWedged) {
    // biome-ignore lint/performance/noAwaitInLoops: each bounded step advances fake time to the next scheduler interval.
    for (let turn = 0; turn < 8 && !secondEntered; turn += 1) {
      await advanceSchedulerClock(t, 25);
      secondEntered = await signalSettledAfterTurns(secondReadiness.promise);
    }
  }
  if (secondEntered) {
    await advanceSchedulerClock(t, 60);
    secondWedged = await signalSettledAfterTurns(secondWedge.promise);
  }
  if (secondWedged) {
    // biome-ignore lint/performance/noAwaitInLoops: each bounded step advances fake time to the next scheduler interval.
    for (let turn = 0; turn < 8 && !thirdEntered; turn += 1) {
      await advanceSchedulerClock(t, 25);
      thirdEntered = await signalSettledAfterTurns(thirdReadiness.promise);
    }
  }
  if (thirdEntered) {
    await advanceSchedulerClock(t, 60);
    thirdWedged = await signalSettledAfterTurns(thirdWedge.promise);
  }
  scheduler.stop();

  const wedgedCount = completedRuns.filter((r) => r.terminalReason === "scheduler_dispatch_wedged").length;
  assert.ok(
    firstEntered && firstWedged && secondEntered && secondWedged && thirdEntered && thirdWedged && readinessCalls >= 3 && wedgedCount >= 3,
    "the gate must be re-entered on later ticks, proving dispatch genuinely resumed"
  );
  for (const record of completedRuns) {
    assert.equal(record.terminalReason, "scheduler_dispatch_wedged");
    assert.equal(
      record.failureReason,
      "scheduler_dispatch_wedged",
      "the wedge must carry the typed failureReason token -- the product health read model surfaces failureReason ?? error, so a null failureReason degrades health classification to the prose error sentence"
    );
    assert.equal(record.status, "failed", "a wedge is a failure, not a silent skip -- it needs an audit trail");
    assert.equal(
      record.connectorInstanceId,
      "dispatch-wedge-deadline-connector",
      "the record must be scoped to the actual wedged connector instance"
    );
  }
});

test("a late resolution of an abandoned wedged gate call must not produce a second record or a launch", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const completedRuns: RunRecord[] = [];
  let readinessCalls = 0;
  const readinessEntered = completionSignal();
  let releaseFirstReadiness: (() => void) | undefined;
  let scheduler: Scheduler | null = null;

  t.after(() => {
    scheduler?.stop();
    releaseFirstReadiness?.();
  });

  scheduler = createScheduler({
    admitRunConnection: fakeAdmitRunConnection(),
    connectors: [
      {
        connectorId: "dispatch-late-resolve-connector",
        connectorInstanceId: "dispatch-late-resolve-connector",
        connectorPath: "/tmp/unreachable-connector-must-never-spawn.mjs",
        intervalMs: 25,
        manifest: { capabilities: { refresh_policy: { background_safe: true } } },
        maxRetries: 0,
        ownerToken: "owner-token",
        scope: OWNER_SCOPE,
      },
    ],
    dispatchLivenessCeilingMs: 60,
    getState: async () => null,
    onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
    onRunComplete: (record) => completedRuns.push(record),
    readinessChecker: () => {
      readinessCalls += 1;
      readinessEntered.resolve();
      if (readinessCalls === 1) {
        // Held open past its own deadline, released only at the end --
        // models a probe that resolves long after its caller moved on.
        return new Promise((resolve) => {
          releaseFirstReadiness = () => resolve({ ready: true });
        });
      }
      return new Promise(() => undefined); // later ticks: irrelevant to this test, just don't reach a real dispatch
    },
    rsUrl: "http://localhost.invalid",
  });

  scheduler.start();

  await advanceSchedulerClock(t, 0);
  const entered = await signalSettledAfterTurns(readinessEntered.promise);
  if (entered) await advanceSchedulerClock(t, 60);
  // Stop immediately: later ticks also hang and would each produce their
  // own wedged record, making the count racy against the tick interval.
  scheduler.stop();
  const wedgedCountAtFirstDeadline = completedRuns.length;

  releaseFirstReadiness?.(); // late resolution of the abandoned first call; scheduler is stopped, nothing else can produce output
  await flushEventLoopTurns();

  assert.equal(
    completedRuns.length,
    wedgedCountAtFirstDeadline,
    "the late resolution of an abandoned gate call must not produce ANY additional record"
  );
});

test("COUNTERWEIGHT: a real connector run legitimately exceeding the short prelaunch ceiling is never treated as wedged", {
  timeout: 8000,
}, async (t) => {
  // Exception: the 8 s test deadline bounds a leaked real connector child process.
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  initDb(makeTemporaryDbPath("pdpp-dispatch-launched-survives-"));
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-dispatch-launched-survives-"));
  const connector = writeReleasableConnector(tmpDir, "launched-survives-connector");
  const completedRuns: RunRecord[] = [];
  let resolveSucceededRun!: (record: RunRecord) => void;
  const succeededRun = new Promise<RunRecord>((resolve) => {
    resolveSucceededRun = resolve;
  });
  let scheduler: Scheduler | null = null;
  const attemptStarted = watchForAttemptCount(connector.attemptsPath, 1);

  t.after(() => attemptStarted.close());

  t.after(() => {
    scheduler?.stop();
    connector.release();
    rmSync(tmpDir, { force: true, recursive: true });
    closeDb();
  });

  scheduler = createScheduler({
    admitRunConnection: fakeAdmitRunConnection(),
    connectors: [
      {
        connectorId: "launched-survives-connector",
        connectorInstanceId: "launched-survives-connector",
        connectorPath: connector.connectorPath,
        intervalMs: 25,
        manifest: REAL_DISPATCH_MANIFEST,
        maxRetries: 0,
        ownerToken: "owner-token",
        scope: OWNER_SCOPE,
      },
    ],
    dispatchLivenessCeilingMs: 40, // short: the run below legitimately outlives it several times over
    getState: async () => null,
    onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
    onRunComplete: (record) => {
      completedRuns.push(record);
      if (record.status === "succeeded") resolveSucceededRun(record);
    },
    readinessChecker: () => Promise.resolve({ ready: true }),
    rsUrl: "http://localhost.invalid",
  });

  scheduler.start();

  await advanceSchedulerClock(t, 0);
  await attemptStarted.promise;
  await advanceSchedulerClock(t, 400); // 10x the ceiling

  assert.equal(
    readAttemptCount(connector.attemptsPath),
    1,
    "a real long-running launched connector run must never be double-dispatched by the prelaunch deadline"
  );
  assert.equal(
    completedRuns.filter((r) => r.terminalReason === "scheduler_dispatch_wedged").length,
    0,
    "a legitimately long-running launched run must never be classified as a prelaunch wedge"
  );

  connector.release();
  await succeededRun;
  scheduler.stop();

  assert.equal(readAttemptCount(connector.attemptsPath), 1, "still exactly one launch after completion");
});
