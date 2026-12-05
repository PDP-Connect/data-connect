// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { createDeviceApprovalAttempts } from "../server/device-approval-attempts.ts";

// Oracle: when a key reports exhausted or blocked, with a fake clock.

test("a key is exhausted at the limit, blocked until the block ends, then clean", () => {
  let now = 1_000;
  const attempts = createDeviceApprovalAttempts({ blockMs: 60_000, max: 3, now: () => now });
  assert.deepEqual([attempts.fail("k"), attempts.fail("k")].map((r) => r.exhausted), [false, false]);
  assert.equal(attempts.isBlocked("k"), false);
  assert.equal(attempts.fail("k").exhausted, true);
  assert.equal(attempts.isBlocked("k"), true);
  now += 59_999;
  assert.equal(attempts.isBlocked("k"), true);
  now += 1;
  assert.equal(attempts.isBlocked("k"), false, "the block ends by itself");
  assert.equal(attempts.fail("k").exhausted, false, "and counting starts again");
});

test("keys are independent and a right code clears its own key only", () => {
  const attempts = createDeviceApprovalAttempts({ max: 2 });
  attempts.fail("a");
  attempts.fail("b");
  attempts.clear("a");
  assert.equal(attempts.fail("a").exhausted, false);
  assert.equal(attempts.fail("b").exhausted, true);
});

test("the table is bounded: the least recently used keys are dropped", () => {
  const attempts = createDeviceApprovalAttempts({ max: 2, maxKeys: 3 });
  for (const key of ["a", "b", "c", "d"]) attempts.fail(key);
  // "a" was dropped, so its second wrong code is its first again; "d" is kept.
  assert.equal(attempts.fail("a").exhausted, false);
  assert.equal(attempts.fail("d").exhausted, true);
});
