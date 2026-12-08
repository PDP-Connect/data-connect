// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The whole chain over real stored run history: the stop, each automatic try with its pause, the last failure, and a
// restart of DataConnect in the middle keeping the count.
//
// The chain is provenance, not a row count. The scheduler stamps each run it starts as a resume with its ordinal
// (`saving_resume_try`, written on the run's final event); the page and the scheduler both read the newest run's
// ordinal (`getSavingStop`) and turn it into a step with the same function (`savingStopStep`). A run a person or the
// ordinary schedule starts carries none, so it begins a new chain. A new governor over the same history is what a
// restart is: the governor keeps no count of its own.

import assert from "node:assert/strict";
import test from "node:test";

import { emitSpineEvent, listSpineCorrelations } from "../lib/spine.ts";
import { savingStopStep } from "../lib/sync-cause.ts";
import type { DispatchGovernorRuntimeState } from "../runtime/scheduler/dispatch-governor.ts";
import { createDispatchGovernor } from "../runtime/scheduler/dispatch-governor.ts";
import { getSavingStop, type NewestRunReader } from "../server/connector-run-evidence.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";

/** A store with its one person: runs are read inside a person's own data, so the person must exist. */
const ownerRuns: NewestRunReader = async (sourceId, instanceId) =>
  (await listSpineCorrelations("run", { connectorInstanceId: instanceId, limit: 1, sourceId, sourceKind: "connector", subjectId: "owner_local" })).summaries[0];

async function openStore() {
  initDb();
  await createPeopleStore().adoptInstallOwner("owner_local");
}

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
    getSavingStop: (connectorId, connectorInstanceId) => getSavingStop(connectorId, connectorInstanceId, ownerRuns),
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

/** The first record of a run. `resumeTry` is what the scheduler stamps on a run it starts to resume a saving stop. */
async function start(runId: string, startedMs: number, trigger: "manual" | "scheduled", resumeTry?: number) {
  await emitSpineEvent({
    data: {
      boot_epoch: "11111111-1111-4111-8111-111111111111",
      connector_instance_id: INSTANCE,
      seq: 1,
      trigger_kind: trigger,
      ...(resumeTry ? { saving_resume_try: resumeTry } : {}),
    },
    event_type: "run.started",
    object_id: runId,
    object_type: "run",
    occurred_at: new Date(startedMs).toISOString(),
    run_id: runId,
    source_id: CONNECTOR,
    source_kind: "connector",
    status: "started",
  });
}

/** One stored run, from its first record to its last. */
async function run(
  runId: string,
  startedMs: number,
  reason: string | null,
  trigger: "manual" | "scheduled",
  resumeTry?: number
) {
  const base = { object_id: runId, object_type: "run", run_id: runId, source_id: CONNECTOR, source_kind: "connector" };
  await start(runId, startedMs, trigger, resumeTry);
  await emitSpineEvent({
    ...base,
    data: {
      connector_instance_id: INSTANCE,
      trigger_kind: trigger,
      ...(reason ? { reason } : {}),
    },
    event_type: reason ? "run.failed" : "run.completed",
    occurred_at: new Date(startedMs + MIN).toISOString(),
    status: reason ? "failed" : "succeeded",
  });
  return startedMs + MIN;
}

const dispatchAt = (governor: ReturnType<typeof newGovernor>, at: number) =>
  governor.evaluateBackoffDispatch(schedule, at);
const eligibleAt = async (governor: ReturnType<typeof newGovernor>, at: number) =>
  (await dispatchAt(governor, at)).eligible;

