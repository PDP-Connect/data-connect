// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { formatSourceRowSchedule, isScheduled, scheduleState } from "./schedule-words.ts";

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

test("age warnings use the source's own interval and never apply to manual sync", async () => {
  const { overdueScheduleSentence } = await import("./schedule-words.ts");
  const now = new Date("2026-12-10T12:00:00Z");
  const schedule = { active_run_id: null, effective_mode: "automatic", enabled: true, interval_seconds: 3600, last_successful_at: null } as const;
  assert.equal(overdueScheduleSentence("Steam", schedule, now, "2026-12-10T11:08:00Z", PERSON), null);
  assert.equal(overdueScheduleSentence("Steam", schedule, now, "2026-12-10T10:00:00Z", PERSON), null);
  assert.ok(overdueScheduleSentence("Steam", schedule, now, "2026-12-10T09:59:59Z", PERSON));
  assert.ok(overdueScheduleSentence("Steam", { ...schedule, interval_seconds: 1200 }, now, "2026-12-10T11:08:00Z", PERSON));
  assert.equal(overdueScheduleSentence("Steam", { ...schedule, effective_mode: "manual" }, now, "2026-12-10T09:59:59Z", PERSON), null);
});
