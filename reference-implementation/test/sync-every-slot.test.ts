// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A simulated week of one scheduled source, with a fake clock and the real dispatch governor.
 *
 * Every scheduled slot reads new data; details an earlier sync left take their turn between the slots. The simulation
 * plays the scheduler's part around the governor: it ticks every minute, runs what the governor allows, and keeps
 * what a real scheduler keeps (the stored runs, the last-run time, the in-memory history).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { HISTORY_IMPORT_ROWS, type HistoryImportRun } from "../lib/history-import.ts";
import { lastRecoveryTurn, nextDetailTurnAt, type RecoverableDetail } from "../runtime/recovery-due.ts";
import { createDispatchGovernor, type DispatchGovernorRuntimeState } from "../runtime/scheduler/dispatch-governor.ts";
import type { RunRecord } from "../runtime/scheduler-domain-types.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-01T00:00:00.000Z");
const SOURCE = "simulated-source";
const RUN_LENGTH = 5 * MIN;

const iso = (at: number) => new Date(at).toISOString();

type Detail = { -readonly [Key in keyof RecoverableDetail]: RecoverableDetail[Key] };

function details(count: number, over: Partial<Detail> = {}): Detail[] {
  return Array.from({ length: count }, (_, index) => ({
    attempt_count: 0,
    connector_id: SOURCE,
    connector_instance_id: SOURCE,
    created_at: iso(START - 90 * DAY + index),
    gap_id: `gap_${String(index).padStart(6, "0")}`,
    last_attempt_at: null,
    next_attempt_after: null,
    reason: "temporary_unavailable",
    retryable: null,
    status: "pending",
    stream: "messages",
    ...over,
  }));
}

/** One finished run of the simulated source. */
interface SimulatedRun {
  readonly at: number;
  readonly recovery: boolean;
  readonly status: "failed" | "succeeded";
}

interface World {
  readonly askedPerson?: boolean;
  readonly onPage?: () => void;
  readonly days?: number;
  readonly intervalMs?: number;
  /** Details a run tries, and those it brings home; none when the connector does not serve them. */
  readonly attempt?: (pending: Detail[], recovery: boolean, now: number) => { readonly recovered: Detail[]; readonly tried: Detail[] };
  readonly minimumIntervalSeconds?: number;
  /** A process restart at this instant; a run going at that instant is cut. */
  readonly restartAt?: number;
  readonly restartsAt?: readonly number[];
  readonly startAt?: number;
  readonly tickMs?: number;
  readonly downtime?: { readonly from: number; readonly until: number };
  readonly restartAfterEndAt?: number;
  readonly ordinaryFailure?: boolean;
  readonly manualAt?: number;
  readonly pending?: Detail[];
  readonly pressure?: (now: number) => { attemptCount: number; lastPressureAt: string; nextAttemptAfter: string; reason: string }[];
  readonly status?: (recovery: boolean, now: number) => "failed" | "succeeded";
}

function freshRuntime(): DispatchGovernorRuntimeState {
  return {
    announcedBackoffClass: new Map(),
    announcedBlockedClass: new Map(),
    history: [],
    lastRecoveryTime: new Map(),
    lastRunTime: new Map(),
    notifiedCooldownIdentity: new Map(),
  };
}

