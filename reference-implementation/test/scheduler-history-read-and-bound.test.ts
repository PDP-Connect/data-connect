// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { SOURCE_HISTORY_ROWS } from "../runtime/scheduler-backoff.ts";
import type { RunRecord } from "../runtime/scheduler-domain-types.ts";
import { createScheduler } from "./helpers/bundled-launch-admission.ts";

const INTERVAL_MS = 60_000;

/** Timers the test fires itself, so it never waits for a clock. */
function manualIntervals() {
  const active = new Set<() => void>();
  return {
    clearInterval: ((timer: unknown) => {
      active.delete(timer as () => void);
    }) as typeof globalThis.clearInterval,
    fire: () => {
      for (const callback of [...active]) {
        callback();
      }
    },
    setInterval: ((callback: () => void) => {
      active.add(callback);
      return callback as unknown as ReturnType<typeof globalThis.setInterval>;
    }) as typeof globalThis.setInterval,
  };
}

async function settle(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 1000 && !done(); turn += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each turn lets the scheduler's pending work go on
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(done(), "the scheduler did not get there");
}

const schedule = {
  connectorId: "invented",
  connectorInstanceId: "invented-source",
  connectorPath: "/nonexistent",
  intervalMs: INTERVAL_MS,
  manifest: { connector_id: "invented", streams: [] },
  ownerSubjectId: "invented-owner",
  ownerToken: "invented-token",
};

type SchedulerStore = NonNullable<Parameters<typeof createScheduler>[0]["schedulerStore"]>;

function store(overrides: Partial<SchedulerStore>): SchedulerStore {
  return {
    appendRunHistory: async () => undefined,
    deleteActiveRun: async () => undefined,
    listLastRunTimes: async () => [],
    listRunHistory: async () => [],
    upsertActiveRun: async () => true,
    upsertLastRunTime: async () => undefined,
    ...overrides,
  };
}

