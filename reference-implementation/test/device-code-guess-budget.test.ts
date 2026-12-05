// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { createDeviceCodeGuessBudget } from "../server/device-code-guess-budget.ts";

// Oracle: whether each reservation is admitted, with a fake clock. Reserving is synchronous, so a caller that
// reserves before any await cannot be raced by another caller.

test("a key admits `max` reservations per window, refuses the rest, and admits again when the window ends", () => {
  let now = 1_000;
  const budget = createDeviceCodeGuessBudget({ max: 3, now: () => now, windowMs: 60_000 });
  assert.deepEqual([1, 2, 3, 4].map(() => budget.reserve("k").admitted), [true, true, true, false]);
  now += 59_999;
  assert.equal(budget.reserve("k").admitted, false, "refusals do not extend the window");
  now += 1;
  assert.equal(budget.reserve("k").admitted, true);
});

test("a refund gives the reservation back, once, and only within its own window", () => {
  let now = 0;
  const budget = createDeviceCodeGuessBudget({ max: 1, now: () => now, windowMs: 100 });
  const first = budget.reserve("k");
  assert.equal(budget.reserve("k").admitted, false);
  first.refund();
  first.refund();
  assert.equal(budget.reserve("k").admitted, true, "refunded once");
  assert.equal(budget.reserve("k").admitted, false, "a second refund did not give two back");
  const old = budget.reserve("other");
  now += 100;
  assert.equal(budget.reserve("other").admitted, true, "new window");
  old.refund();
  assert.equal(budget.reserve("other").admitted, false, "a refund from the old window does not touch the new one");
});

test("a refused reservation has nothing to refund", () => {
  const budget = createDeviceCodeGuessBudget({ max: 1 });
  budget.reserve("k");
  budget.reserve("k").refund();
  assert.equal(budget.reserve("k").admitted, false);
});

test("keys are independent", () => {
  const budget = createDeviceCodeGuessBudget({ max: 1 });
  assert.equal(budget.reserve("a").admitted, true);
  assert.equal(budget.reserve("b").admitted, true);
  assert.equal(budget.reserve("a").admitted, false);
});

test("the table is bounded: the least recently used keys are dropped", () => {
  const budget = createDeviceCodeGuessBudget({ max: 1, maxKeys: 2 });
  for (const key of ["a", "b", "c"]) budget.reserve(key);
  assert.equal(budget.reserve("a").admitted, true, "a was dropped, so it starts again");
  assert.equal(budget.reserve("c").admitted, false, "c is kept");
});
