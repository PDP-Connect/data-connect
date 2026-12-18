// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { formatSourceRowSchedule, isScheduled, lastSuccessfulSync, scheduleState, sourceLastSyncAge } from "./schedule-words.ts";

const hourly = { effective_mode: "automatic", enabled: true, interval_seconds: 3600 } as const;

// F5: one answer to "is anything scheduled", read by every sentence.
test("a schedule is unknown, manual or scheduled; only scheduled promises a retry", () => {
  assert.deepEqual(scheduleState(undefined), { kind: "unknown" });
  assert.deepEqual(scheduleState(null), { kind: "manual" });
  assert.deepEqual(scheduleState({ ...hourly, effective_mode: "manual" }), { kind: "manual" });
  assert.deepEqual(scheduleState({ ...hourly, enabled: false }), { kind: "manual" });
  assert.deepEqual(scheduleState(hourly), { every: "about every hour", kind: "scheduled" });
  assert.equal(isScheduled(hourly), true);
  assert.equal(formatSourceRowSchedule({ ...hourly, interval_seconds: 1234 * 60 }), "Every 1,234 minutes");
  assert.equal(isScheduled({ ...hourly, effective_mode: "manual" }), false);
  assert.equal(isScheduled(undefined), false);
});

const PERSON = { language: "en-US", zone: 0 } as const;

// Round 8 (F1): a schedule that has not produced a sync for a long time must not read as if all is well.
test("an overdue schedule says what is true: it should check, but the last successful sync was long ago", async () => {
  const words = (await import("./schedule-words.ts")) as unknown as {
    overdueScheduleSentence?: (name: string, schedule: Record<string, unknown>, now: Date, lastSuccessfulAt: string | null | undefined, person: { language: string; zone: string | number }) => string | null;
  };
  const now = new Date("2026-12-10T12:00:00Z");
  const schedule = { effective_mode: "automatic", enabled: true, interval_seconds: 3600, last_successful_at: "2026-11-30T12:00:00Z", next_due_at: "2026-11-30T13:00:00Z" };
  assert.equal(words.overdueScheduleSentence?.("Steam", schedule, now, undefined, PERSON), "It should check about every hour, but the last successful sync was Nov\u00a030.");
  assert.equal(words.overdueScheduleSentence?.("Steam", { ...schedule, last_successful_at: "2026-12-10T11:30:00Z" }, now, undefined, PERSON), null);
  assert.equal(words.overdueScheduleSentence?.("Steam", { ...schedule, last_successful_at: null }, now, undefined, PERSON), null);
  assert.equal(words.overdueScheduleSentence?.("Steam", { ...schedule, effective_mode: "manual" }, now, undefined, PERSON), null);
});

// The server fills last_successful_at from scheduler history only; a source last synced by hand has it null (round 9 verify).
test("an overdue schedule falls back to the page's own last-synced time when the server sent none", async () => {
  const { overdueScheduleSentence } = await import("./schedule-words.ts");
  const now = new Date("2026-12-10T12:00:00Z");
  const scheduleFields = { active_run_id: null, effective_mode: "automatic", enabled: true, interval_seconds: 3600, last_successful_at: null };
  const schedule = scheduleFields as never;
  assert.equal(overdueScheduleSentence("Steam", schedule, now, "2026-11-30T12:00:00Z", PERSON), "It should check about every hour, but the last successful sync was Nov\u00a030.");
  assert.equal(overdueScheduleSentence("Steam", schedule, now, null, PERSON), null);
  // A sync started by hand an hour ago counts, though the scheduler last succeeded on Nov 30.
  assert.equal(overdueScheduleSentence("Steam", { ...scheduleFields, last_successful_at: "2026-11-30T12:00:00Z" } as never, now, "2026-12-10T11:30:00Z", PERSON), null);
});

// Risk: the last successful sync was worded in UTC and en-US whatever the viewer's zone and language.
test("an overdue schedule words the last successful sync in the viewer's own day and language", async () => {
  const { overdueScheduleSentence } = await import("./schedule-words.ts");
  const now = new Date("2026-12-10T12:00:00Z");
  const schedule = { active_run_id: null, effective_mode: "automatic", enabled: true, interval_seconds: 3600, last_successful_at: "2026-11-30T03:00:00Z" } as never;
  const sentence = (person: { language: string; zone: string | number }, at?: string) =>
    overdueScheduleSentence("Steam", at ? { ...(schedule as object), last_successful_at: at } as never : schedule, now, null, person);
  assert.equal(sentence({ language: "en-US", zone: "America/Los_Angeles" }), "It should check about every hour, but the last successful sync was Nov\u00a029.");
  assert.equal(sentence({ language: "en-US", zone: 0 }), "It should check about every hour, but the last successful sync was Nov\u00a030.");
  assert.equal(sentence({ language: "en-GB", zone: "Asia/Tokyo" }, "2026-11-30T20:00:00Z"), "It should check about every hour, but the last successful sync was 1\u00a0Dec.");
  assert.equal(sentence({ language: "en-GB", zone: 0 }, "2026-11-30T20:00:00Z"), "It should check about every hour, but the last successful sync was 30\u00a0Nov.");
});

