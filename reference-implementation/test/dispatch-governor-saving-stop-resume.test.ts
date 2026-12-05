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
    lastRunTime: new Map([[CONNECTOR, lastRunAt]]),
    notifiedCooldownIdentity: new Map(),
  };
}

function governor(lastRunAt: number, savingStop: NonNullable<DispatchGovernorDeps["getSavingStop"]>) {
  return createDispatchGovernor({
    getSavingStop: savingStop,
    getForwardEvidenceDebt: () => false,
    getLastSuccessfulRunAt: () => null,
    getNonPressureRecoverableCount: () => 0,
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
const stopped = (ago: number, stopsInARow: number) => () => ({ endedAt: NOW - ago, stopsInARow });
const eligible = async (ago: number, stopsInARow: number) =>
  (await governor(NOW - ago, stopped(ago, stopsInARow)).evaluateBackoffDispatch(schedule, NOW)).eligible;

test("a sync the person started that stopped because DataConnect could not save is resumed, though the schedule is a day away", async () => {
  assert.equal(await eligible(2 * MIN, 1), true, "the scheduler resumes it without the person");
});

test("each automatic try waits its own pause: 30 seconds, 2 minutes, 10 minutes", async () => {
  for (const [stops, pause] of [
    [1, 30 * 1000],
    [2, 2 * MIN],
    [3, 10 * MIN],
  ] as const) {
    assert.equal(await eligible(pause - 1000, stops), false, `after stop ${stops} it waits ${pause} ms`);
    assert.equal(await eligible(pause, stops), true, `after stop ${stops} it goes at ${pause} ms`);
  }
});

test("after the last automatic try fails nothing resumes it, however long it waits", async () => {
  for (const ago of [MIN, 10 * MIN, 60 * MIN, 6 * 60 * MIN]) {
    assert.equal(await eligible(ago, 4), false, `the fourth stop in a row, ${ago} ms ago`);
  }
});

test("a person's Sync again after a spent chain starts a fresh one: its stop is resumed again", async () => {
  assert.equal(await eligible(MIN, 5), true);
  assert.equal(await eligible(30 * 1000, 5), true);
  assert.equal(await eligible(2 * MIN - 1000, 6), false);
  assert.equal(await eligible(2 * MIN, 6), true);
  assert.equal(await eligible(6 * 60 * MIN, 8), false, "its own last try failed too");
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
