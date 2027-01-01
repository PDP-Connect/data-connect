// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Whether a source starts by itself after its sync ended, on the real server and through restarts that forget all memory:
// the runs the scheduler starts, what the page says of them, and the notices sent to the person.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { getDb } from "../server/db.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { createSchedulerStore } from "../server/stores/scheduler-store.ts";
import { recordControllerClosing } from "../lib/controller-boot.ts";
import { connectionOf, DAY, install, installSources, MIN, PAUSE, until } from "./helpers/installed-sources.ts";

type Installed = Awaited<ReturnType<typeof installSources>>;
type Source = ReturnType<Installed["source"]>;

/** Waits until this source's `nth` run is going. */
const runs = (installed: Pick<Installed, "tick">, source: Source, nth: number) =>
  until(`run ${nth}`, () => source.reads().length === nth, installed.tick);

const closing = async () => {
  await recordControllerClosing();
};

test("a source whose sync crashes DataConnect is tried again later and more rarely, then waits, and the others go on", async (t) => {
  const installed = await installSources(t, {
    crasher: { turns: { 2: "hang", 3: "hang", 4: "hang" } },
    healthy: { always: "tell" },
  });
  const crasher = installed.source("crasher");
  const healthy = installed.source("healthy");
  await crasher.connect();
  await healthy.connect();
  t.mock.timers.tick(DAY);

  for (const [crashes, wait] of [
    [1, 5 * MIN],
    [2, 30 * MIN],
  ] as const) {
    await runs(installed, crasher, crashes + 1);
    await until("the healthy sync", () => healthy.settledRuns() === 2, installed.tick);
    const wentDown = Date.now();
    await installed.restart();
    const { hold, human_attention_needed, next_due_at } = await crasher.schedule();
    assert.deepEqual(hold, { crashes, reason: "crashed", start: "later" });
    assert.equal(human_attention_needed, false);
    assert.equal(Date.parse(next_due_at ?? ""), wentDown + wait, "the page names the end of the wait");
    await crasher.quietFor(wait - 1000, wait - 1000);
    t.mock.timers.tick(1000);
  }
  assert.equal(installed.pushes(), 0);

  await runs(installed, crasher, 4);
  await installed.restart();
  await until("the notice", () => installed.pushes() === 1);
  const waiting = await crasher.schedule();
  assert.deepEqual(waiting.hold, { crashes: 3, reason: "crashed", start: "person" });
  assert.equal(waiting.human_attention_needed, true);
  assert.equal(waiting.next_due_at, null, "the page names no time, because nothing starts by itself");

  await crasher.quietFor(3 * DAY, DAY);
  await until("the healthy syncs", () => healthy.settledRuns() >= 4, installed.tick);
  await installed.restart({ closing });
  await crasher.quietFor(3 * DAY, DAY);
  assert.equal(installed.pushes(), 1, "one notice, also after another restart");

  await crasher.sync();
  await until("the person's sync", () => crasher.runs().at(-1) === "succeeded");
  assert.equal((await crasher.schedule()).hold, null);
  await crasher.runsAfter(DAY);
});

test("Sync again on a source that waits after crashes, and crashes DataConnect again, still waits", async (t) => {
  const source = await install(t, "crashes-again", {}, "hang");
  await source.resume();
  for (const nth of [1, 2, 3]) {
    await runs(source, source, nth);
    await source.restart();
    t.mock.timers.tick(PAUSE);
  }
  await source.sync();
  await runs(source, source, 4);
  assert.equal((await source.schedule()).hold, null, "a sync that is going waits for nobody");
  await source.restart();
  await source.quietFor(3 * DAY, DAY);
  assert.deepEqual((await source.schedule()).hold, { crashes: 4, reason: "crashed", start: "person" });
});

test("closing DataConnect during a sync five times is no crash: the sync starts again at once", async (t) => {
  const source = await install(t, "closed", { 1: "hang", 2: "hang", 3: "hang", 4: "hang", 5: "hang" });
  await source.resume();
  for (const nth of [1, 2, 3, 4, 5]) {
    await runs(source, source, nth);
    await source.restart({ closing });
    assert.equal((await source.schedule()).hold, null);
  }
  await until("the sync after the last close", () => source.runs().at(-1) === "succeeded", source.tick);
  assert.equal(source.pushes(), 0);
});

