// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  DAILY_SLOT_INTERVAL_MS as DAY,
  observationVetoesDailyRead,
  planDailySlot,
  readDailySlotStart,
  type DailySlotHistoryRow,
} from "../runtime/scheduler-daily-slot.ts";
import { createScheduler } from "../runtime/scheduler.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createPostgresSchedulerStore, createSqliteSchedulerStore, type SchedulerRunHistoryRecord, type SchedulerStore } from "../server/stores/scheduler-store.ts";

import { systemScope } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const SCOPE = systemScope("invented daily reading slots test");
const START = Date.parse("2026-01-01T00:00:00Z");
const iso = (n: number) => new Date(n).toISOString();
const cause = "terminal:connector_reported_failed";
const failed = (n: number, optional: Partial<DailySlotHistoryRow> = {}): DailySlotHistoryRow => ({
  runId: `fictional-${n}`, status: "failed", startedAt: iso(START+n), completedAt: iso(START+n),
  ordinaryRead: true, recoveryOnly: false, marker: null, triggerKind: "scheduled", ...optional,
});
const plan = (rows: readonly DailySlotHistoryRow[], now = START + DAY, baseIntervalMs = 15*60_000, blocked = true) =>
  planDailySlot({rows, blocked, failureClass: cause, baseIntervalMs, now});

test("a claim can veto a daily schedule but no hint or true flag proves an ordinary read", () => {
  for (const hint of [undefined, "retry_by_runtime", {action:"retry_by_runtime",retryable:true}])
    assert.equal(observationVetoesDailyRead({recovery_hint:hint,retryable:true}), false);
  for (const hint of [
    "not_retriable", "manual_action_required", "refresh_credentials", "retry_on_connector_upgrade",
    "update_selector", "upstream_unblock", "unknown", {retryable:true}, {action:"retry_by_runtime",retryable:false},
  ]) assert.equal(observationVetoesDailyRead({recovery_hint:hint}), true, JSON.stringify(hint));
  assert.equal(observationVetoesDailyRead({retryable:false}), true);
  for (const code of ["authentication_error","permission_error","approval_required"])
    assert.equal(observationVetoesDailyRead({code}), true);
  // Absent runtime fact remains stopped, even if the connector supplied a true hint.
  assert.equal(plan([failed(0,{ordinaryRead:null})]), null);
  assert.equal(plan([failed(0,{ordinaryRead:false})]), null);
});

test("durable reservation count and wall-clock bounds survive repeated ticks, restart and slower schedule", () => {
  const first = failed(0);
  assert.equal(plan([first],START+DAY-1)?.reservation,null);
  const slot = plan([first],START+DAY)?.reservation;
  assert.ok(slot);
  assert.equal(slot.count,1);
  const marked = {...first, marker:slot};
  // No completed reading since the reservation. Wait a full day and repeat the same slot.
  assert.equal(plan([marked],START+DAY*2-1)?.reservation,null);
  assert.equal(plan([marked],START+DAY*2)?.reservation?.count,1);
  const after = failed(DAY+1000);
  assert.equal(plan([after,marked],START+1000)?.reservation,null,"backwards clock");
  assert.equal(plan([after,marked],START+2*DAY-1)?.reservation,null);
  assert.equal(plan([after,marked],START+2*DAY+1000)?.reservation?.count,2);
  assert.equal(plan([after,marked],START+7*DAY,7*DAY)?.reservation,null);
  assert.equal(plan([after,marked],START+8*DAY+1000,7*DAY)?.reservation?.count,2);
  const lastMarker = {...marked,marker:{count:7,at:iso(START+DAY),failureClass:cause}};
  assert.equal(plan([after,lastMarker],START+8*DAY+999)?.reservation,null);
  const weekly = plan([after,lastMarker],START+8*DAY+1000)?.reservation;
  assert.equal(weekly?.count,8);
  assert.equal(readDailySlotStart(weekly)?.count,8);
  assert.equal(plan([failed(DAY+1000,{ordinaryRead:false}),lastMarker])?.mode,"stopped");
  assert.equal(plan([failed(DAY+1000,{triggerKind:"manual",status:"succeeded",ordinaryRead:false}),lastMarker],START+2*DAY,DAY,false),null);
  const manualFailure = failed(DAY+1000,{triggerKind:"manual"});
  assert.equal(plan([manualFailure,lastMarker],START+3*DAY)?.reservation?.count,1);
});