test("the chain: the stop, three automatic tries with growing pauses, then nothing; a restart keeps the count", async () => {
  await openStore();
  try {
    // The person's own sync stops: DataConnect could not save for 20 minutes. It is no resume, so it carries none.
    let endedAt = await run("run_1", START, "ingest_storage_stalled", "manual");
    assert.deepEqual(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), { endedAt, tries: 0 });
    assert.deepEqual(savingStopStep(0), { final: false, nextDelayMs: 30_000, retriesUsed: 0 });
    let governor = newGovernor(endedAt);
    assert.equal(await eligibleAt(governor, endedAt + 29_000), false, "it waits 30 seconds first");
    let dispatch = await dispatchAt(governor, endedAt + 30_000);
    assert.equal(dispatch.eligible, true, "the first automatic try");
    assert.equal(dispatch.savingResumeTry, 1, "and it is stamped as the first");

    // The first try stops again.
    endedAt = await run("run_2", endedAt + 30_000, "ingest_retries_exhausted", "scheduled", dispatch.savingResumeTry);
    assert.equal((await getSavingStop(CONNECTOR, INSTANCE, ownerRuns))?.tries, 1);
    assert.equal(await eligibleAt(governor, endedAt + 119_000), false, "the second pause is 2 minutes");
    dispatch = await dispatchAt(governor, endedAt + 120_000);
    assert.equal(dispatch.savingResumeTry, 2, "the second automatic try");

    // DataConnect restarts here: a new governor holds no count; the stored run does.
    governor = newGovernor(endedAt);
    assert.equal(await eligibleAt(governor, endedAt + 119_000), false, "after the restart: still the 2-minute pause");
    dispatch = await dispatchAt(governor, endedAt + 120_000);
    assert.equal(dispatch.savingResumeTry, 2, "after the restart: the second try still comes, as the second");

    // The second try stops again.
    endedAt = await run("run_3", endedAt + 120_000, "ingest_storage_stalled", "scheduled", dispatch.savingResumeTry);
    assert.equal((await getSavingStop(CONNECTOR, INSTANCE, ownerRuns))?.tries, 2);
    assert.equal(await eligibleAt(governor, endedAt + 9 * MIN), false, "the third pause is 10 minutes");
    dispatch = await dispatchAt(governor, endedAt + 10 * MIN);
    assert.equal(dispatch.savingResumeTry, 3, "the third and last automatic try");

    // The last try stops too: the chain is spent.
    endedAt = await run("run_4", endedAt + 10 * MIN, "ingest_storage_stalled", "scheduled", dispatch.savingResumeTry);
    const last = await getSavingStop(CONNECTOR, INSTANCE, ownerRuns);
    assert.equal(last?.tries, 3);
    assert.deepEqual(savingStopStep(last?.tries ?? 0), { final: true, nextDelayMs: null, retriesUsed: 3 }, "the page says the tries are spent");
    governor = newGovernor(endedAt);
    const spent = governor;
    const later = [MIN, 30 * MIN, 6 * 60 * MIN];
    const answers = await Promise.all(later.map((wait) => eligibleAt(spent, endedAt + wait)));
    assert.deepEqual(answers, [false, false, false], "nothing resumes it a minute, half an hour or six hours later");

    // The person presses Sync again; it stops the same way: a fresh chain with a fresh budget, across a restart too.
    endedAt = await run("run_5", endedAt + 7 * 60 * MIN, "ingest_storage_stalled", "manual");
    assert.deepEqual(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), { endedAt, tries: 0 });
    dispatch = await dispatchAt(newGovernor(endedAt), endedAt + 30_000);
    assert.equal(dispatch.savingResumeTry, 1, "a new chain begins at its first try");

    // The next try finishes: nothing is resumed again.
    endedAt = await run("run_6", endedAt + 30_000, null, "scheduled", dispatch.savingResumeTry);
    assert.equal(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), null);
    assert.equal(await eligibleAt(newGovernor(endedAt), endedAt + 6 * 60 * MIN), false);
  } finally {
    closeDb();
  }
});