for (const [what, turn, managedBrowser] of [
  ["a code", "ask-and-hang", true],
  ["an approval in another app", "ask-elsewhere-and-hang", false],
] as const) {
  test(`a source that asked for ${what} when DataConnect restarted asks once and waits for the person`, async (t) => {
    const source = await install(t, `asks-${turn}`, { 1: turn }, undefined, { managedBrowser, posture: "otp_likely" });
    await source.resume();
    await runs(source, source, 1);
    await until("the open request", () => (managedBrowser ? source.asked.length === 1 : source.assistance() === 1));
    await until("the notice while the source is asking", () => source.pushes() === 1);
    for (let restarts = 0; restarts < 2; restarts += 1) {
      await source.restart({ closing });
      await source.quietFor(2 * DAY, DAY);
      const { hold, human_attention_needed } = await source.schedule();
      assert.deepEqual(hold, { crashes: 0, reason: "asked_cut", start: "person" });
      assert.equal(human_attention_needed, true);
    }
    assert.equal(source.pushes(), 1, "no second notice");

    await source.sync();
    await until("the person's sync", () => source.runs().at(-1) === "succeeded");
    assert.equal((await source.schedule()).hold, null);
    await source.runsAfter(DAY);
  });
}

test("a source that asked for an approval in another app and got no answer tells the person once", async (t) => {
  const source = await install(t, "asks-elsewhere-unanswered", { 1: "ask-elsewhere-and-hang" }, undefined, { posture: "otp_likely" });
  await source.resume();
  await until("the open request", () => source.assistance() === 1);
  source.endHung();
  await until("the end of the sync", () => source.settledRuns() >= 1);
  await source.quietFor(2 * DAY, DAY);
  assert.equal((await source.schedule()).hold?.reason, "asked");
  assert.equal(source.pushes(), 1);
});

test("a sync that got past the question and saved one of its streams puts the source back on its schedule", async (t) => {
  const source = await install(t, "one-stream-fails", { 1: "ask-elsewhere-and-hang", 2: "extras-failed" }, undefined, { posture: "otp_likely" });
  await source.resume();
  await until("the open request", () => source.assistance() === 1);
  source.endHung();
  await until("the end of the sync", () => source.settledRuns() >= 1);
  assert.equal((await source.schedule()).hold?.reason, "asked");
  await source.sync();
  await until("the sync the person started", () => source.settledRuns() === 2);
  assert.deepEqual(source.runs(), ["failed", "failed"]);
  assert.equal((await source.schedule()).hold ?? null, null);
  await source.runsAfter(DAY);
});

for (const how of ["refused", "revoked"] as const) {
  test(`a saved key that is ${how} while nothing is syncing tells the person once, also after a restart`, async (t) => {
    const source = await install(t, `key-${how}`, {}, undefined, { savedKey: true });
    await source.pause();
    await source.saveKey();
    await source.connect();
    t.mock.timers.tick(MIN);
    await source.loseKey(how);
    await source.quietFor(2 * DAY, DAY);
    assert.deepEqual((await source.schedule()).hold, { crashes: 0, reason: "key_missing", start: "person" });
    assert.equal(source.pushes(), 1);
    await source.restart({ closing });
    await source.quietFor(2 * DAY, DAY);
    assert.equal(source.pushes(), 1, "no second notice");

    await source.saveKey();
    await source.runsAfter(DAY);
    t.mock.timers.tick(MIN);
    await source.loseKey(how);
    await source.quietFor(2 * DAY, DAY);
    assert.equal(source.pushes(), 2, "a second key that goes bad is a new notice");
  });
}

/** Turns the schedule on and lets days pass until the source failed `times` times in a row. */
async function failTimes(t: TestContext, source: Awaited<ReturnType<typeof install>>, times: number) {
  await source.resume();
  for (let nth = 1; nth <= times; nth += 1) {
    await until(`failure ${nth}`, () => source.settledRuns() === nth, () => {
      if (source.reads().length < nth) {
        t.mock.timers.tick(DAY / 4);
        source.tick();
      }
    });
  }
}

/** Starts DataConnect three more times, with a day of checks after each start. */
async function threeMoreStarts(source: Awaited<ReturnType<typeof install>>) {
  const notices: number[] = [];
  for (let starts = 0; starts < 3; starts += 1) {
    await source.restart({ closing });
    await source.quietFor(DAY, DAY);
    notices.push(source.pushes());
  }
  return notices;
}

