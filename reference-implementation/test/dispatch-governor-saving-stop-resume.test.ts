// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A sync that stopped because DataConnect could not save is resumed by the scheduler, without the person, including
// a sync the person started, a bounded number of times with growing pauses.
//
// Live case: a first sync of a large source, started by hand, ended as a saving stop. The scheduler never saw it (its
// own history holds only the runs it started), the schedule's next check was a day away, and the page offered
// "Sync again" to the person. The scheduler asks for the chain of saving stops that ends at the newest run of the
// source, of any trigger, and resumes it after the pause for that step; after the last try it resumes nothing.
//
// Drives `createDispatchGovernor(...).evaluateBackoffDispatch`, the call every scheduler tick makes.

import assert from "node:assert/strict";
import test from "node:test";
import type { DispatchGovernorDeps, DispatchGovernorRuntimeState } from "../runtime/scheduler/dispatch-governor.ts";
import { createDispatchGovernor } from "../runtime/scheduler/dispatch-governor.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const CONNECTOR = "large-source";

function runtimeState(lastRunAt: number): DispatchGovernorRuntimeState {
  return {
    announcedBackoffClass: new Map(),
    announcedBlockedClass: new Map(),
    history: [],
    lastRecoveryTime: new Map(),
    lastRunTime: new Map([[CONNECTOR, lastRunAt]]),
    notifiedCooldownIdentity: new Map(),
  };
}

function governor(lastRunAt: number, savingStop: NonNullable<DispatchGovernorDeps["getSavingStop"]>) {
  return createDispatchGovernor({
    getSavingStop: savingStop,
    getSourcePressureGaps: () => [],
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

const MIN = 60 * 1000;
const stopped = (ago: number, tries: number) => () => ({ endedAt: NOW - ago, tries });
const dispatch = (ago: number, tries: number) =>
  governor(NOW - ago, stopped(ago, tries)).evaluateBackoffDispatch(schedule, NOW);
const eligible = async (ago: number, tries: number) => (await dispatch(ago, tries)).eligible;

test("a sync the person started that stopped because DataConnect could not save is resumed, though the schedule is a day away", async () => {
  assert.equal(await eligible(2 * MIN, 0), true, "the scheduler resumes it without the person");
});

test("each automatic try waits its own pause, 30 seconds, 2 minutes, 10 minutes, and is stamped with its ordinal", async () => {
  const steps = [
    [0, 30 * 1000],
    [1, 2 * MIN],
    [2, 10 * MIN],
  ] as const;
  const early = await Promise.all(steps.map(([tries, pause]) => eligible(pause - 1000, tries)));
  assert.deepEqual(early, [false, false, false], "each waits its own pause");
  const due = await Promise.all(steps.map(([tries, pause]) => dispatch(pause, tries)));
  assert.deepEqual(
    due.map((result) => [result.eligible, result.savingResumeTry]),
    [[true, 1], [true, 2], [true, 3]],
    "each goes at its pause, and the run it starts carries the next ordinal"
  );
});

test("after the last automatic try fails nothing resumes it, however long it waits", async () => {
  const answers = await Promise.all([MIN, 10 * MIN, 60 * MIN, 6 * 60 * MIN].map((ago) => eligible(ago, 3)));
  assert.deepEqual(answers, [false, false, false, false], "the third try failed");
});

test("a run the schedule starts for its own reasons is no resume: it carries no ordinal", async () => {
  const result = await governor(NOW - 2 * DAY, stopped(MIN, 2)).evaluateBackoffDispatch(schedule, NOW);
  assert.equal(result.eligible, true, "the schedule's own check is due");
  assert.equal(result.savingResumeTry, undefined);
});

test("a source whose newest run did not stop that way keeps its schedule: nothing is resumed early", async () => {
  const lastRunAt = NOW - 2 * MIN;
  const result = await governor(lastRunAt, () => null).evaluateBackoffDispatch(schedule, NOW);
  assert.equal(result.eligible, false);
});

test("a failed look-up resumes nothing", async () => {
  const lastRunAt = NOW - 2 * MIN;
  const result = await governor(lastRunAt, () => {
    throw new Error("store unreadable");
  }).evaluateBackoffDispatch(schedule, NOW);
  assert.equal(result.eligible, false);
});

test("a schedule the owner chose for a manual source permits no extra tries between checks", async () => {
  const assisted = { ...schedule, ownerAssisted: true };
  const plan = governor(NOW - 2 * MIN, stopped(2 * MIN, 0));
  assert.equal((await plan.evaluateBackoffDispatch(assisted, NOW)).eligible, false);
  assert.equal((await plan.evaluateBackoffDispatch(assisted, NOW + DAY)).eligible, true);
});
