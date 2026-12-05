// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { closeStartedServerStorage } from "../server/index.ts";
import { PairwiseWorkTracker } from "../server/pairwise-as-bindings.ts";

const deferred = () => {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

test("draining waits for tracked work that is still writing", async () => {
  const tracker = new PairwiseWorkTracker();
  const write = deferred();
  tracker.track(write.promise);
  let drained = false;
  const drain = tracker.drain(1000).then(() => {
    drained = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false, "not drained while a write is pending");
  write.release();
  await drain;
  assert.equal(drained, true);
});

test("draining rejects, naming the work, when a write outlasts the deadline", async () => {
  const tracker = new PairwiseWorkTracker();
  const write = deferred();
  tracker.track(write.promise);
  await assert.rejects(tracker.drain(20), /pairwise identity backfill did not stop within 20ms/u);
  write.release();
  await tracker.drain(1000);
});

test("work that failed is not left tracked", async () => {
  const tracker = new PairwiseWorkTracker();
  await assert.rejects(tracker.track(Promise.reject(new Error("boom"))), /boom/u);
  await tracker.drain(50);
});

function started(drain: () => Promise<void>, calls: string[]) {
  return {
    abortStartupBackfill: () => void calls.push("abort"),
    drainPairwiseBackfill: async (ms: number) => {
      calls.push(`drain ${ms}`);
      await drain();
    },
  };
}

const deps = (calls: string[]) => ({
  closeDb: () => void calls.push("closeDb"),
  closePostgresStorage: async () => void calls.push("closePostgresStorage"),
  drainConnectorInstanceIndexWork: async () => void calls.push("drain index"),
});

test("an embedded host's storage close aborts, drains the pairwise work, then closes", async () => {
  const calls: string[] = [];
  const outcome = await closeStartedServerStorage(started(async () => undefined, calls), deps(calls));
  assert.deepEqual(outcome, { closed: true });
  assert.deepEqual(calls, ["abort", "drain 2000", "drain index", "closePostgresStorage", "closeDb"]);
});

test("an embedded host's storage close is skipped, and logged, when a pairwise write outlasts the deadline", async () => {
  const calls: string[] = [];
  const logged: unknown[] = [];
  const outcome = await closeStartedServerStorage(
    started(async () => {
      throw new Error("pairwise identity backfill did not stop within 2000ms");
    }, calls),
    { ...deps(calls), onDrainTimeout: (err) => void logged.push(err) }
  );
  assert.equal(outcome.closed, false);
  assert.equal(calls.includes("closeDb") || calls.includes("closePostgresStorage"), false);
  assert.equal(logged.length, 1);
});