test("every retry boundary respects the last observation, the clock and the slower schedule", () => {
  for (const count of [1, 2, 3, 4, 5, 6, 7, 8, 9, 100]) {
    const marked = failed(0, { marker: { count, at: iso(START + DAY), failureClass: cause } });
    for (const base of [DAY / 24, 3 * DAY, 10 * DAY]) {
      for (const outcome of ["interrupted", "failed", "success", "manual", "veto", "unknown"] as const) {
        const latest = failed(DAY + 1, {
          status: outcome === "success" ? "succeeded" : "failed",
          triggerKind: outcome === "manual" ? "manual" : "scheduled",
          ordinaryRead: outcome === "unknown" ? null : outcome !== "veto",
        });
        const interrupted = outcome === "interrupted";
        const rows = interrupted ? [marked] : [latest, marked];
        const nextCount = interrupted ? count : count + 1;
        const due = START + DAY + (interrupted ? 0 : 1) + Math.max(base, nextCount <= 7 ? DAY : 7 * DAY);
        for (const offset of [-1, 0, 1]) {
          const result = plan(rows, due + offset, base, false);
          if (outcome === "success" || outcome === "manual") assert.equal(result, null);
          else if (outcome === "veto" || outcome === "unknown") assert.equal(result?.mode, "stopped");
          else {
            assert.equal(result?.nextAt, iso(due));
            assert.equal(result?.reservation?.count, offset < 0 ? undefined : nextCount);
            assert.equal(result?.reservation?.previousAt, offset >= 0 && interrupted ? marked.marker!.at : undefined);
          }
        }
      }
    }
  }
});

async function browserRetry(store: SchedulerStore, base: SchedulerRunHistoryRecord, instance: string) {
  const row = { ...base, connectorInstanceId: instance, runId: instance + "-first" };
  await store.appendRunHistory(row);
  await store.reserveDailySlot!(SCOPE, instance, row.runId, { count: 8, at: iso(START + DAY), failureClass: cause });
  await store.appendRunHistory({ ...row, runId: instance + "-next", completedAt: iso(START + DAY + 1) });
  const records: string[] = [];
  let launches = 0;
  async function boot(route: "busy" | "missing" | "ready") {
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    const scheduler = createScheduler({
      connectors: [{
        connectorId: row.connectorId, connectorInstanceId: instance, connectorPath: "/unused", intervalMs: DAY,
        manifest: { capabilities: { refresh_policy: { background_safe: true, recommended_mode: "automatic" } } },
        ownerSubjectId: "owner", ownerToken: "token",
      }],
      dailySlotScope: SCOPE,
      isManagedConnector: () => true,
      now: () => START + 10 * DAY,
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: record => records.push(record.status),
      onRunSettledForTest: () => finish(),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: route === "missing" ? null : async (_, options) => {
        if (route === "busy") return { run_id: "wait", status: "waiting_for_browser_surface", trace_id: "trace" };
        if (!await options.beforeScheduledStart?.()) return { run_id: "no", status: "not_started", trace_id: "trace" };
        launches++;
        return { run_id: instance + "-real", status: "succeeded", trace_id: "trace" };
      },
      schedulerStore: { ...store, getSchedule: async () => ({
        connector_id: row.connectorId, connector_instance_id: instance, generation: "one", enabled: true,
        interval_seconds: 86400, jitter_seconds: 0, created_at: iso(START), updated_at: iso(START),
      }) },
    });
    try {
      scheduler.start();
      await settled;
    } finally {
      scheduler.retire();
    }
  }
  await boot("busy");
  const latest = async () => (await store.listDailySlotHistory!(SCOPE, instance))[0];
  assert.equal((await latest())?.marker, null, "a browser wait cannot spend the week");
  await boot("missing");
  await boot("busy");
  assert.deepEqual(records, ["skipped"], "one wait across restarts, even with no routing");
  await boot("ready");
  assert.equal(launches, 1);
  const claimed = await store.getProductRunHistoryForConnectionRunId!(instance, instance + "-next");
  assert.equal(readDailySlotStart(claimed?.factsJson?.daily_slot_started)?.count, 9);
}