test("a source that DataConnect gave up on after failures in a row is not given up on again at each restart", async (t) => {
  const source = await install(t, "fails-on", {}, "fail");
  await failTimes(t, source, 7);
  await source.quietFor(30 * DAY, 10 * DAY);
  // The scheduler raises the "blocked" notice together with this entry.
  assert.equal(source.noted("schedule.gave_up:"), 1);
  await threeMoreStarts(source);
  assert.equal(source.noted("schedule.gave_up:"), 1);
  assert.equal(source.noted("schedule.back_off.started:"), 1);
});

test("a key that goes bad after 3 failed syncs tells the person once, and not again at each restart", async (t) => {
  const source = await install(t, "fails-then-key", {}, "fail", { savedKey: true });
  await source.pause();
  await source.saveKey();
  await failTimes(t, source, 3);
  await source.loseKey("revoked");
  await source.quietFor(3 * DAY, DAY);
  assert.equal(source.pushes(), 1);
  assert.deepEqual(await threeMoreStarts(source), [1, 1, 1]);
});

test("a key that goes bad after the clock was set back tells the person once, and not again at each restart", async (t) => {
  const source = await install(t, "key-clock-back", {}, undefined, { savedKey: true });
  await source.pause();
  await source.saveKey();
  await source.connect();
  t.mock.timers.setTime(Date.now() - 20 * DAY);
  await source.loseKey("revoked");
  await source.quietFor(2 * DAY, DAY);
  assert.equal(source.pushes(), 1);
  assert.deepEqual(await threeMoreStarts(source), [1, 1, 1], "the sync that ended in the future is not the newest");
});

test("failures from when the computer's clock ran ahead do not stop a source that works again", async (t) => {
  const source = await install(t, "clock-ran-ahead", Object.fromEntries(Array.from({ length: 7 }, (_, n) => [n + 1, "fail" as const])));
  const right = Date.now();
  t.mock.timers.setTime(right + 400 * DAY);
  await failTimes(t, source, 7);
  t.mock.timers.setTime(right + 8 * DAY);
  await source.sync();
  await until("the sync the person started", () => source.runs().at(-1) === "succeeded");
  await source.runsAfter(DAY);
  await source.runsAfter(DAY);
  assert.deepEqual(source.runs().filter((status) => status !== "skipped").slice(-3), ["succeeded", "succeeded", "succeeded"]);
});

for (const [what, change] of [
  ["saved again", (source: Awaited<ReturnType<typeof install>>) => source.resume()],
  ["paused and resumed", async (source: Awaited<ReturnType<typeof install>>) => {
    await source.pause();
    await source.resume();
  }],
] as const) {
  test(`a schedule that is ${what} during a sync leaves the next one where it was when the sync fails`, async (t) => {
    const source = await install(t, `schedule-${what.replaceAll(" ", "-")}`, { 1: "fail-when-freed" });
    await source.resume();
    await until("the first sync", () => source.reads().length === 1);
    await change(source);
    source.endHung();
    await until("its end", () => source.settledRuns() >= 1);
    await source.quietFor(DAY - 2 * PAUSE, 2 * PAUSE);
    await source.runsAfter(4 * PAUSE);
    assert.equal(source.reads().length, 2);
  });
}

test("failures of syncs during which the schedule was saved count toward the pauses between tries", async (t) => {
  const source = await install(t, "schedule-saved-each-time", {}, "fail-when-freed");
  await source.resume();
  for (let nth = 1; nth <= 4; nth += 1) {
    await until(`sync ${nth}`, () => source.reads().length === nth, source.tick);
    await source.resume();
    source.endHung();
    await until("its end", () => source.settledRuns() >= nth);
    if (nth < 4) t.mock.timers.tick(DAY);
  }
  await source.quietFor(DAY / 2);
  assert.equal(source.noted("schedule.back_off.started:"), 1);
});

test("a source that only said what it was waiting for when DataConnect restarted starts again by itself", async (t) => {
  const source = await install(t, "tells", { 1: "tell-and-hang" });
  await source.resume();
  await runs(source, source, 1);
  await until("its word", () => source.assistance() === 1);
  await source.restart({ closing });
  await until("the next sync", () => source.runs().at(-1) === "succeeded", source.tick);
});

