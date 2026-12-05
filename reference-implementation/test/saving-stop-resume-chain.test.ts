// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The whole chain, step by step, over real stored run history: the stop, each automatic try with its pause, the
// last failure, and a restart of DataConnect in the middle keeping the count.
//
// The scheduler's resume and the page's words read the same stored history (`getSavingStop`) and turn it into a
// step with the same function (`savingStopStep`). A new governor over the same history is what a restart is: the
// governor keeps no count of its own.

import assert from "node:assert/strict";
import test from "node:test";

import { emitSpineEvent } from "../lib/spine.ts";
import { savingStopStep } from "../lib/sync-cause.ts";
import type { DispatchGovernorRuntimeState } from "../runtime/scheduler/dispatch-governor.ts";
import { createDispatchGovernor } from "../runtime/scheduler/dispatch-governor.ts";
import { getSavingStop } from "../server/connector-run-evidence.ts";
import { closeDb, initDb } from "../server/db.ts";

const CONNECTOR = "chatgpt";
const INSTANCE = "cin_chain_demo";
const START = Date.parse("2026-08-01T00:00:00.000Z");
const MIN = 60 * 1000;

function newGovernor(lastRunAt = START) {
  const runtime: DispatchGovernorRuntimeState = {
    announcedBackoffClass: new Map(),
    announcedBlockedClass: new Map(),
    history: [],
    lastRunTime: new Map([[INSTANCE, lastRunAt]]),
    notifiedCooldownIdentity: new Map(),
  };
  return createDispatchGovernor({
    getForwardEvidenceDebt: () => false,
    getLastSuccessfulRunAt: () => null,
    getNonPressureRecoverableCount: () => 0,
    getSavingStop,
    getSourcePressureGaps: () => [],
    onHumanRequiredStateEscalation: () => {},
    runtime,
  });
}

const schedule = {
  connectorId: CONNECTOR,
  connectorInstanceId: INSTANCE,
  connectorPath: "/unused",
  intervalMs: 24 * 60 * MIN,
  manifest: {},
  ownerSubjectId: "owner_local",
  ownerToken: "owner-token",
};

async function run(runId: string, startedMs: number, reason: string | null, trigger: "manual" | "scheduled") {
  const base = { object_id: runId, object_type: "run", run_id: runId, source_id: CONNECTOR, source_kind: "connector" };
  await emitSpineEvent({
    ...base,
    data: {
      boot_epoch: "11111111-1111-4111-8111-111111111111",
      connector_instance_id: INSTANCE,
      seq: 1,
      trigger_kind: trigger,
    },
    event_type: "run.started",
    occurred_at: new Date(startedMs).toISOString(),
    status: "started",
  });
  await emitSpineEvent({
    ...base,
    data: { connector_instance_id: INSTANCE, ...(reason ? { reason } : {}) },
    event_type: reason ? "run.failed" : "run.succeeded",
    occurred_at: new Date(startedMs + MIN).toISOString(),
    status: reason ? "failed" : "succeeded",
  });
  return startedMs + MIN;
}

const eligibleAt = async (governor: ReturnType<typeof newGovernor>, at: number) =>
  (await governor.evaluateBackoffDispatch(schedule, at)).eligible;

test("the chain: the stop, three automatic tries with growing pauses, then nothing; a restart in the middle keeps the count", async () => {
  initDb();
  try {
    // The person's own sync stops: DataConnect could not save for 20 minutes.
    let endedAt = await run("run_1", START, "ingest_storage_stalled", "manual");
    assert.deepEqual(savingStopStep((await getSavingStop(CONNECTOR, INSTANCE))?.stopsInARow ?? 0), {
      final: false,
      nextDelayMs: 30_000,
      retriesUsed: 0,
    });
    let governor = newGovernor(endedAt);
    assert.equal(await eligibleAt(governor, endedAt + 29_000), false, "it waits 30 seconds first");
    assert.equal(await eligibleAt(governor, endedAt + 30_000), true, "the first automatic try");

    // The first try stops again.
    endedAt = await run("run_2", endedAt + 30_000, "ingest_retries_exhausted", "scheduled");
    assert.equal((await getSavingStop(CONNECTOR, INSTANCE))?.stopsInARow, 2);
    assert.equal(await eligibleAt(governor, endedAt + 119_000), false, "the second pause is 2 minutes");
    assert.equal(await eligibleAt(governor, endedAt + 120_000), true, "the second automatic try");

    // DataConnect restarts here: a new governor holds no count; the stored history does.
    governor = newGovernor(endedAt);
    assert.equal(await eligibleAt(governor, endedAt + 119_000), false, "after the restart: still the 2-minute pause");
    assert.equal(await eligibleAt(governor, endedAt + 120_000), true, "after the restart: the second try still comes");

    // The second try stops again.
    endedAt = await run("run_3", endedAt + 120_000, "ingest_storage_stalled", "scheduled");
    assert.equal((await getSavingStop(CONNECTOR, INSTANCE))?.stopsInARow, 3);
    assert.equal(await eligibleAt(governor, endedAt + 9 * MIN), false, "the third pause is 10 minutes");
    assert.equal(await eligibleAt(governor, endedAt + 10 * MIN), true, "the third and last automatic try");

    // The last try stops too: the chain is spent.
    endedAt = await run("run_4", endedAt + 10 * MIN, "ingest_storage_stalled", "scheduled");
    const last = await getSavingStop(CONNECTOR, INSTANCE);
    assert.equal(last?.stopsInARow, 4);
    assert.deepEqual(
      savingStopStep(last?.stopsInARow ?? 0),
      { final: true, nextDelayMs: null, retriesUsed: 3 },
      "the page says the tries are spent"
    );
    governor = newGovernor(endedAt);
    const spent = governor;
    const later = [MIN, 30 * MIN, 6 * 60 * MIN];
    const answers = await Promise.all(later.map((wait) => eligibleAt(spent, endedAt + wait)));
    assert.deepEqual(answers, [false, false, false], "nothing resumes it a minute, half an hour or six hours later");

    // The person presses Sync again; it stops the same way: a fresh chain with a fresh budget.
    endedAt = await run("run_5", endedAt + 7 * 60 * MIN, "ingest_storage_stalled", "manual");
    assert.equal(savingStopStep((await getSavingStop(CONNECTOR, INSTANCE))?.stopsInARow ?? 0)?.final, false);
    assert.equal(await eligibleAt(newGovernor(endedAt), endedAt + 30_000), true);

    // The next try finishes: nothing is resumed again.
    endedAt = await run("run_6", endedAt + 30_000, null, "scheduled");
    assert.equal(await getSavingStop(CONNECTOR, INSTANCE), null);
    assert.equal(await eligibleAt(newGovernor(endedAt), endedAt + 6 * 60 * MIN), false);
  } finally {
    closeDb();
  }
});

test("savingStopStep is one cycle of the budget: four stops, three tries", () => {
  assert.equal(savingStopStep(0), null);
  assert.equal(savingStopStep(-1), null);
  assert.equal(savingStopStep(1.5), null);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 8, 9].map((n) => savingStopStep(n)?.retriesUsed),
    [0, 1, 2, 3, 0, 3, 0]
  );
  assert.deepEqual(
    [1, 2, 3, 4, 5].map((n) => savingStopStep(n)?.final),
    [false, false, false, true, false]
  );
  assert.deepEqual(
    [1, 2, 3, 4].map((n) => savingStopStep(n)?.nextDelayMs),
    [30_000, 120_000, 600_000, null]
  );
});