function scheduler(options: Record<string, unknown>) {
  return createScheduler({
    connectors: [schedule],
    getState: async () => null,
    onInteraction: async () => {
      throw new Error("no run is expected to ask");
    },
    rsUrl: "http://127.0.0.1:0",
    setState: async () => undefined,
    ...options,
  } as Parameters<typeof createScheduler>[0]);
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** A clock the test moves. Timers fire in the order they come due, so nothing waits for real time. */
function fakeClock() {
  const startMs = Date.now();
  let nowMs = startMs;
  const timers = new Set<{ callback: () => void; dueMs: number; everyMs: number }>();
  const flush = async () => {
    for (let turn = 0; turn < 20; turn += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each turn lets the scheduler's pending work go on
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return {
    clearInterval: ((timer: unknown) => {
      timers.delete(timer as never);
    }) as typeof globalThis.clearInterval,
    elapsedMs: () => nowMs - startMs,
    flush,
    now: () => nowMs,
    setInterval: ((callback: () => void, everyMs: number) => {
      const timer = { callback, dueMs: nowMs + everyMs, everyMs };
      timers.add(timer);
      return timer as unknown as ReturnType<typeof globalThis.setInterval>;
    }) as typeof globalThis.setInterval,
    startMs,
    sleepUntil(elapsed: number) {
      nowMs = startMs + elapsed;
      for (const timer of timers) timer.dueMs = Math.max(timer.dueMs, nowMs);
    },
    /** Moves to `elapsed` after the start. */
    async to(elapsed: number) {
      await flush();
      for (;;) {
        const next = [...timers].sort((a, b) => a.dueMs - b.dueMs)[0];
        if (!next || next.dueMs > startMs + elapsed) {
          break;
        }
        nowMs = next.dueMs;
        next.dueMs += next.everyMs;
        next.callback();
        // biome-ignore lint/performance/noAwaitInLoops: one timer at a time
        await flush();
      }
      nowMs = startMs + elapsed;
    },
  };
}

/**
 * By default the sources are never ready, so a sync that would start only records a skip. `firstStarts` holds when,
 * after the server started, each source first came that far.
 */
function scheduledSources(
  intervalsByKey: Record<string, number>,
  schedulerStore: (clock: ReturnType<typeof fakeClock>) => SchedulerStore,
  options: (clock: ReturnType<typeof fakeClock>) => Record<string, unknown> = () => ({})
) {
  const clock = fakeClock();
  const firstStarts = new Map<string, number>();
  const subject = scheduler({
    clearInterval: clock.clearInterval,
    connectors: Object.entries(intervalsByKey).map(([key, intervalMs]) => ({
      ...schedule,
      connectorInstanceId: key,
      intervalMs,
    })),
    now: clock.now,
    readinessChecker: (source: { connectorInstanceId: string }) => {
      if (!firstStarts.has(source.connectorInstanceId)) {
        firstStarts.set(source.connectorInstanceId, clock.elapsedMs());
      }
      return { ready: false, reason: "invented" };
    },
    schedulerStore: schedulerStore(clock),
    setInterval: clock.setInterval,
    ...options(clock),
  });
  return { clock, firstStarts, subject };
}

test("a history read that fails twice and then works is used before anything is scheduled", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const readAt: number[] = [];
  const { clock, firstStarts, subject } = scheduledSources({ source: MINUTE }, (time) =>
    store({
      listRunHistory: () => {
        readAt.push(time.elapsedMs());
        return readAt.length <= 2 ? Promise.reject(new Error("invented read failure")) : Promise.resolve([]);
      },
    })
  );
  t.after(() => subject.stop());

  subject.start();
  await clock.to(10 * MINUTE);

  assert.equal(readAt.length, 3, "once it is read, it is not read again");
  const [first = 0, second = 0, third = 0] = readAt;
  assert.ok(third - second > second - first, `each pause is longer than the one before: ${readAt.join(", ")}`);
  assert.equal(firstStarts.get("source"), third, "nothing starts before the history is there");
  assert.match(String(logged.mock.calls.at(-1)?.arguments[0]), /has been read/u);
});

test("a history that can never be read still lets each source check readiness at its own interval", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const { clock, firstStarts, subject } = scheduledSources({ quick: 10 * MINUTE, slow: 30 * MINUTE }, () =>
    store({ listRunHistory: () => Promise.reject(new Error("invented read failure")) })
  );
  t.after(() => subject.stop());
  const lines = () => logged.mock.calls.map((call) => String(call.arguments[0]));

  subject.start();
  await clock.to(5 * MINUTE - SECOND);
  assert.ok(lines().every((line) => line.includes("Nothing is scheduled yet")), lines().join("\n"));
  await clock.to(10 * MINUTE - SECOND);
  assert.equal(firstStarts.size, 0, "each source waits its own interval, counted from the start of the server");
  assert.ok(lines().some((line) => line.includes("Scheduled syncs start without it")));
  assert.match(lines().at(-1) ?? "", /Scheduled syncs go on without it/u);

  await clock.to(40 * MINUTE);
  assert.equal(firstStarts.get("quick"), 10 * MINUTE);
  assert.equal(firstStarts.get("slow"), 30 * MINUTE);
});

test("a history that comes back later is read in the background and used", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  let back = false;
  const { clock, firstStarts, subject } = scheduledSources({ quick: 10 * MINUTE, slow: 30 * MINUTE }, (time) => {
    const ranAt = () => time.startMs + 19 * MINUTE;
    return store({
      listLastRunTimes: async () => [
        {
          connector_id: schedule.connectorId,
          connector_instance_id: "slow",
          last_run_time_ms: ranAt(),
          updated_at: new Date(ranAt()).toISOString(),
        },
      ],
      listRunHistory: () =>
        back
          ? Promise.resolve([
              {
                attempt: 0,
                completedAt: new Date(ranAt()).toISOString(),
                connectorId: schedule.connectorId,
                connectorInstanceId: "slow",
                recordsEmitted: 0,
                runId: "stored-run",
                source: { id: schedule.connectorId, kind: "connector" },
                startedAt: new Date(ranAt()).toISOString(),
                status: "succeeded",
              },
            ] as unknown as Awaited<ReturnType<SchedulerStore["listRunHistory"]>>)
          : Promise.reject(new Error("invented read failure")),
    });
  });
  t.after(() => subject.stop());

  subject.start();
  await clock.to(20 * MINUTE);
  back = true;
  await clock.to(40 * MINUTE);

  assert.equal(firstStarts.get("quick"), 10 * MINUTE);
  assert.equal(firstStarts.get("slow"), undefined, "the stored last run holds it back once it can be read");
  assert.deepEqual(
    subject.getHistory().map((record) => [record.connectorInstanceId, record.status]),
    [
      ["slow", "succeeded"],
      ["quick", "skipped"],
    ],
    "the stored entry goes before what was recorded meanwhile"
  );
  assert.match(String(logged.mock.calls.at(-1)?.arguments[0]), /has been read/u);
  await clock.to(50 * MINUTE);
  assert.equal(firstStarts.get("slow"), 49 * MINUTE);
});

const unreadable = () => store({ listRunHistory: () => Promise.reject(new Error("invented read failure")) });

test("a stop right after a start leaves nothing waiting", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const { clock, firstStarts, subject } = scheduledSources({ source: MINUTE }, unreadable);

  subject.start();
  await subject.stop();
  await clock.to(20 * MINUTE);

  assert.deepEqual(
    logged.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("start without it")),
    []
  );
  assert.equal(firstStarts.size, 0);
});