async function futureReservation(store: SchedulerStore, base: SchedulerRunHistoryRecord, instance: string) {
  const ahead = START + 400 * DAY;
  const runId = instance + "-future";
  await store.appendRunHistory({ ...base, connectorInstanceId: instance, runId, completedAt: iso(ahead) });
  const future = { count: 9, at: iso(ahead + DAY), failureClass: cause };
  assert.ok(await store.reserveDailySlot!(SCOPE, instance, runId, future));
  const persisted = await store.getProductRunHistoryForConnectionRunId!(instance, runId);
  const legacy = persisted?.factsJson?.daily_slot_started as { count: number };
  assert.equal(legacy.count, 6, "0.22.0 must see one daily try left after a failed weekly attempt");
  const read = async (now: number) => plan(await store.listDailySlotHistory!(SCOPE, instance), now, DAY, false);
  const first = await read(START);
  assert.equal(first?.nextAt, iso(START + 7 * DAY), "bound the wait to a week after the clock correction");
  assert.equal(first?.reservation, null);
  assert.ok(first?.clockCorrection);
  const { previousAt, runId: target, ...marker } = first.clockCorrection;
  assert.equal(target, runId);
  assert.equal(marker.count, future.count);
  assert.equal(await store.reserveDailySlot!(SCOPE, instance, runId, marker, previousAt), true);
  assert.equal(await store.reserveDailySlot!(SCOPE, instance, runId, marker, previousAt), false);
  assert.equal((await read(START + 6 * DAY))?.nextAt, first.nextAt, "a restart cannot move the deadline");
  assert.equal((await read(START + 7 * DAY))?.reservation?.count, 9);
}

async function interruptedRetry(store: SchedulerStore, base: SchedulerRunHistoryRecord, instance: string) {
  const first = { ...base, connectorInstanceId: instance, runId: instance + "-first" };
  await store.appendRunHistory(first);
  const marker = { count: 7, at: iso(START + DAY), failureClass: cause };
  assert.ok(await store.reserveDailySlot!(SCOPE, instance, first.runId, marker));
  for (const [index, reason] of ["controller_restarted", "controller_terminated_before_run_finished"].entries()) {
    await store.appendRunHistory({ ...first, runId: instance + index, status: index ? "abandoned" : "failed",
      terminalReason: reason, factsJson: null, completedAt: iso(START + DAY + index) });
  }
  const read = async () => plan(await store.listDailySlotHistory!(SCOPE, instance), START + 2 * DAY);
  const claim = (await read())?.reservation;
  assert.ok(claim, "a restart cannot strand an ordinary read");
  const { runId, previousAt, ...replacement } = claim;
  assert.equal(runId, first.runId);
  assert.equal(replacement.count, 7);
  const replace = () => store.reserveDailySlot!(SCOPE, instance, runId, replacement, previousAt);
  assert.equal((await Promise.all(Array.from({ length: 8 }, replace))).filter(Boolean).length, 1);
  assert.equal((await read())?.reservation, null, "no second launch on this tick");
  await store.appendRunHistory({ ...first, runId: instance + "-asking", status: "abandoned",
    terminalReason: "controller_terminated_while_awaiting_owner_interaction", factsJson: null });
  assert.equal((await read())?.mode, "stopped", "a question cut short still needs the person");
  await store.appendRunHistory({ ...first, runId: instance + "-veto", factsJson: { ordinary_schedule_read: false } });
  await store.appendRunHistory({ ...first, runId: instance + "-cut", status: "abandoned",
    terminalReason: "controller_terminated_before_run_finished", factsJson: null });
  assert.equal((await read())?.mode, "stopped", "a restart cannot hide a refusal");
  assert.equal(await store.reserveDailySlot!(SCOPE, instance, runId,
    { ...replacement, at: iso(START + 3 * DAY) }, replacement.at), false, "a stale claim cannot bypass a newer refusal");
}