test("runs a person starts in the middle of a chain do not use up its tries", async () => {
  await openStore();
  try {
    // The stop, the first automatic try (which stops again), then three presses of "Sync again" that each stop.
    let endedAt = await run("run_1", START, "ingest_storage_stalled", "manual");
    endedAt = await run("run_2", endedAt + 30_000, "ingest_storage_stalled", "scheduled", 1);
    for (const id of ["run_3", "run_4", "run_5"]) {
      // biome-ignore lint/performance/noAwaitInLoops: Each run must be stored after the one before it.
      endedAt = await run(id, endedAt + MIN, "ingest_storage_stalled", "manual");
    }
    assert.deepEqual(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), { endedAt, tries: 0 }, "the newest run is not a resume");
    const dispatch = await dispatchAt(newGovernor(endedAt), endedAt + 30_000);
    assert.equal(dispatch.eligible, true, "three manual stops left the automatic budget whole");
    assert.equal(dispatch.savingResumeTry, 1, "a new chain begins at its first try");
  } finally {
    closeDb();
  }
});

test("a run the ordinary schedule starts carries no ordinal, even when a saving stop is the newest run", async () => {
  await openStore();
  try {
    // A scheduled run (not a resume: it carries no ordinal) stops; the ordinary schedule's next check is also due.
    const endedAt = await run("run_1", START, "ingest_storage_stalled", "scheduled");
    assert.deepEqual(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), { endedAt, tries: 0 });
    const governor = newGovernor(START);
    const dispatch = await dispatchAt(governor, START + 25 * 60 * MIN);
    assert.equal(dispatch.eligible, true, "the schedule's own check is due");
    assert.equal(dispatch.savingResumeTry, undefined, "so the run is the schedule's, not a resume: it carries no ordinal");
  } finally {
    closeDb();
  }
});

test("a stored history from before the saving reasons is never counted or resumed", async () => {
  await openStore();
  try {
    // Five old busy stops in a row, then nothing: no chain.
    let endedAt = START;
    for (const id of ["run_1", "run_2", "run_3", "run_4", "run_5"]) {
      // biome-ignore lint/performance/noAwaitInLoops: Each run must be stored after the one before it.
      endedAt = await run(id, endedAt + MIN, "ingest_endpoint_saturated", "scheduled");
    }
    assert.equal(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), null);
    assert.equal(await eligibleAt(newGovernor(endedAt), endedAt + 6 * 60 * MIN), false, "an old busy stop is not resumed");

    // The first stop under the new reasons is a new chain with all its tries: the old rows add nothing to it.
    endedAt = await run("run_6", endedAt + MIN, "ingest_storage_stalled", "manual");
    assert.deepEqual(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), { endedAt, tries: 0 });
    const dispatch = await dispatchAt(newGovernor(endedAt), endedAt + 30_000);
    assert.equal(dispatch.savingResumeTry, 1);
  } finally {
    closeDb();
  }
});

test("a long history does not change the answer: more than 40 stored runs still resume and still end", async () => {
  await openStore();
  try {
    // Forty-five saving stops, each started by a person: none is a resume, so the newest still has the whole budget.
    let endedAt = START;
    for (let n = 1; n <= 45; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: Each run must be stored after the one before it.
      endedAt = await run(`run_m${n}`, endedAt + MIN, "ingest_storage_stalled", "manual");
    }
    assert.deepEqual(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), { endedAt, tries: 0 });
    let dispatch = await dispatchAt(newGovernor(endedAt), endedAt + 30_000);
    assert.equal(dispatch.savingResumeTry, 1, "after 45 rows the next try is still the first of a new chain");

    // The chain then runs through its three tries on top of those rows, and ends.
    for (const [n, wait] of [[1, 30_000], [2, 120_000], [3, 600_000]] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: Each run must be stored after the one before it.
      dispatch = await dispatchAt(newGovernor(endedAt), endedAt + wait);
      assert.equal(dispatch.savingResumeTry, n);
      endedAt = await run(`run_t${n}`, endedAt + wait, "ingest_storage_stalled", "scheduled", n);
    }
    assert.equal((await getSavingStop(CONNECTOR, INSTANCE, ownerRuns))?.tries, 3);
    assert.equal(await eligibleAt(newGovernor(endedAt), endedAt + 6 * 60 * MIN), false, "the spent chain ends, whatever sits below it");
  } finally {
    closeDb();
  }
});