test("with the history unread, a source waits its interval from its newest run, not from the schedule's start", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const day = 24 * 60 * MINUTE;
  const ranBefore: Record<string, number> = { overdue: 2 * day, soon: day - 60 * MINUTE };
  const { clock, firstStarts, subject } = scheduledSources(
    { overdue: day, soon: day },
    unreadable,
    (time) => ({
      getHistoryImport: (key: string) => [
        {
          askedPerson: false,
          completedAt: new Date(time.startMs - (ranBefore[key] ?? 0)).toISOString(),
          continuation: null,
          recoveryOnly: false,
          status: "failed",
          terminalReason: null,
        },
      ],
    })
  );
  t.after(() => subject.stop());

  subject.start();
  await clock.to(2 * 60 * MINUTE);

  assert.equal(firstStarts.get("overdue"), 5 * MINUTE, "due as soon as the schedule runs without the history");
  assert.equal(firstStarts.get("soon"), 60 * MINUTE);
});

test("the run history in memory keeps only the newest entries for each source", async (t) => {
  const intervals = manualIntervals();
  const recorded: RunRecord[] = [];
  let checks = 0;
  let clock = Date.now();
  const subject = scheduler({
    ...intervals,
    // A recorded skip counts as the source's last run, so each look at the clock is one interval later.
    now: () => {
      clock += INTERVAL_MS * 2;
      return clock;
    },
    onRunComplete: (record: RunRecord) => recorded.push(record),
    // A new reason each time, so that each check records one skip.
    readinessChecker: () => {
      checks += 1;
      return { ready: false, reason: `invented reason ${checks}` };
    },
  });
  t.after(() => subject.stop());

  subject.start();
  await settle(() => {
    if (recorded.length > SOURCE_HISTORY_ROWS) {
      return true;
    }
    intervals.fire();
    return false;
  });

  assert.deepEqual(subject.getHistory(), recorded.slice(-SOURCE_HISTORY_ROWS));
});

test("a stuck start cannot prevent other launches on boot or bunch them on wake", async (t) => {
  const starts: [string, number][] = [];
  const { clock, subject } = scheduledSources({ a: MINUTE, b: MINUTE, c: MINUTE }, () => store({}), time => ({
    readinessChecker: (source: { connectorInstanceId: string }) =>
      source.connectorInstanceId === "a" ? new Promise(() => {}) : { ready: true },
    runManagedConnectorViaController: async (_: string, options: {
      connectorInstanceId: string; beforeScheduledStart: () => Promise<boolean>;
    }) => {
      assert.ok(await options.beforeScheduledStart());
      starts.push([options.connectorInstanceId, time.elapsedMs()]);
      return { status: "succeeded", run_id: "done", trace_id: "trace" };
    },
    dispatchLivenessCeilingMs: 0,
  }));
  t.after(() => subject.stop());
  subject.start();
  await clock.to(10 * SECOND);
  assert.deepEqual(starts, [["b", 0], ["c", SECOND]]);
  starts.length = 0;
  clock.sleepUntil(60 * MINUTE);
  await clock.to(60 * MINUTE + 10 * SECOND);
  assert.deepEqual(starts, [["b", 60 * MINUTE], ["c", 60 * MINUTE + SECOND]]);
});

test("automatic launches stay a second apart when slow preparation ends together", async (t) => {
  const launches: number[] = [];
  let ready!: () => void;
  const barrier = new Promise<void>(resolve => { ready = resolve; });
  const { clock, subject } = scheduledSources({ a: MINUTE, b: MINUTE, c: MINUTE }, () => store({}), time => ({
    readinessChecker: () => ({ ready: true }),
    runManagedConnectorViaController: async (_: string, options: { beforeScheduledStart?: () => Promise<boolean> }) => {
      await barrier;
      if (options.beforeScheduledStart && !(await options.beforeScheduledStart())) {
        return { run_id: "dropped", status: "not_started", trace_id: "trace" };
      }
      launches.push(time.elapsedMs());
      return new Promise(() => {});
    },
  }));
  t.after(() => subject.stop());
  subject.start();
  await clock.to(5 * SECOND);
  ready();
  await clock.to(5 * SECOND + 999);
  assert.deepEqual(launches, [5 * SECOND]);
  await clock.to(6 * SECOND);
  assert.deepEqual(launches, [5 * SECOND, 6 * SECOND]);
  await subject.stop();
  await clock.to(8 * SECOND);
  assert.equal(launches.length, 2, "stop cancels the final waiting launch");
});

test("a browser already queued under an unchanged schedule can launch after a refresh", async () => {
  let promoted: (() => Promise<boolean>) | undefined;
  const { clock, subject } = scheduledSources({ a: MINUTE, b: MINUTE }, () => store({
    getSchedule: key => ({
      connector_id: "invented", connector_instance_id: key, generation: "same", enabled: true,
      created_at: "2026-01-01", updated_at: "2026-01-01", interval_seconds: 60, jitter_seconds: 0,
    }),
  }), () => ({
    readinessChecker: () => ({ ready: true }),
    runManagedConnectorViaController: async (_: string, options: { beforeScheduledStart?: () => Promise<boolean> }) => {
      promoted = options.beforeScheduledStart;
      return { run_id: "waiting", status: "waiting_for_browser_surface", trace_id: "trace" };
    },
  }));
  subject.start();
  await clock.flush();
  subject.retire();
  assert.ok(promoted);
  assert.equal(await promoted(), true);
});
