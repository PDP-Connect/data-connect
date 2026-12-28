// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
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

test("a failed first read of the run history is read again before anything is scheduled", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const intervals = manualIntervals();
  let reads = 0;
  let ticks = 0;
  const subject = scheduler({
    ...intervals,
    onDispatchSettled: () => {
      ticks += 1;
    },
    schedulerStore: store({
      listLastRunTimes: async () => [
        {
          connector_id: schedule.connectorId,
          connector_instance_id: schedule.connectorInstanceId,
          last_run_time_ms: Date.now(),
          updated_at: new Date().toISOString(),
        },
      ],
      listRunHistory: () => {
        reads += 1;
        return reads === 1 ? Promise.reject(new Error("invented read failure")) : Promise.resolve([]);
      },
    }),
  });
  t.after(() => subject.stop());

  subject.start();
  await settle(() => reads === 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ticks, 0, "nothing is scheduled without the history");

  intervals.fire();
  await settle(() => ticks === 1);
  assert.equal(reads, 2);
  assert.deepEqual(subject.getHistory(), [], "the source just ran, so nothing starts");
});