test("a resume cut short by a crash or a restart used up its try: the chain goes on from it and ends after the third", async () => {
  await openStore();
  try {
    // The stop, then the first resume is admitted and writes its first record; DataConnect dies before it ends.
    let endedAt = await run("run_1", START, "ingest_storage_stalled", "manual");
    await start("run_2", endedAt + 30_000, "scheduled", 1);
    // After the restart nothing holds that run: it is an orphan, with the try it was.
    let stop = await getSavingStop(CONNECTOR, INSTANCE, ownerRuns);
    assert.equal(stop?.tries, 1, "the cut-short resume counts as the first try");
    endedAt = stop?.endedAt ?? 0;
    let dispatch = await dispatchAt(newGovernor(endedAt), endedAt + 2 * MIN);
    assert.equal(dispatch.savingResumeTry, 2, "the chain goes on from it: the next try is the second, not the first again");
    assert.equal(await eligibleAt(newGovernor(endedAt), endedAt + 2 * MIN - 1000), false, "after the second pause");

    // The second resume is closed at boot (the run was abandoned): the same.
    const base = { object_id: "run_3", object_type: "run", run_id: "run_3", source_id: CONNECTOR, source_kind: "connector" };
    await start("run_3", endedAt + 2 * MIN, "scheduled", 2);
    await emitSpineEvent({
      ...base,
      data: { connector_instance_id: INSTANCE, reason: "controller_terminated_before_run_finished" },
      event_type: "run.abandoned",
      occurred_at: new Date(endedAt + 3 * MIN).toISOString(),
      status: "abandoned",
    });
    stop = await getSavingStop(CONNECTOR, INSTANCE, ownerRuns);
    assert.equal(stop?.tries, 2);
    endedAt = stop?.endedAt ?? 0;
    dispatch = await dispatchAt(newGovernor(endedAt), endedAt + 10 * MIN);
    assert.equal(dispatch.savingResumeTry, 3);

    // The third is cut short too: the chain is spent and nothing resumes it.
    await start("run_4", endedAt + 10 * MIN, "scheduled", 3);
    stop = await getSavingStop(CONNECTOR, INSTANCE, ownerRuns);
    assert.equal(stop?.tries, 3);
    assert.deepEqual(savingStopStep(stop?.tries ?? 0)?.final, true);
    assert.equal(await eligibleAt(newGovernor(stop?.endedAt ?? 0), (stop?.endedAt ?? 0) + 6 * 60 * MIN), false);
  } finally {
    closeDb();
  }
});

test("a run cut short that was not an automatic resume, or a resume that ended for another reason, is no saving stop", async () => {
  await openStore();
  try {
    await start("run_1", START, "manual");
    assert.equal(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), null, "a person's sync cut short is not resumed");
    await run("run_2", START + 5 * MIN, "session_expired", "scheduled", 1);
    assert.equal(await getSavingStop(CONNECTOR, INSTANCE, ownerRuns), null, "a resume that ended for another reason ends the chain");
  } finally {
    closeDb();
  }
});

test("savingStopStep: tries 0 to 3, and nothing for a count that is not one", () => {
  assert.equal(savingStopStep(-1), null);
  assert.equal(savingStopStep(1.5), null);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((n) => savingStopStep(n)?.retriesUsed),
    [0, 1, 2, 3, 3]
  );
  assert.deepEqual(
    [0, 1, 2, 3].map((n) => savingStopStep(n)?.final),
    [false, false, false, true]
  );
  assert.deepEqual(
    [0, 1, 2, 3].map((n) => savingStopStep(n)?.nextDelayMs),
    [30_000, 120_000, 600_000, null]
  );
});