async function simulate(world: World): Promise<{ readonly pending: Detail[]; readonly runs: SimulatedRun[]; readonly starts: number[]; readonly notices: number }> {
  const { days = 7, intervalMs = 6 * HOUR, startAt = START, tickMs = MIN } = world;
  const restarts = [...(world.restartsAt ?? []), ...(world.restartAt === undefined ? [] : [world.restartAt])].sort((a,b)=>a-b);
  let restartAfterEnd = world.restartAfterEndAt;
  let pending = [...(world.pending ?? [])];
  let runtime = freshRuntime();
  // What the database keeps.
  const stored: HistoryImportRun[] = [];
  const dailyRows: Array<{runId: string; status: string; startedAt: string; completedAt: string; triggerKind: string; ordinaryRead: boolean; marker: { count: number; at: string; failureClass: string } | null; recoveryOnly: boolean}> = [];
  let manualAt = world.manualAt;
  let storedHistory: RunRecord[] = [];
  let storedLastRun = 0;
  const runs: SimulatedRun[] = [];
  const starts: number[] = [];
  let notices = 0;
  const noticeEvents: Array<{ error:string; at:number }> = [];

  const governorFor = (state: DispatchGovernorRuntimeState) =>
    createDispatchGovernor({
      getHistoryImport: () => stored.slice(0, HISTORY_IMPORT_ROWS),
      getDailySlotHistory: () => dailyRows.slice(0, HISTORY_IMPORT_ROWS),
      getSourcePressureGaps: () => world.pressure?.(clock) ?? [],
      hasLegacySchedulerEventMarker: (_id,_instance,prefix,reason,since) => noticeEvents.some(event=>event.error.startsWith(prefix) && event.error.includes('"reason_class":"'+reason+'"') && event.at>(since ? Date.parse(since) : -Infinity)),
      getNextDetailTurnAt: (_connectorId, _connectorInstanceId, turn, nowMs) =>
        nextDetailTurnAt(
          ({ after, limit }) => {
            world.onPage?.();
            return pending.filter((row) => !after || (row.gap_id ?? "") > after.gapId).slice(0, limit);
          },
          { lastRecovery: turn, nowMs }
        ),
      onHumanRequiredStateEscalation: () => undefined,
      runtime: state,
    });

  let clock = startAt;
  let governor = governorFor(runtime);
  const restart = () => {
      runtime = freshRuntime();
      runtime.history.push(...storedHistory);
      runtime.lastRunTime.set(SOURCE, storedLastRun);
      governor = governorFor(runtime);
  };
  while (clock < startAt + days * DAY) {
    if (world.downtime && clock >= world.downtime.from && clock < world.downtime.until) {
      clock = world.downtime.until;
      restart();
    }
    if (clock >= (restarts[0] ?? Infinity)) {
      while (clock >= (restarts[0] ?? Infinity)) restarts.shift();
      restart();
    }
    if (manualAt !== undefined && clock >= manualAt) {
      dailyRows.unshift({runId: "manual", status: "succeeded", startedAt: iso(clock), completedAt: iso(clock), triggerKind: "manual", ordinaryRead: false, marker: null, recoveryOnly: false});
      stored.unshift({askedPerson: false, completedAt: iso(clock), continuation: null, recoveryOnly: false, startedAt: iso(clock), status: "succeeded", terminalReason: null});
      manualAt = undefined;
    }
    const tick = await governor.evaluateBackoffDispatch(
      {
        connectorId: SOURCE,
        connectorInstanceId: SOURCE,
        connectorPath: "/unused",
        intervalMs,
        manifest: { capabilities: { refresh_policy: { minimum_interval_seconds: world.minimumIntervalSeconds ?? 900 } } },
        ownerSubjectId: "owner_local",
        ownerToken: "owner-token",
      },
      clock
    );
    const committed=tick.commit();
    for(const event of committed.eventsToEmit) {
      if(event.error) {
        noticeEvents.push({error:event.error,at:clock});
        if(event.error.startsWith("schedule.gave_up:")) notices++;
      }
    }
    if (!tick.eligible) {
      clock += tickMs;
      continue;
    }
    if (tick.dailySlot?.reservation) {
      const {runId, ...marker} = tick.dailySlot.reservation;
      const preceding = dailyRows.find(row => row.runId === runId);
      assert.ok(preceding && !preceding.marker, "slot must reserve its actual preceding failure once");
      preceding.marker = marker;
    }
    const startedAt = clock;
    starts.push(startedAt);
    const recovery = tick.recoveryOnly;
    const nextRestart = restarts[0] ?? Infinity;
    const cut = startedAt + RUN_LENGTH > nextRestart;
    clock = cut ? nextRestart : startedAt + RUN_LENGTH;
    const status = world.status?.(recovery, startedAt) ?? "succeeded";
    const outcome = cut || status === "failed" ? { recovered: [], tried: [] } : (world.attempt?.(pending, recovery, startedAt) ?? { recovered: [], tried: [] });
    for (const row of outcome.tried) {
      row.attempt_count = (row.attempt_count ?? 0) + 1;
      row.last_attempt_at = iso(clock);
    }
    const gone = new Set(outcome.recovered);
    pending = pending.filter((row) => !gone.has(row));
    const handled = [...new Set([...outcome.tried, ...outcome.recovered].map((row) => row.stream ?? ""))];
    stored.unshift({
      askedPerson: world.askedPerson === true,
      completedAt: iso(clock),
      continuation: null,
      recoveryOnly: recovery,
      ...(recovery ? { recoveryStreams: handled } : {}),
      startedAt: iso(startedAt),
      status: cut ? "abandoned" : status,
      terminalReason: cut ? "controller_restarted" : null,
    });
    dailyRows.unshift({
      runId: `fake-${starts.length}`, status: cut ? "abandoned" : status,
      startedAt: iso(startedAt), completedAt: iso(clock), triggerKind: "scheduled",
      ordinaryRead: !cut && !recovery && status === "failed" && world.ordinaryFailure === true,
      marker: null, recoveryOnly: recovery,
    });
    if (cut) {
      continue;
    }
    runs.push({ at: startedAt, recovery, status });
    const record: RunRecord = {
      attempt: 1,
      checkpointSummary: null,
      completedAt: iso(clock),
      connectorId: SOURCE,
      connectorInstanceId: SOURCE,
      knownGaps: [],
      recordsEmitted: 0,
      ...(recovery ? { recoveryOnly: true } : {}),
      source: { id: SOURCE, kind: "connector" },
      startedAt: iso(startedAt),
      status,
      terminalReason: status === "failed" ? "connector_reported_failed" : null,
    };
    if (restartAfterEnd !== undefined && clock >= restartAfterEnd && !recovery && status === "succeeded") {
      // The terminal event was persisted above, but the scheduler's note
      // and in-memory history did not happen before this process cut.
      restartAfterEnd = undefined;
      restart();
      continue;
    }
    runtime.history.push(record);
    if (recovery) {
      runtime.lastRecoveryTime.set(SOURCE, clock);
    } else {
      storedHistory = [...storedHistory, record];
      storedLastRun = clock;
      runtime.lastRunTime.set(SOURCE, clock);
    }
  }
  return { pending, runs, starts, notices };
}