/** The clock ran ahead for a long time, seven tries were used up, the clock was corrected and a manual sync worked. */
async function correctedClock(store: SchedulerStore, base: SchedulerRunHistoryRecord, instance: string) {
  const ahead = START + 400*DAY;
  const row = {...base,connectorInstanceId:instance};
  for (let i=0;i<70;i++) {
    const at = iso(ahead+i*1000);
    await store.appendRunHistory({...row,runId:`${instance}-${i}`,startedAt:at,completedAt:at});
  }
  assert.equal(await store.reserveDailySlot!(SCOPE,instance,`${instance}-69`,{count:7,at:iso(ahead),failureClass:cause}),true);
  await store.appendRunHistory({...row,runId:`${instance}-manual`,status:"succeeded",terminalReason:null,
    factsJson:null,startedAt:iso(START),completedAt:iso(START)});
  const rows = await store.listDailySlotHistory!(SCOPE,instance);
  assert.equal(rows[0]?.runId,`${instance}-manual`);
  assert.equal(plan(rows,START+DAY,DAY,false),null,"the working sync ends the stopped stint");
}

test("SQLite atomically consumes only an ordinary runtime failure's slot and preserves other facts", async () => {
  const db = initDb(":memory:");
  try {
    const store = createSqliteSchedulerStore();
    const base: SchedulerRunHistoryRecord = {
      attempt:1, checkpointSummary:null, connectorId:"fictional", connectorInstanceId:"fictional-a",
      completedAt:iso(START), knownGaps:[], recordsEmitted:0, runId:"first", source:{id:"fictional",kind:"connector"},
      startedAt:iso(START), status:"failed", terminalReason:"connector_reported_failed",
      factsJson:{ordinary_schedule_read:true},
    };
    await store.appendRunHistory(base);
    db.prepare("UPDATE run_history SET facts_json = json_set(facts_json, '$.other', json(?)) WHERE run_id = ?")
      .run(JSON.stringify({keep:true,n:null}),"first");
    await store.appendRunHistory(base);
    const rows = await store.listDailySlotHistory!(SCOPE, "fictional-a");
    assert.equal(rows[0]?.ordinaryRead,true);
    const marker = {count:1,at:iso(START+DAY),failureClass:cause};
    assert.equal(await store.reserveDailySlot!(SCOPE, "fictional-b","first",marker),false);
    const reservations = await Promise.all(Array.from({length:8},()=>store.reserveDailySlot!(SCOPE,"fictional-a","first",marker)));
    assert.equal(reservations.filter(Boolean).length,1);
    assert.equal(await store.reserveDailySlot!(SCOPE, "fictional-a","first",marker),false);
    assert.deepEqual((await store.listDailySlotHistory!(SCOPE, "fictional-a"))[0]?.marker,marker);
    const persisted = db.prepare("SELECT facts_json FROM run_history WHERE run_id = ?").get("first") as {facts_json:string};
    assert.deepEqual(JSON.parse(persisted.facts_json).other,{keep:true,n:null});
    await store.appendRunHistory({...base,runId:"second",startedAt:iso(START-1000),completedAt:iso(START-1000),factsJson:{ordinary_schedule_read:true}});
    assert.equal((await store.listDailySlotHistory!(SCOPE, "fictional-a"))[0]?.runId,"second","durable order, not wall time");
    assert.equal(await store.reserveDailySlot!(SCOPE, "fictional-a","first",marker),false,"old failure cannot reserve");
    db.prepare("UPDATE run_history SET actor_type = 'local_device' WHERE run_id = ?").run("second");
    assert.equal((await store.listDailySlotHistory!(SCOPE, "fictional-a"))[0]?.ordinaryRead,null);
    assert.equal(await store.reserveDailySlot!(SCOPE, "fictional-a","second",{...marker,count:2}),false,"only runtime facts count");
    await browserRetry(store, base, "fictional-browser");
    await futureReservation(store, base, "fictional-future");
    await interruptedRetry(store, base, "fictional-cut");
    await correctedClock(store, base, "fictional-clock");
  } finally { closeDb(); }
});

test("both daily slot stores reject a missing or fabricated system scope before touching storage", async () => {
  const fabricated = {kind:"system",purpose:"not a scope made by the composition root"} as never;
  const marker = {count:1,at:iso(START+DAY),failureClass:cause};
  const sqlite = createSqliteSchedulerStore();
  const postgres = createPostgresSchedulerStore();
  for (const scope of [undefined as never, fabricated]) {
    assert.throws(()=>sqlite.listDailySlotHistory!(scope,"invented"),/install-wide scope is required/);
    assert.throws(()=>sqlite.reserveDailySlot!(scope,"invented","invented",marker),/install-wide scope is required/);
    await assert.rejects(async()=>postgres.listDailySlotHistory!(scope,"invented"),/install-wide scope is required/);
    await assert.rejects(async()=>postgres.reserveDailySlot!(scope,"invented","invented",marker),/install-wide scope is required/);
  }
});

