// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { schedulerHydrationFailureMessage } from "../runtime/scheduler.ts";

test("scheduler hydration failure names the remaining operation and the missing persisted state", () => {
  const message = schedulerHydrationFailureMessage("invented read failure", true);
  assert.ok(message.includes("invented read failure"));
  assert.ok(message.includes("starting scheduled loops with current in-memory state"));
  assert.ok(message.includes("Persisted run history and last-run times were not fully restored"));
});

test("scheduler hydration failure does not claim that a stopped scheduler continues", () => {
  const message = schedulerHydrationFailureMessage("invented read failure", false);
  assert.ok(message.includes("scheduler is stopped; scheduled loops will not start"));
  assert.ok(!message.includes("starting scheduled loops"));
  assert.ok(message.includes("Persisted run history and last-run times were not fully restored"));
});
