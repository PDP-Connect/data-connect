// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createLiveness, FROZEN_AFTER_MS, observeLiveness } from "./stream-liveness.ts";

function run(samples: { atMs: number; online?: boolean; pulse: number | null }[]) {
  let state = createLiveness();
  return samples.map((sample) => {
    const step = observeLiveness(state, { online: true, ...sample });
    state = step.state;
    return step.live;
  });
}

test("a stream whose picture keeps moving stays live", () => {
  assert.deepEqual(
    run([
      { atMs: 0, pulse: 10 },
      { atMs: 1000, pulse: 11 },
      { atMs: 2000, pulse: 12 },
    ]),
    [true, true, true]
  );
});

test("a frozen picture stops being live within a few seconds and is live again as soon as it moves", () => {
  const live = run([
    { atMs: 0, pulse: 10 },
    { atMs: 1000, pulse: 10 },
    { atMs: FROZEN_AFTER_MS - 1, pulse: 10 },
    { atMs: FROZEN_AFTER_MS + 1000, pulse: 10 },
    { atMs: FROZEN_AFTER_MS + 2000, pulse: 11 },
  ]);
  assert.deepEqual(live, [true, true, true, false, true]);
  assert.ok(FROZEN_AFTER_MS <= 5000, "within a few seconds");
});

test("a phone that is offline is not live at once, and recovers when it is back and the picture moves", () => {
  const live = run([
    { atMs: 0, pulse: 10 },
    { atMs: 1000, online: false, pulse: 11 },
    { atMs: 2000, pulse: 12 },
  ]);
  assert.deepEqual(live, [true, false, true]);
});

test("a stream with no video yet is not judged", () => {
  assert.deepEqual(
    run([
      { atMs: 0, pulse: null },
      { atMs: 60_000, pulse: null },
    ]),
    [true, true]
  );
});