/** Two sources whose syncs were both going when DataConnect went down, five minutes later. */
async function twoSuspects(t: TestContext, name: string) {
  const installed = await installSources(t, {
    [`${name}-first`]: { turns: { 1: "hang", 2: "hang" } },
    [`${name}-long`]: { turns: { 1: "hang" } },
    [`${name}-second`]: { turns: { 1: "hang", 2: "hang" } },
  });
  const first = installed.source(`${name}-first`);
  const second = installed.source(`${name}-second`);
  await first.resume();
  await second.resume();
  await runs(installed, first, 1);
  await runs(installed, second, 1);
  await installed.restart();
  return { first, installed, long: installed.source(`${name}-long`), second };
}

test("two sources that were syncing when DataConnect went down are tried one after the other, beside a healthy long sync", async (t) => {
  const { first, installed, long, second } = await twoSuspects(t, "turns");
  await long.resume();
  await runs(installed, long, 1);

  t.mock.timers.tick(5 * MIN);
  const again = () => first.reads().length + second.reads().length - 2;
  await until("one of the two", () => again() === 1, installed.tick);
  const [going, waits] = first.reads().length === 2 ? [first, second] : [second, first];
  await waits.quietFor(2 * PAUSE);
  assert.equal(again(), 1, "the other waits while the first one is syncing");

  going.endHung();
  await runs(installed, waits, 2);
});

test("a paused source that crashed DataConnect does not keep the other one waiting", async (t) => {
  const { first, installed, second } = await twoSuspects(t, "paused");
  await first.pause();
  t.mock.timers.tick(5 * MIN);
  await runs(installed, second, 2);
  assert.equal(first.reads().length, 1);
});

test("a scheduled check that comes due during a sync a person started leaves no trace", async (t) => {
  const source = await install(t, "busy", { 2: "hang" });
  await source.connect();
  await source.sync();
  await runs(source, source, 2);
  await source.quietFor(2 * DAY, DAY);
  assert.deepEqual(source.runs(), ["succeeded", "running"]);
});

for (const turn of ["ask-elsewhere-and-hang", "sign-in-failed"] as const) {
  test(`an owner schedules a manual source daily and it waits through restart after ${turn}`, async (t) => {
    const source = await install(t, `owner-${turn}`, { 1: turn, 2: "fail" }, undefined, { mode: "manual", posture: "otp_likely" });
    await source.resume();
    if (turn === "ask-elsewhere-and-hang") {
      await until("the question", () => source.assistance() === 1 && source.pushes() === 1, source.tick);
      source.endHung();
    }
    await until("the end of the first run", () => source.settledRuns() === 1, source.tick);
    for (const restart of [false, true]) {
      if (restart) await source.restart({ closing });
      await source.quietFor(2 * DAY, DAY);
      const schedule = await source.schedule();
      assert.equal(schedule.interval_seconds, DAY / 1000);
      assert.equal(schedule.ineligibility_reason, null);
      assert.equal(schedule.hold?.start, "person");
      assert.equal(schedule.next_due_at, null);
      assert.equal(source.pushes(), 1);
    }
    await source.sync();
    await until("the unsuccessful attempt", () => source.settledRuns() === 2);
    await source.quietFor(DAY, DAY);
    await source.sync();
    await until("the owner signed in", () => source.runs().at(-1) === "succeeded");
    await source.runsAfter(DAY);
    assert.equal(source.pushes(), 1);
  });
}

