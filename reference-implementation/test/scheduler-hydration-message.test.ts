// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { schedulerHydrationFailureMessage } from "../runtime/scheduler.ts";

test("scheduler hydration failure says that nothing is scheduled yet and when it reads again", () => {
  const message = schedulerHydrationFailureMessage("invented read failure", { retryMs: 20_000, scheduling: false });

  assert.ok(message.includes("invented read failure"));
  assert.ok(message.includes("Nothing is scheduled yet"));
  assert.ok(message.includes("in 20 seconds"));
});

test("scheduler hydration failure says that scheduled syncs go on without the history", () => {
  const message = schedulerHydrationFailureMessage("invented read failure", { retryMs: 300_000, scheduling: true });

  assert.ok(message.includes("Scheduled syncs go on without it"));
});