test("PostgreSQL atomically consumes one of eight simultaneous daily reservations and preserves ordinary facts", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is unset",
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl, databaseName:"daily_slot_reservation",
    closeConnections: closePostgresStorage,
  }, async databaseUrl => {
    await initPostgresStorage({backend:"postgres",databaseUrl});
    const store = createPostgresSchedulerStore();
    const instance = "fictional-daily-" + randomUUID();
    const first = randomUUID(), second = randomUUID();
    const base: SchedulerRunHistoryRecord = {
      attempt:1, checkpointSummary:null, connectorId:"fictional", connectorInstanceId:instance,
      completedAt:iso(START), knownGaps:[], recordsEmitted:0, runId:first, source:{id:"fictional",kind:"connector"},
      startedAt:iso(START), status:"failed", terminalReason:"connector_reported_failed",
      factsJson:{ordinary_schedule_read:true},
    };
    const marker = {count:1,at:iso(START+DAY),failureClass:cause};
    try {
      await store.appendRunHistory(base);
      await postgresQuery("UPDATE run_history SET facts_json = jsonb_set(facts_json, '{other}', $1::jsonb) WHERE connector_instance_id = $2 AND run_id = $3",[JSON.stringify({keep:true,n:null}),instance,first]);
      await store.appendRunHistory(base);
      assert.equal((await store.listDailySlotHistory!(SCOPE,instance))[0]?.ordinaryRead,true);
      assert.equal(await store.reserveDailySlot!(SCOPE,instance+"-wrong",first,marker),false);
      const reservations=await Promise.all(Array.from({length:8},()=>store.reserveDailySlot!(SCOPE,instance,first,marker)));
      assert.equal(reservations.filter(Boolean).length,1);
      assert.equal(await store.reserveDailySlot!(SCOPE,instance,first,marker),false);
      assert.deepEqual((await store.listDailySlotHistory!(SCOPE,instance))[0]?.marker,marker);
      const persisted=await postgresQuery<{facts_json:{other:unknown}}>("SELECT facts_json FROM run_history WHERE connector_instance_id = $1 AND run_id = $2",[instance,first]);
      assert.deepEqual(persisted.rows[0]?.facts_json.other,{keep:true,n:null});
      await store.appendRunHistory({...base,runId:second,startedAt:iso(START-1000),completedAt:iso(START-1000)});
      assert.equal((await store.listDailySlotHistory!(SCOPE,instance))[0]?.runId,second);
      assert.equal(await store.reserveDailySlot!(SCOPE,instance,first,marker),false);
      await postgresQuery("UPDATE run_history SET actor_type = 'local_device' WHERE connector_instance_id = $1 AND run_id = $2",[instance,second]);
      assert.equal((await store.listDailySlotHistory!(SCOPE,instance))[0]?.ordinaryRead,null);
      assert.equal(await store.reserveDailySlot!(SCOPE,instance,second,{...marker,count:2}),false);
      await browserRetry(store, base, instance+"-browser");
      await futureReservation(store, base, instance+"-future");
      await interruptedRetry(store, base, instance+"-cut");
      await correctedClock(store, base, instance+"-clock");
    } finally {
      await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])",[[instance,instance+"-clock",instance+"-cut",instance+"-future",instance+"-browser"]]);
    }
  });
});

test("the next daily try waits a day after a long daily run ends, not after it starts", () => {
  const slot = plan([failed(0)], START + DAY)?.reservation;
  assert.ok(slot);
  const marked = {...failed(0), marker: slot};
  // The daily try itself took twelve hours before it failed.
  const longRun = failed(DAY, {completedAt: iso(START + DAY + 12 * 60 * 60_000)});
  const early = plan([longRun, marked], START + 2 * DAY + 60_000);
  assert.equal(early?.reservation, null, "no second try twelve hours after the long one ended");
  assert.equal(early?.nextAt, iso(START + 2 * DAY + 12 * 60 * 60_000));
  assert.equal(plan([longRun, marked], START + 2 * DAY + 12 * 60 * 60_000)?.reservation?.count, 2);
});
