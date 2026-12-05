// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A sync that stopped because DataConnect was busy saving is resumed by the scheduler, without the
// person, including a sync the person started.
//
// Live case: a first sync of a large source, started by hand, ended as `ingest_endpoint_saturated`.
// The scheduler never saw it (its own history holds only the runs it started), the schedule's next
// check was a day away, and the page offered "Sync again" to the person. The scheduler asks for the
// newest run of the source, of any trigger, and resumes it after a short pause.
//
// Drives `createDispatchGovernor(...).evaluateBackoffDispatch`, the call every scheduler tick makes.

import assert from "node:assert/strict";
import test from "node:test";

import {
  createDispatchGovernor,
  type DispatchGovernorDeps,
  type DispatchGovernorRuntimeState,
} from "../runtime/scheduler/dispatch-governor.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const CONNECTOR = "large-source";

function runtimeState(lastRunAt: number): DispatchGovernorRuntimeState {
  return {
    announcedBackoffClass: new Map(),
    announcedBlockedClass: new Map(),
    history: [],
    lastRunTime: new Map([[CONNECTOR, lastRunAt]]),
    notifiedCooldownIdentity: new Map(),
  };
}

function governor(lastRunAt: number, busyStoppedRunAt: NonNullable<DispatchGovernorDeps["getBusyStoppedRunAt"]>) {
  return createDispatchGovernor({
    getBusyStoppedRunAt: busyStoppedRunAt,
    getForwardEvidenceDebt: () => false,
    getLastSuccessfulRunAt: () => null,
    getNonPressureRecoverableCount: () => 0,
    getSourcePressureGaps: () => [],
    // biome-ignore lint/suspicious/noEmptyBlockStatements: no escalation in this case.
    onHumanRequiredStateEscalation: () => {},
    runtime: runtimeState(lastRunAt),
  });
}

const schedule = {
  connectorId: CONNECTOR,
  connectorInstanceId: CONNECTOR,
  connectorPath: "/unused",
  intervalMs: DAY,
  manifest: {},
  ownerSubjectId: "owner_local",
  ownerToken: "owner-token",
};

test("a sync the person started that stopped because DataConnect was busy is resumed, though the schedule is a day away", async () => {
  const stoppedAt = NOW - 2 * 60 * 1000;
  const result = await governor(stoppedAt, () => stoppedAt).evaluateBackoffDispatch(schedule, NOW);
  assert.equal(result.eligible, true, "the scheduler resumes it without the person");
});

test("it waits a short pause first, so the saving it ran into has time to drain", async () => {
  const stoppedAt = NOW - 5 * 1000;
  const result = await governor(stoppedAt, () => stoppedAt).evaluateBackoffDispatch(schedule, NOW);
  assert.equal(result.eligible, false);
});

test("a source whose newest run did not stop busy keeps its schedule: nothing is resumed early", async () => {
  const lastRunAt = NOW - 2 * 60 * 1000;
  const result = await governor(lastRunAt, () => null).evaluateBackoffDispatch(schedule, NOW);
  assert.equal(result.eligible, false);
});

test("a failed look-up resumes nothing", async () => {
  const lastRunAt = NOW - 2 * 60 * 1000;
  const result = await governor(lastRunAt, () => {
    throw new Error("store unreadable");
  }).evaluateBackoffDispatch(schedule, NOW);
  assert.equal(result.eligible, false);
});