// Risk: an unreadable device sync date shadowed a valid health/run date, so both
// Home and Data sources called a synced source never-synced; and a valid but
// stale device date shadowed a newer health/run date, so a recently synced
// source kept naming the stale date everywhere.
test("lastSuccessfulSync names the latest parseable candidate, skipping unparseable ones", () => {
  const source = (last_device_sync_at: string, last_success_at: string, last_at: string | null) => ({
    connection_health: { last_success_at },
    last_device_sync_at,
    last_successful_run: last_at ? { last_at } : null,
  }) as unknown as Parameters<typeof lastSuccessfulSync>[0];
  const now = Date.parse("2026-09-26T12:00:00Z");
  assert.equal(lastSuccessfulSync(source("not-a-date", "2026-09-24T12:00:00Z", "2026-09-24T12:00:00Z"), now), "2026-09-24T12:00:00Z");
  assert.equal(lastSuccessfulSync(source("", "not-a-date", "2026-09-24T12:00:00Z"), now), "2026-09-24T12:00:00Z");
  assert.equal(lastSuccessfulSync(source("2026-09-25T12:00:00Z", "2026-09-24T12:00:00Z", null), now), "2026-09-25T12:00:00Z");
  // Device summary lagging days behind health: the health date is the last sync.
  assert.equal(lastSuccessfulSync(source("2026-09-20T12:00:00Z", "2026-09-24T12:00:00Z", "2026-09-22T12:00:00Z"), now), "2026-09-24T12:00:00Z");
  // A successful run newer than both device and health wins too.
  assert.equal(lastSuccessfulSync(source("2026-09-20T12:00:00Z", "2026-09-22T12:00:00Z", "2026-09-24T12:00:00Z"), now), "2026-09-24T12:00:00Z");
  assert.equal(lastSuccessfulSync(source("not-a-date", "", null), now), null);
  assert.equal(lastSuccessfulSync(source("not-a-date", "also-not-a-date", "nope"), now), null);
});

// Risk: one clock-skewed future candidate (a device a month ahead) won latest-wins,
// so every surface named a future "Last synced", the source sorted least urgent,
// and the overdue sentence stayed silent until the future date passed.
test("lastSuccessfulSync ignores future candidates beyond a small clock-skew allowance", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const source = (last_device_sync_at: string, last_success_at: string, last_at: string | null) => ({
    connection_health: { last_success_at },
    last_device_sync_at,
    last_successful_run: last_at ? { last_at } : null,
  }) as unknown as Parameters<typeof lastSuccessfulSync>[0];
  // The skewed device date must not shadow the real last success two months ago.
  assert.equal(
    lastSuccessfulSync(source("2027-01-24T12:00:00Z", "2026-10-24T12:00:00Z", "2026-10-20T12:00:00Z"), now),
    "2026-10-24T12:00:00Z",
  );
  // Every candidate in the future: no sync that has happened is known.
  assert.equal(lastSuccessfulSync(source("2027-01-24T12:00:00Z", "2027-01-01T12:00:00Z", null), now), null);
  // A stamp moments ahead (a fast clock) still counts as the sync it was.
  assert.equal(
    lastSuccessfulSync(source("2026-12-24T12:02:00Z", "2026-12-20T12:00:00Z", null), now),
    "2026-12-24T12:02:00Z",
  );
});

test("a future last-success date does not silence the overdue sentence", async () => {
  const { overdueScheduleSentence } = await import("./schedule-words.ts");
  const now = new Date("2026-12-24T12:00:00Z");
  const schedule = { active_run_id: null, effective_mode: "automatic", enabled: true, interval_seconds: 3600, last_successful_at: "2027-01-24T12:00:00Z" } as never;
  // The scheduler's skewed future date is ignored; the real last sync is overdue.
  assert.match(
    overdueScheduleSentence("Steam", schedule, now, "2026-10-24T12:00:00Z", PERSON) ?? "",
    /last successful sync was Oct/,
  );
  // No past sync at all behind the future date: nothing honest to date, so no sentence.
  assert.equal(overdueScheduleSentence("Steam", schedule, now, null, PERSON), null);
});

test("the overdue sentence names the newer health date, not a stale device date", async () => {
  const { overdueScheduleSentence } = await import("./schedule-words.ts");
  const now = new Date("2026-12-10T12:00:00Z");
  const schedule = { active_run_id: null, effective_mode: "automatic", enabled: true, interval_seconds: 3600, last_successful_at: null } as never;
  const source = (last_device_sync_at: string, last_success_at: string) => ({
    connection_health: { last_success_at },
    last_device_sync_at,
    last_successful_run: null,
  }) as unknown as Parameters<typeof lastSuccessfulSync>[0];
  // Both long past, health newer: the sentence dates the last sync by health.
  const staleDevice = source("2026-11-20T12:00:00Z", "2026-11-30T12:00:00Z");
  assert.equal(
    overdueScheduleSentence("Steam", schedule, now, lastSuccessfulSync(staleDevice, now.getTime()), PERSON),
    "It should check about every hour, but the last successful sync was Nov\u00a030.",
  );
  // Health synced within two intervals though the device date is stale: not overdue.
  const recentHealth = source("2026-11-20T12:00:00Z", "2026-12-10T11:30:00Z");
  assert.equal(overdueScheduleSentence("Steam", schedule, now, lastSuccessfulSync(recentHealth, now.getTime()), PERSON), null);
});

test("sourceLastSyncAge clamps a stamp inside the skew allowance to just now", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const ahead = sourceLastSyncAge("2026-12-24T12:02:00Z", now, PERSON);
  assert.ok(ahead);
  assert.doesNotMatch(ahead.age, /in 2 minutes/);
  assert.equal(ahead.age, sourceLastSyncAge("2026-12-24T12:00:00Z", now, PERSON)?.age);
  // Beyond the allowance there is no honest age to name.
  assert.equal(sourceLastSyncAge("2026-12-24T12:06:00Z", now, PERSON), null);
});