async function chosenSchedule(t: TestContext, databaseUrl = "") {
  const connector = databaseUrl ? "owner-code-postgres" : "owner-code-sqlite";
  const source = await install(t, connector, { 1: "ask-and-stop", 2: "ask-code", 4: "sign-in-failed" }, undefined, {
    // A sign-in can succeed with nothing new. This also keeps the disposable store
    // free of records for the PostgreSQL test guard at each server start.
    mode: "manual", posture: "otp_likely", databaseUrl, itemCount: 0,
  });
  const now = new Date().toISOString();
  await createSchedulerStore().createSchedule({
    connector_id: connector, connector_instance_id: connectionOf(connector), enabled: true,
    interval_seconds: DAY / 1000, jitter_seconds: 0, created_at: now, updated_at: now,
  });
  await source.restart({ closing });
  await source.quietFor(2 * DAY, DAY);
  assert.equal(source.reads().length, 0, "an old enabled row is not consent");
  assert.ok((await source.schedule()).ineligibility_reason);
  await source.resume();
  await until("one scheduled question", () => source.asked.length === 1 && source.pushes() === 1, source.tick);
  source.expireQuestion();
  await until("the hold after the connector stops", async () => (await source.schedule()).hold?.start === "person");
  await source.quietFor(2 * DAY, DAY);
  await source.restart({ closing });
  await source.quietFor(2 * DAY, DAY);
  assert.equal(source.pushes(), 1);
  assert.equal(source.reads().length, 1);
  assert.equal((await source.schedule()).next_due_at, null);
  await source.sync();
  await until("a new question answered by hand", () => source.answered.length === 1 && source.pushes() === 2);
  await until("the hold is gone", async () => {
    const row = await source.schedule();
    return !row.active_run_id && !row.hold;
  });
  t.mock.timers.tick(DAY);
  await until("the next daily sync", () => source.reads().length === 3, source.tick);
  await until("the next sync finishes", async () => !(await source.schedule()).active_run_id);
  assert.equal(source.pushes(), 2);

  t.mock.timers.tick(DAY);
  await until("a failed sign-in", async () => (await source.schedule()).hold?.reason === "sign_in_repair", source.tick);
  await until("the sign-in notice", () => source.pushes() === 3);
  await source.restart({ closing });
  await source.quietFor(2 * DAY, DAY);
  assert.equal(source.pushes(), 3);
  assert.equal(source.reads().length, 4);
  await source.sync();
  await until("sign-in repaired", async () => {
    const row = await source.schedule();
    return source.reads().length === 5 && !row.active_run_id && !row.hold;
  });
  await source.pauseByPolicy();
  await source.restart({ closing });
  await assert.rejects(source.resume(), /schedule: 400/);
  await source.quietFor(2 * DAY, DAY);
  assert.ok((await source.schedule()).ineligibility_reason, "a policy pause wins over a saved choice");
}

test("an owner schedules a source that asks for a code on SQLite", (t) => chosenSchedule(t));
test("an owner schedules a source that asks for a code on PostgreSQL", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async (t) => {
  await withTemporaryPostgresDatabase(
    { connectionString: configuredPostgresTestUrl!, databaseName: "pdpp_owner_schedule" },
    async (url) => { await t.test("an owner schedules a daily sync", (child) => chosenSchedule(child, url)); }
  );
});
test("an owner schedules no paused source", async (t) => {
  const source = await install(t, "owner-paused", {}, undefined, { mode: "paused" });
  await assert.rejects(source.resume(), /schedule: 400/);
  assert.equal(source.reads().length, 0);
});

