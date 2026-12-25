// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createRunExecutor, type RunExecutorDeps } from "../../runtime/scheduler/run-executor.ts";
import type { RunRecord } from "../../runtime/scheduler-domain-types.ts";

type LaunchRun = ReturnType<typeof createRunExecutor>["launchRun"];

/** `launchRun` for tests whose every launch must end in a record: a launch dropped without one fails the test. */
export function recordedLaunch(deps: RunExecutorDeps): (...args: Parameters<LaunchRun>) => Promise<RunRecord> {
  const { launchRun } = createRunExecutor(deps);
  return async (...args) => {
    const record = await launchRun(...args);
    assert.ok(record, "the launch ended without a record");
    return record;
  };
}
