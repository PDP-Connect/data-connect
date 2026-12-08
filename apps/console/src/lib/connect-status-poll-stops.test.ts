// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldPollConnectionSetup as shouldPoll } from "../app/(console)/connect/status/[connectionId]/connect-status-poll.ts";

test("a finished sync stops the page's polling even while the result or summary read lags", () => {
  for (const outcome of ["running", "needs-you", "unavailable"]) {
    assert.equal(shouldPoll(true, outcome, { pending: true, running: true }), false);
  }
});

test("an unfinished sync keeps polling; a known failed or idle page does not", () => {
  assert.equal(shouldPoll(false, "running", { pending: false, running: true }), true);
  assert.equal(shouldPoll(false, "needs-you", { pending: true, running: false }), true);
  assert.equal(shouldPoll(false, "unavailable", { pending: true, running: false }), true);
  assert.equal(shouldPoll(false, "unavailable", { pending: false, running: false }), false);
  assert.equal(shouldPoll(false, "failed", { pending: true, running: true }), false);
});