const reading = (runs: readonly SimulatedRun[]) => runs.filter((run) => !run.recovery);
const recovering = (runs: readonly SimulatedRun[]) => runs.filter((run) => run.recovery);

/** The longest time between the starts of two reading syncs. */
function longestWait(runs: readonly SimulatedRun[]): number {
  const starts = reading(runs).map((run) => run.at);
  return Math.max(...starts.slice(1).map((at, index) => at - (starts[index] ?? at)));
}

/** Every slot read new data: no wait is longer than the interval, the run before it and one tick. */
function assertEverySlotReads(runs: readonly SimulatedRun[], intervalMs: number): void {
  assert.ok(
    longestWait(runs) <= intervalMs + RUN_LENGTH + MIN,
    `a slot did not read new data: ${longestWait(runs) / MIN} minutes between two reading syncs`
  );
}

/** The connector tries what it is offered but almost all of it fails again. */
const triesAllGetsNone: World["attempt"] = (pending) => ({ recovered: [], tried: pending });
const servesNothing: World["attempt"] = () => ({ recovered: [], tried: [] });

test("a healthy source reads at every slot and does nothing else", async () => {
  const { runs } = await simulate({});
  assertEverySlotReads(runs, 6 * HOUR);
  assert.deepEqual(recovering(runs), []);
});

for (const intervalMs of [6 * HOUR, 15 * MIN]) {
  const every = intervalMs === 15 * MIN ? "15 minutes" : "6 hours";

  test(`215 details that failed up to 118 times: reads every ${every}, and tries them again at most once a day`, async () => {
    const pending = details(215).map((row, index) => ({
      ...row,
      attempt_count: 27 + (index % 92),
      last_attempt_at: iso(START - 6 * HOUR),
      reason: "retry_exhausted",
    }));
    const { runs } = await simulate({ attempt: triesAllGetsNone, intervalMs, pending });
    assertEverySlotReads(runs, intervalMs);
    assert.ok(recovering(runs).length <= 7, `${recovering(runs).length} extra syncs in a week`);
  });
}

test("details of a kind the connector never tries: the source reads every slot and gets one extra sync a week", async () => {
  const pending = [...details(1), ...details(1, { gap_id: "gap_b", stream: "message_bodies" })];
  const { runs } = await simulate({ attempt: servesNothing, days: 14, pending });
  assertEverySlotReads(runs, 6 * HOUR);
  assert.equal(recovering(runs).length, 2, "one in each of the two weeks");
});

test("a kind that is never tried stays no work although another kind of the same source is served", async () => {
  const pending = [...details(3), ...details(1, { gap_id: "gap_z", stream: "message_bodies" })];
  const { runs } = await simulate({
    attempt: (rows) => ({ recovered: [], tried: rows.filter((row) => row.stream === "messages") }),
    pending,
  });
  assertEverySlotReads(runs, 6 * HOUR);
  assert.ok(recovering(runs).length <= 14, `${recovering(runs).length} extra syncs in a week`);
});

