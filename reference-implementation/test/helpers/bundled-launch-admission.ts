// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { launchBundledFixture } from "../../runtime/index.ts";
import { createScheduler as createRealScheduler, type Scheduler } from "../../runtime/scheduler.ts";
import type { AdmitSchedulerLaunch, SchedulerOptions } from "../../runtime/scheduler-domain-types.ts";

/**
 * Launch admission for tests whose scheduled connector is a script in a temp
 * directory: it has no install record, so it starts the path the schedule
 * carries and needs no check. A test of the check itself wires the controller's
 * `admitLaunch` instead.
 */
export const bundledLaunchAdmission: AdmitSchedulerLaunch = async ({ connectorPath, manifest }) => ({
  connectorPath,
  manifest,
  withLaunchAuthority: () => launchBundledFixture,
});

/** `createScheduler` with `bundledLaunchAdmission` unless the test supplies its own admission. */
export function createScheduler(opts: SchedulerOptions): Scheduler {
  return createRealScheduler({ admitLaunch: bundledLaunchAdmission, ...opts });
}