// These cases share the real server, schedule routes and clock on each storage backend.
function scheduleCase(name: string, check: (t: TestContext, connector: string, databaseUrl: string) => Promise<void>) {
  test(`schedule guard ${name} on SQLite`, (t) => check(t, `guard-${name}-sqlite`, ""));
  test(`schedule guard ${name} on PostgreSQL`, { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async (t) => {
    await withTemporaryPostgresDatabase(
      { connectionString: configuredPostgresTestUrl!, databaseName: "pdpp_schedule_guard" },
      async (url) => { await t.test(name, (child) => check(child, `guard-${name}-postgres`, url)); }
    );
  });
}

for (const mode of ["automatic", "manual"]) {
  scheduleCase(`pause-${mode}`, async (t, connector, databaseUrl) => {
    const source = await install(t, connector, {}, undefined, { databaseUrl, posture: "otp_likely", mode, itemCount: 0 });
    await source.resume();
    await until("first sync", async () => source.reads().length === 1 && !(await source.schedule()).active_run_id, source.tick);
    await source.pauseByPolicy();
    assert.ok((await source.schedule()).ineligibility_reason);
    await source.quietFor(2 * DAY, DAY);
  });
}

scheduleCase("resume", async (t, connector, databaseUrl) => {
  const source = await install(t, connector, {}, undefined, { databaseUrl, posture: "otp_likely", mode: "manual", itemCount: 0 });
  await source.pause();
  assert.equal(await source.agentToggle(true), 400);
  await source.resume();
  await until("chosen sync", async () => source.reads().length === 1 && !(await source.schedule()).active_run_id, source.tick);
  assert.equal(await source.agentToggle(false), 200);
  await source.restart({ closing });
  assert.equal(await source.agentToggle(true), 200);
  t.mock.timers.tick(DAY);
  await until("resumed sync", async () => source.reads().length === 2 && !(await source.schedule()).active_run_id, source.tick);
});

scheduleCase("clock", async (t, connector, databaseUrl) => {
  const source = await install(t, connector, { 1: "ask-and-stop" }, undefined, { databaseUrl, posture: "otp_likely", mode: "manual", itemCount: 0 });
  await source.resume();
  await until("question", () => source.asked.length === 1 && source.pushes() === 1, source.tick);
  source.expireQuestion();
  await until("hold", async () => (await source.schedule()).hold?.reason === "asked");
  t.mock.timers.setTime(Date.now() - 3 * DAY);
  await source.quietFor(PAUSE);
  await source.restart({ closing });
  await source.quietFor(PAUSE);
  assert.equal((await source.schedule()).hold?.start, "person");
  assert.equal(source.pushes(), 1);
  await source.sync();
  await until("repair", async () => source.reads().length === 2 && !(await source.schedule()).active_run_id);
  assert.equal((await source.schedule()).hold, null);
  await source.restart({ closing });
  assert.equal((await source.schedule()).hold, null);
  t.mock.timers.tick(DAY);
  await until("healthy sync", async () => source.reads().length === 3 && !(await source.schedule()).active_run_id, source.tick);
  assert.equal((await source.schedule()).hold, null);
});

scheduleCase("save-after-clock-change", async (t, connector, databaseUrl) => {
  const source = await install(t, connector, { 1: "ask-and-stop", 2: "ask-and-stop" }, undefined, {
    databaseUrl, savedKey: true, mode: "manual", posture: "otp_likely", itemCount: 0,
  });
  await source.saveKey();
  await source.resume();
  await until("first question", () => source.asked.length === 1, source.tick);
  source.expireQuestion();
  await until("first hold", async () => (await source.schedule()).hold?.start === "person");
  t.mock.timers.setTime(Date.now() - 3 * DAY);
  assert.equal((await source.schedule()).hold?.start, "person");
  await source.saveKey();
  assert.equal((await source.schedule()).hold, null, "the sign-in was saved after the unanswered question");
  t.mock.timers.setTime(Date.now() - 3 * DAY);
  await until("next question", () => source.asked.length === 2, source.tick);
  source.expireQuestion();
  await until("second question ends", async () => !(await source.schedule()).active_run_id);
  assert.equal((await source.schedule()).hold?.start, "person", "the earlier save cannot answer a later question");
  await source.quietFor(DAY, DAY);
});

scheduleCase("legacy-sign-in", async (t, connector, databaseUrl) => {
  const source = await install(t, connector, { 1: "sign-in-failed" }, undefined, {
    databaseUrl, savedKey: true, mode: "manual", posture: "otp_likely", itemCount: 0,
  });
  await source.saveKey("username_password");
  t.mock.timers.tick(MIN);
  await source.resume();
  await until("failed sign-in", async () => (await source.schedule()).hold?.reason === "sign_in_repair", source.tick);
  t.mock.timers.tick(MIN);
  await source.saveKey("username_password", "replacement-secret");
  // The upgrade adds a nullable column. No run order was saved with the old sign-in.
  if (databaseUrl) {
    await postgresQuery("UPDATE connector_instance_credentials SET saved_after_run = NULL WHERE connector_instance_id = $1", [connectionOf(connector)]);
  } else {
    getDb().prepare("UPDATE connector_instance_credentials SET saved_after_run = NULL WHERE connector_instance_id = ?").run(connectionOf(connector));
  }
  await source.restart({ closing });
  assert.equal(source.reads().length, 1, "no successful sync since the sign-in");
  assert.equal((await source.schedule()).hold, null, "the owner already replaced the failed sign-in");
  t.mock.timers.tick(DAY);
  await until("next scheduled sync", async () => source.reads().length === 2 && !(await source.schedule()).active_run_id, source.tick);
  assert.ok((await source.schedule()).last_successful_at);
});