for (const intervalMs of [6 * HOUR, HOUR]) {
  test(`10,000 waiting details keep moving between the slots of a ${intervalMs / HOUR}-hour schedule though every ordinary sync fills its whole time`, async () => {
    const { pending, runs } = await simulate({
      // A detail run brings home 100; an ordinary sync has no time left for details.
      attempt: (rows, recovery) => ({ recovered: recovery ? rows.slice(0, 100) : [], tried: [] }),
      intervalMs,
      // The source's own minimum equals an hourly schedule: there must still be room between two slots.
      minimumIntervalSeconds: 3600,
      pending: details(10_000),
    });
    assertEverySlotReads(runs, intervalMs);
    assert.equal(pending.length, 0, "the backlog is gone within the week");
  });
}

test("a source under pressure: reading waits, details of other causes keep the schedule's own rhythm", async () => {
  const until = START + 2 * DAY;
  const { runs } = await simulate({
    attempt: (rows) => ({ recovered: rows.slice(0, 100), tried: [] }),
    intervalMs: HOUR,
    pending: details(10_000),
    pressure: (now) =>
      now < until
        ? [{ attemptCount: 1, lastPressureAt: iso(now - MIN), nextAttemptAfter: iso(until), reason: "rate_limited" }]
        : [],
  });
  const during = runs.filter((run) => run.at < until);
  assert.deepEqual(reading(during), [], "nothing reads into the pressure");
  const starts = during.map((run) => run.at);
  assert.ok(starts.length >= 40, "details move every hour");
  assert.ok(starts.slice(1).every((at, index) => at - (starts[index] ?? 0) >= HOUR));
  assertEverySlotReads(runs, HOUR);
});

test("a source in failure back-off: the waits between readings grow although every detail sync succeeds", async () => {
  const { runs } = await simulate({
    attempt: (rows, recovery) => ({ recovered: recovery ? rows.slice(0, 1) : [], tried: [] }),
    days: 2,
    intervalMs: HOUR,
    pending: details(10_000),
    status: (recovery) => (recovery ? "succeeded" : "failed"),
  });
  const starts = reading(runs).map((run) => run.at);
  const waits = starts.slice(1).map((at, index) => at - (starts[index] ?? 0));
  assert.equal(starts.length, 7, "readings stop once the source counts as blocked");
  assert.ok((waits.at(-1) ?? 0) > 4 * HOUR, `the last wait is ${(waits.at(-1) ?? 0) / HOUR} hours`);
  const between = recovering(runs).map((run) => run.at);
  assert.ok(between.length > 0, "details still move while reading is held back");
  assert.ok(between.slice(1).every((at, index) => at - (between[index] ?? 0) >= HOUR));
  assert.ok((between.at(-1) ?? 0) < (starts.at(-1) ?? 0), "a blocked source starts nothing, not even for its details");
});

test("detail syncs that fail do not hold reading back, and are tried less and less", async () => {
  const { runs } = await simulate({
    attempt: servesNothing,
    pending: details(10),
    status: (recovery) => (recovery ? "failed" : "succeeded"),
  });
  assertEverySlotReads(runs, 6 * HOUR);
  assert.ok(recovering(runs).length <= 12, `${recovering(runs).length} failing detail syncs in a week`);
});

for (const [when, restartAt] of [
  ["between two runs", START + 3 * DAY + 100 * MIN],
  ["during a reading sync", START + 2 * MIN],
] as const) {
  test(`a restart ${when} changes neither the slots nor the waits of the details`, async () => {
    const world: World = {
      attempt: triesAllGetsNone,
      pending: details(20, { attempt_count: 30, last_attempt_at: iso(START - HOUR), reason: "retry_exhausted" }),
      restartAt,
    };
    const { runs } = await simulate(world);
    assertEverySlotReads(runs, 6 * HOUR);
    assert.ok(recovering(runs).length <= 7, `${recovering(runs).length} extra syncs in a week`);
  });
}

test("a backlog whose details all wait is walked once per run, not at every tick", async () => {
  let pagesRead = 0;
  const pending = details(1000, { attempt_count: 30, last_attempt_at: iso(START), reason: "retry_exhausted" });
  const { runs } = await simulate({ days: 1, onPage: () => (pagesRead += 1), pending });
  assert.deepEqual(recovering(runs), []);
  assert.ok(pagesRead <= 11 * (runs.length + 1), `${pagesRead} pages read around ${runs.length} runs`);
});

