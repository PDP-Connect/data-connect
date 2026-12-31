// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { createTurns, mapWithConcurrency } from "../server/concurrency.ts";
import { withPostgresAppRecordListTurn } from "../server/postgres-record-list-admission.ts";

test("mapWithConcurrency preserves order, bounds concurrency, and accepts undefined values", async () => {
  let peakInFlight = 0;
  const result = await mapWithConcurrency(
    ["a", undefined, "c"],
    2,
    async (item, index) => {
      await new Promise((resolve) => setTimeout(resolve, index === 0 ? 5 : 1));
      return item === null || item === undefined ? `missing-${index}` : `${item}-${index}`;
    },
    {
      onInFlightChange: (inFlight) => {
        peakInFlight = Math.max(peakInFlight, inFlight);
      },
    }
  );

  assert.deepEqual(result, ["a-0", "missing-1", "c-2"]);
  assert.ok(peakInFlight > 1, `expected overlapping work, saw peak ${peakInFlight}`);
  assert.ok(peakInFlight <= 2, `expected bounded work, saw peak ${peakInFlight}`);
});

test("mapWithConcurrency reports the lowest input-index failure deterministically", async () => {
  const firstError = new Error("first binding failed slowly");
  const laterError = new Error("later binding failed quickly");

  await assert.rejects(
    () =>
      mapWithConcurrency([0, 1, 2], 3, async (item) => {
        if (item === 0) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw firstError;
        }
        if (item === 1) {
          throw laterError;
        }
        return item;
      }),
    firstError
  );
});

test("createTurns runs the work of one line in order, never more than the limit, and goes on after a failure", async () => {
  const inTurn = createTurns(2)();
  const started: number[] = [];
  let running = 0;
  let most = 0;
  const work = (index: number) =>
    inTurn(async () => {
      started.push(index);
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      if (index === 1) throw new Error("one failed");
      return index;
    });
  const first = await Promise.allSettled([0, 1, 2, 3, 4].map(work));
  assert.deepEqual(first.map((result) => result.status), ["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled"]);
  assert.deepEqual(started, [0, 1, 2, 3, 4]);
  assert.equal(most, 2);
  // The places are free again.
  most = 0;
  assert.deepEqual(await Promise.all([5, 6, 7].map(work)), [5, 6, 7]);
  assert.equal(most, 2);
});

test("one app can use two list turns while other apps share the rest of the four turns", async () => {
  const started: string[] = [];
  const release: Array<() => void> = [];
  const holds = Array.from({ length: 6 }, () => new Promise<void>((resolve) => { release.push(resolve); }));
  const work = ["a1", "a2", "a3", "b1", "b2", "c1"].map((id, index) =>
    withPostgresAppRecordListTurn(id[0] ?? null, async () => {
      started.push(id);
      await holds[index];
    }),
  );
  try {
    assert.deepEqual(started, ["a1", "a2", "b1", "b2"]);
    release[0]?.();
    await work[0];
    assert.deepEqual(started, ["a1", "a2", "b1", "b2", "c1"]);
  } finally {
    for (const allow of release) allow();
    await Promise.all(work);
  }
  assert.deepEqual(started, ["a1", "a2", "b1", "b2", "c1", "a3"]);
});
