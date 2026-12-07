// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  nextConnectionPoll,
  resolveConnectionSetupPolling,
} from "../app/(console)/connect/status/[connectionId]/connect-status-poll.ts";

const pending = { pending: true, running: false };
const input = {
  requestedRunId: "current",
  setupRunId: "current",
  snapshotStatus: "running",
  snapshotFinished: false,
  timelineTerminalStatus: undefined,
  hasTerminalEvent: false,
  truncated: false,
  runReadsUnavailable: false,
};

test("a result for a different run cannot stop watching the requested run", () => {
  assert.deepEqual(resolveConnectionSetupPolling({
    ...input, setupRunId: "previous", snapshotStatus: "completed", snapshotFinished: true,
  }, "worked", pending), { ended: false, enabled: true, unavailable: false });
});

test("a truncated timeline is not evidence that a selected run ended", () => {
  assert.deepEqual(resolveConnectionSetupPolling({
    ...input, truncated: true,
  }, "unavailable", pending), { ended: false, enabled: true, unavailable: false });
  assert.equal(resolveConnectionSetupPolling({
    ...input, truncated: true, hasTerminalEvent: true,
  }, "running", pending).ended, true, "an explicit terminal event is still evidence");
});

test("three consecutive failed reads including the initial read pause polling, but successful reads reset the budget", () => {
  const decision = resolveConnectionSetupPolling({
    ...input, runReadsUnavailable: true,
  }, "unavailable", pending);
  assert.deepEqual(decision, { ended: false, enabled: true, unavailable: true });
  let failed = 0;
  for (let i = 0; i < 2; i += 1) {
    const attempt = nextConnectionPoll(decision, failed);
    assert.equal(attempt.refresh, true);
    failed = attempt.failed;
  }
  assert.deepEqual(nextConnectionPoll(decision, failed), { refresh: false, failed: 3 });
  assert.deepEqual(nextConnectionPoll({ ...decision, unavailable: false }, failed), { refresh: true, failed: 0 });
});

for (const status of ["deferred", "released"]) {
  test(status + " is not a final outcome while setup is pending", () => {
    assert.deepEqual(resolveConnectionSetupPolling({
      ...input, snapshotStatus: status, snapshotFinished: true, timelineTerminalStatus: status, hasTerminalEvent: true,
    }, "failed", pending), { ended: false, enabled: true, unavailable: false });
    assert.equal(resolveConnectionSetupPolling({
      ...input, snapshotStatus: status, snapshotFinished: true,
    }, "failed", { pending: false, running: false }).enabled, false);
  });
}

test("a final result for the selected run stops polling despite stale running flags", () => {
  assert.deepEqual(resolveConnectionSetupPolling({
    ...input, snapshotStatus: "completed", snapshotFinished: true,
  }, "running", { pending: true, running: true }), { ended: true, enabled: false, unavailable: false });
});

test("terminal proof for the selected run wins over a status read that still says running", () => {
  const running = { pending: false, running: true };
  for (const proof of [{ snapshotFinished: true, snapshotStatus: "completed" }, { hasTerminalEvent: true }, { timelineTerminalStatus: "succeeded" }]) {
    assert.deepEqual(resolveConnectionSetupPolling({
      ...input, ...proof, runningStatusConfirmed: true,
    }, "running", running), { ended: true, enabled: false, unavailable: false }, JSON.stringify(proof));
  }
  assert.equal(resolveConnectionSetupPolling({ ...input, runningStatusConfirmed: true }, "running", running).enabled, true);
});