test("a source that asked a person for something is not asked again between two slots", async () => {
  const asks = await simulate({ askedPerson: true, days: 2, pending: details(10_000) });
  assertEverySlotReads(asks.runs, 6 * HOUR);
  assert.deepEqual(recovering(asks.runs), []);
});

test("what a run says about the details it was asked to fetch", () => {
  const run = (over: Partial<HistoryImportRun>): HistoryImportRun => ({
    askedPerson: false,
    completedAt: iso(START),
    continuation: null,
    recoveryOnly: true,
    startedAt: iso(START - MIN),
    status: "succeeded",
    terminalReason: null,
    ...over,
  });
  assert.equal(lastRecoveryTurn([run({ recoveryOnly: false })]), null);
  assert.equal(lastRecoveryTurn([run({ status: "abandoned", terminalReason: "controller_restarted" })]), null);
  assert.equal(lastRecoveryTurn([run({})])?.streams, null, "a run stored before the fact existed says nothing");
  assert.equal(lastRecoveryTurn([run({ status: "failed" }), run({ status: "failed" }), run({})])?.failures, 2);
});

const offsetAt = (at: number) => new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago", timeZoneName: "longOffset",
}).formatToParts(new Date(at)).find(part=>part.type === "timeZoneName")?.value;
const healthyStarts = (runs: readonly SimulatedRun[]) => reading(runs).filter(run=>run.status==="succeeded").map(run=>run.at);

test("daily reading through a year has elapsed-time slots, not DST catch-up bursts", async () => {
  const tickMs = 5 * MIN;
  const down = { from: START + 120 * DAY, until: START + 122 * DAY };
  const { runs, starts: attempts } = await simulate({
    days: 365, intervalMs: DAY, tickMs,
    restartsAt: [START, START + 2 * MIN, START + 40 * DAY + MIN],
    restartAfterEndAt: START + 80 * DAY,
    downtime: down,
  });
  const starts = healthyStarts(runs);
  assert.ok(starts.length >= 358, `only ${starts.length} reading syncs in a year`);
  assert.equal(new Set(attempts).size, attempts.length, "attempts have unique start instants");
  assert.equal(new Set(starts).size, starts.length);
  assert.ok(starts.every(at=>at<down.from || at>=down.until), "there is no dispatch while the process is down");
  for (let i=1; i<starts.length; i++) {
    const before = starts[i-1]!, after = starts[i]!, elapsed = after-before;
    assert.ok(elapsed >= DAY, "missed slots are not reissued in a burst");
    if (before < down.from && after >= down.until) {
      assert.ok(after-down.until <= DAY+RUN_LENGTH+tickMs, "the next due read resumes after downtime");
    } else {
      assert.ok(elapsed <= DAY+RUN_LENGTH+tickMs+2*MIN, `lost a healthy daily interval: ${elapsed / HOUR} hours`);
    }
  }
  assert.ok(new Set(starts.map(offsetAt)).size===2, "both Chicago daylight offsets were encountered");
  const changes = starts.slice(1).filter((at,i)=>offsetAt(at)!==offsetAt(starts[i]!));
  assert.equal(changes.length,2,"spring and autumn both occurred within the simulated year");
});

for (const [label, startAt] of [
  ["spring", Date.parse("2027-03-13T00:00:00Z")],
  ["autumn", Date.parse("2027-11-06T00:00:00Z")],
] as const) {
  test(`15 minute reading crosses the ${label} clock change without an extra or missing elapsed-time slot`, async () => {
    const intervalMs=15*MIN;
    const {runs}=await simulate({startAt,days:3,intervalMs,minimumIntervalSeconds:900,restartsAt:[startAt+2*MIN]});
    const starts=healthyStarts(runs);
    assert.ok(starts.length>200);
    assert.equal(new Set(starts).size,starts.length);
    assert.ok(starts.slice(1).every((at,i)=>at-starts[i]!>=intervalMs));
    assertEverySlotReads(runs,intervalMs);
    assert.equal(new Set(starts.map(offsetAt)).size,2);
  });
}

