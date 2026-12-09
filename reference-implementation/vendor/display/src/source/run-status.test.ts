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
