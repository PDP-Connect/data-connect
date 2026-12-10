// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTIVE_RUN_STATUSES,
  isActiveOrRawRunStatus,
  isActiveRunStatus,
  isCancelledRunStatus,
  isDetailStoppedRunStatus,
  isFailedRunStatus,
  isFinishedRunStatus,
  isFinishedWellRunStatus,
  isFinishedWithGapsRunStatus,
  isGapEligibleRunStatus,
  isWaitingForPersonRunStatus,
  RUN_STATUS_VALUES,
  describeSettledSyncDetailStatus,
  isExcludedFromRunningSyncList,
  isNonCompletedSyncHandleEnding,
  noAssistanceEndingFromRunHandle,
  syncDetailStatusFromRunHandle,
  syncDetailStatusFromTimeline,
  syncHistoryFallbackOutcome,
} from "./run-status.ts";
import { isActiveSourceRunStatus } from "./source-status.ts";

test("connector-summary active statuses stay equal to the declared liveness home", () => {
  assert.deepEqual([...ACTIVE_RUN_STATUSES], ["pending", "started", "in_progress"]);
  for (const status of [...RUN_STATUS_VALUES, "", "unrecognized"]) {
    assert.equal(isActiveRunStatus(status), isActiveSourceRunStatus(status), status);
  }
  assert.equal(isActiveRunStatus("running"), false);
  assert.equal(isActiveOrRawRunStatus("running"), true);
});

test("a finished run with gaps is not proof of full success or a candidate to promote again", () => {
  assert.equal(isFinishedRunStatus("succeeded_with_gaps"), true);
  assert.equal(isFinishedWellRunStatus("succeeded_with_gaps"), false);
  assert.equal(isFinishedWithGapsRunStatus("succeeded_with_gaps"), true);
  assert.equal(isGapEligibleRunStatus("succeeded_with_gaps"), false);
  assert.equal(isGapEligibleRunStatus("finished"), true);
  assert.equal(isFinishedRunStatus("finished"), false);
  for (const alias of ["succeeded", "success", "completed"]) {
    assert.equal(isFinishedWellRunStatus(alias), true);
  }
});

test("attention, failure, cancellation and detail-only stopped aliases stay distinct", () => {
  for (const status of ["waiting_for_input", "needs_input", "waiting_for_owner"]) {
    assert.equal(isWaitingForPersonRunStatus(status), true);
    assert.equal(isFailedRunStatus(status), false);
  }
  assert.equal(isFailedRunStatus("error"), true);
  assert.equal(isCancelledRunStatus("canceled"), true);
  assert.equal(isCancelledRunStatus("rejected"), false);
  assert.equal(isDetailStoppedRunStatus("rejected"), true);
  assert.equal(isWaitingForPersonRunStatus(null), false);
});

// The one sync page's own status words, kept exactly as the screens spelled them before they shared these.
test("the one-sync page maps the timeline and the run handle to the same labels it always did", () => {
  assert.deepEqual(
    ["completed", "cancelled", "failed", "abandoned", "deferred", "expired", null].map(syncDetailStatusFromTimeline),
    ["succeeded", "cancelled", "failed", "failed", null, null, null],
  );
  assert.deepEqual(
    ["completed", "cancelled", "deferred", "abandoned", "expired", "failed", "released", "surface_failed", "running", null].map(syncDetailStatusFromRunHandle),
    ["succeeded", "cancelled", "deferred", "failed", "failed", "failed", "failed", "failed", null, null],
  );
  assert.deepEqual(
    ["cancelled", "abandoned", "deferred", "failed", "expired", "released", "surface_failed", null].map(noAssistanceEndingFromRunHandle),
    ["cancelled", "abandoned", "deferred", "failed", "failed", "failed", "failed", "failed"],
  );
  assert.equal(isNonCompletedSyncHandleEnding("completed"), false);
  assert.equal(isNonCompletedSyncHandleEnding("running"), false);
  assert.deepEqual(
    ["failed", "cancelled", "abandoned", "deferred", "expired", "released", "surface_failed"].filter(isNonCompletedSyncHandleEnding).length,
    7,
  );
});

test("the one-sync fallback outcome lets a completed timeline win and names a sync that never started", () => {
  assert.equal(syncHistoryFallbackOutcome("failed", "completed"), "finished");
  assert.equal(syncHistoryFallbackOutcome("completed", undefined), "finished");
  assert.equal(syncHistoryFallbackOutcome("cancelled", null), "stopped");
  assert.equal(syncHistoryFallbackOutcome("abandoned", null), "interrupted");
  assert.equal(syncHistoryFallbackOutcome("deferred", null), "could_not_start");
  assert.equal(syncHistoryFallbackOutcome("surface_failed", null), "could_not_start");
  assert.equal(syncHistoryFallbackOutcome("expired", null), "failed");
  assert.equal(syncHistoryFallbackOutcome(undefined, undefined), "failed");
});

test("the settled one-sync sentence and the running-list exclusion are the ones the page used", () => {
  assert.equal(describeSettledSyncDetailStatus("cancelled"), "This sync was cancelled.");
  assert.equal(describeSettledSyncDetailStatus("failed"), "This sync did not finish.");
  assert.equal(describeSettledSyncDetailStatus("deferred"), "This sync could not start.");
  assert.equal(describeSettledSyncDetailStatus("succeeded"), "This sync finished.");
  assert.equal(describeSettledSyncDetailStatus(null), "This sync finished.");
  for (const status of ["cancelled", "completed", "deferred", "failed", "rejected", "succeeded"]) {
    assert.equal(isExcludedFromRunningSyncList(status), true, status);
  }
  for (const status of ["running", "pending", "waiting_for_input", "succeeded_with_gaps", "abandoned"]) {
    assert.equal(isExcludedFromRunningSyncList(status), false, status);
  }
  assert.equal(isExcludedFromRunningSyncList(null), false);
});