test("ordinary outage recovers on the third daily slot without catching up missed reads", async () => {
  const failFrom = START+2*DAY, recoverAt = failFrom+3*DAY;
  const {runs,pending}=await simulate({
    days: 12, intervalMs: 15*MIN, pending: details(40), ordinaryFailure: true,
    restartsAt:[failFrom+3*HOUR, failFrom+2*DAY],
    status: (_recovery,now)=> now>=failFrom && now<recoverAt ? "failed" : "succeeded",
    attempt: (rows,_recovery,now)=>({recovered:now>=recoverAt?rows.slice(0,5):[],tried:[]}),
  });
  const bad=reading(runs).filter(run=>run.at>=failFrom && run.at<recoverAt);
  assert.ok(bad.length>=9 && bad.length<=10, `bounded attempts, got ${bad.length}`);
  assert.ok(bad.slice(7).every((run,i)=>run.at-bad[i+6]!.at>=DAY));
  const recovered=healthyStarts(runs).filter(at=>at>=recoverAt);
  assert.ok(recovered.length>0,`no automatic reading resumed after the source returned; ${pending.length} waiting details remain`);
  assertEverySlotReads(runs.filter(run=>run.at>=recovered[0]!),15*MIN);
  assert.equal(pending.length,0,"waiting details are fetched after recovery");
});

test("seven daily slots are consumed after the initial blocked threshold, then manual success restores normal cadence", async () => {
  const manualAt = START+12*DAY;
  const {runs,notices}=await simulate({
    days: 15, intervalMs: 15*MIN, ordinaryFailure: true, manualAt,
    restartsAt:[START+DAY, START+3*DAY, START+6*DAY, START+7*DAY],
    status: (_recovery,now)=>now<manualAt ? "failed" : "succeeded",
  });
  const bad=reading(runs).filter(run=>run.at<manualAt);
  assert.equal(bad.length,14, "seven initial failures, seven additional daily slots");
  assert.equal(notices,1,"one durable attention notice across restarts and daily failures");
  for(let i=7;i<bad.length;i++) assert.ok(bad[i]!.at-bad[i-1]!.at>=DAY, "one daily elapsed slot");
  assert.ok(healthyStarts(runs).some(at=>at>=manualAt));
  assertEverySlotReads(runs.filter(run=>run.at>=manualAt),15*MIN);
});

test("an ordinary outage that outlasts seven daily retries recovers weekly without another notice", async () => {
  const recoveredAt = START + 19 * DAY;
  const { runs, notices } = await simulate({
    days: 24, intervalMs: HOUR, tickMs: 5 * MIN, ordinaryFailure: true,
    restartsAt: [START + 10 * DAY, START + 16 * DAY],
    status: (_, now) => now < recoveredAt ? "failed" : "succeeded",
  });
  assert.equal(notices, 1);
  const reads = reading(runs);
  assert.equal(reads.filter(run => run.status === "failed").length, 15);
  for (const i of [14, 15]) {
    assert.equal(reads[i]!.at - reads[i - 1]!.at, 7 * DAY + RUN_LENGTH);
  }
  assert.equal(reads[15]!.status, "succeeded");
  assert.equal(reads[16]!.at - reads[15]!.at, HOUR + RUN_LENGTH);
});

test("a year of failed ordinary reads without a positive runtime fact never enters the daily schedule",async()=>{
  const {runs,notices}=await simulate({days:365,intervalMs:HOUR,tickMs:6*HOUR,ordinaryFailure:false,
    restartsAt:[START+7*DAY,START+30*DAY,START+180*DAY],
    status:()=> "failed"});
  assert.equal(reading(runs).length,7);
  assert.equal(notices,1);
});

test("recovery-only work that becomes available after a long temporary pressure hold comes home once",async()=>{
  const until=START+21*DAY;
  const rows=details(20);
  const desired=rows.map(row=>row.gap_id).sort();
  const ledger:string[]=[];
  const {runs,pending}=await simulate({
    days:24, intervalMs: DAY, tickMs: 5*MIN, pending:rows, restartsAt:[START+10*DAY],
    pressure:now=>now<until?[{attemptCount:1,lastPressureAt:iso(now-MIN),nextAttemptAfter:iso(until),reason:"rate_limited"}]:[],
    attempt:(available,_recovery,now)=>{
      if(now<until)return {recovered:[],tried:[]};
      const recovered=available.slice(0,10);
      ledger.push(...recovered.map(row=>row.gap_id!));
      return {recovered,tried:[]};
    }
  });
  assert.equal(pending.length,0);
  assert.equal(new Set(ledger).size,ledger.length);
  assert.deepEqual(ledger.sort(),desired);
  assert.ok(healthyStarts(runs).some(at=>at>=until));
});
