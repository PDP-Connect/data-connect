// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatSourceRowSchedule } from "../lib/schedule-words.ts";
import { buildSchedulePractice, scheduleChoices, scheduledSources, scheduleRefusalReason, scheduleSentence, scheduleSummaryLine, syncingOnSchedule } from "./schedule-presentation.ts";

test("practice inputs cover mixed, 32 paused, and empty schedules", () => {
  assert.equal(buildSchedulePractice("mixed")?.length, 6);
  assert.equal(buildSchedulePractice("paused")?.length, 32);
  assert.equal(buildSchedulePractice("none")?.length, 0);
  assert.equal(buildSchedulePractice("unknown"), null);
});
test("an archived entry has no schedule: Schedules neither lists nor counts it", () => {
  const [live, other] = buildSchedulePractice("mixed")!;
  const archived = { ...other!, source_visibility: "archived" as const, status: "paused" as const };
  const listed = scheduledSources([live!, archived]);
  assert.deepEqual(listed.map((source) => source.connection_id), [live!.connection_id]);
  assert.equal(scheduleSummaryLine(listed.length, 0, false), "1 data source · 0 on a schedule.");
});
test("paused prints one sentence; local devices have no schedule choice", () => {
  const rows = buildSchedulePractice("mixed")!;
  assert.equal(scheduleSentence(rows[4]!), "Paused");
  assert.equal(scheduleSentence(rows[3]!), "Only when you choose Sync now");
  assert.match(scheduleSentence(rows[5]!), /^Syncs when /);
  assert.equal(scheduleChoices(rows[5]!).length, 0);
});
test("choices respect recommendation and retain unusual present intervals", () => {
  const row = buildSchedulePractice("mixed")![2]!;
  const choices = scheduleChoices(row);
  assert.ok(choices.some((choice) => choice.seconds === 2700 && choice.label.endsWith(" · now")));
  assert.ok(!choices.some((choice) => choice.seconds === 3600));
  assert.ok(choices.some((choice) => choice.label.includes("recommended")));
});

test("a paused data source without a schedule says Paused alone", () => {
  const row = buildSchedulePractice("mixed")![3]!;
  assert.equal(scheduleSentence({ ...row, status: "paused" }), "Paused");
});

test("collector schedule sentences name the device when the server supplies it", () => {
  assert.equal(scheduleSentence(buildSchedulePractice("mixed")![5]!, Date.now(), "Work computer"), "Syncs when Work computer sends records");
});

test("automatic timing stays honest when the next run is not known", () => {
  const source = buildSchedulePractice("mixed")![0]!;
  assert.match(scheduleSentence({ ...source, schedule: { ...source.schedule!, next_due_at: null } }), /^About every day$/);
});
test("a source that waits for the person names no next time", () => {
  const source = buildSchedulePractice("mixed")![0]!;
  assert.equal(scheduleSentence({ ...source, schedule: { ...source.schedule!, hold: { crashes: 3, reason: "crashed", start: "person" }, next_due_at: null } }), "Waiting for you");
});
test("the current standard interval is marked even when it is recommended", () => {
  const source = buildSchedulePractice("mixed")![0]!;
  assert.match(scheduleChoices(source).find(row => row.seconds === 86400)!.label, /recommended.*now/);
});

test("a refused schedule change names what to do first, and only when that is the cause", () => {
  const source = { ...buildSchedulePractice("mixed")![3]!, status: "active" as const };
  assert.equal(scheduleRefusalReason(source, "Example source", true), null);
  assert.match(scheduleRefusalReason({ ...source, status: "draft" as never }, "Example source", true)!, /not set up yet\. Finish setting it up/);
  assert.match(scheduleRefusalReason({ ...source, status: "revoked" }, "Example source", true)!, /is removed\. Bring it back on its page/);
  assert.match(scheduleRefusalReason({ ...source, status: "paused" as const }, "Example source", true)!, /is paused\. It won’t sync until you resume it\./);
  // Only turning automatic syncs on is refused for a source that needs the person there; a failed Pause has another cause.
  const attended = { ...source, refresh_policy: { background_safe: false, recommended_mode: "manual" as const } };
  assert.equal(scheduleRefusalReason(attended, "Example source", true), null);
  assert.ok(scheduleChoices(attended).some(choice => choice.seconds === 86400));
  const paused = { ...source, refresh_policy: { recommended_mode: "paused" as const } };
  assert.deepEqual(scheduleChoices(paused), []);
  assert.match(scheduleRefusalReason(paused, "Example source", true)!, /paused/);
  assert.equal(scheduleRefusalReason(attended, "Example source", false), null);
  assert.equal(scheduleRefusalReason({ ...source, refresh_policy: { background_safe: true, recommended_mode: "manual" as const } }, "Example source", true), null);
});

test("only a paused device source says where to resume it", async () => {
  const { pausedScheduleReason } = await import("./schedule-presentation.ts");
  const rows = buildSchedulePractice("mixed")!;
  assert.equal(pausedScheduleReason({ ...rows[5]!, status: "paused" }, "Work computer"), "Resume syncing from Work computer.");
  assert.equal(pausedScheduleReason({ ...rows[3]!, status: "paused" }), null);
});

test("a paused source does not count as syncing on a schedule", () => {
  const rows = buildSchedulePractice("mixed")!;
  assert.equal(syncingOnSchedule([]), 0);
  assert.equal(syncingOnSchedule([rows[0]!]), 1);
  assert.equal(syncingOnSchedule([rows[0]!, { ...rows[1]!, status: "paused" }, rows[2]!]), 2);
});

test("a known next sync is shown in the schedule sentence", () => {
  const source = buildSchedulePractice("mixed")![0]!;
  assert.match(scheduleSentence(source), /next sync in about 3 hours/);
});

test("choice labels use dots, not nested brackets", () => {
  const choices = scheduleChoices(buildSchedulePractice("mixed")![2]!);
  for (const choice of choices) { assert.doesNotMatch(choice.label, /[()]/); }
  assert.ok(choices.some((choice) => /^.+ · recommended/.test(choice.label)));
});

test("the summary line counts with the right plurals and says 'on a schedule'", async () => {
  const { scheduleSummaryLine } = await import("./schedule-presentation.ts");
  assert.equal(scheduleSummaryLine(1, 1, false), "1 data source, on a schedule.");
  assert.equal(scheduleSummaryLine(34, 34, false), "34 data sources, all on a schedule.");
  assert.equal(scheduleSummaryLine(2, 2, true), "2 data sources · 2 on a schedule on this page.");
  assert.equal(scheduleSummaryLine(6, 2, false), "6 data sources · 2 on a schedule.");
  assert.equal(scheduleSummaryLine(3, 0, true), "3 data sources · 0 on a schedule on this page.");
});

test("an overdue source waiting for browser sign-in does not promise a sync", () => {
  const source = buildSchedulePractice("mixed")![0]!;
  const waiting = { ...source, owner_state: { evidence_as_of: "2026-11-24T10:00:00Z", owner_of_state: "owner", posture: "observed", resolver: "needs_owner" }, rendered_verdict: { annotations: [], channel: "calm", detail: {}, forward_statement: "Sign in again.", pill: { label: "Can’t collect", tone: "amber" }, progress: { gaps_drained_last_run: null, headline: "Sign in again.", last_refreshed_at: null, mode: "scheduled", records_committed_last_run: null, retained_records: null }, required_actions: [{ affects: [], audience: "owner", cta: "Sign in again", kind: "reauth", satisfied_when: { kind: "credential_present_and_unrejected" }, surface: { kind: "browser_session" }, terminal: false, urgency: "now" }], streams: [], trace: {} }, schedule: { ...source.schedule!, next_due_at: "2020-01-01T00:00:00Z" } } as unknown as typeof source;
  assert.equal(scheduleSentence(waiting), "Needs you to sign in again");
});

test("a schedule that is off reads as the person’s own choice", () => {
  const source = buildSchedulePractice("mixed")![0]!;
  const off = { ...source, owner_state: { resolver: "owner_paused" } as typeof source.owner_state, schedule: { ...source.schedule!, enabled: false } };
  assert.equal(scheduleSentence(off), "Only when you choose Sync now");
});

test("a removed source is not counted as syncing on a schedule", () => {
  const removed = { source_kind: "account", status: "revoked", schedule: { enabled: true } } as never;
  assert.equal(syncingOnSchedule([removed]), 0);
});

test("a known scheduled time counts down and never becomes a future time after it passes", () => {
  const due = Date.parse("2026-12-10T12:00:00Z");
  const source = buildSchedulePractice("mixed")![0]!;
  const displayed = { ...source, schedule: { ...source.schedule!, next_due_at: new Date(due).toISOString() } };
  assert.equal(scheduleSentence(displayed, due - 2 * 3_600_000), "Every day · next sync in about 2 hours");
  assert.equal(scheduleSentence(displayed, due - 15 * 60_000), "Every day · next sync due soon");
  assert.equal(scheduleSentence(displayed, due), "Every day · next sync due soon");
  assert.equal(scheduleSentence(displayed, due + 2 * 3_600_000), "Every day · next sync due soon");
});

test("known multi-day schedules use the same cadence on Schedules and Data sources", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const source = buildSchedulePractice("mixed")![0]!;
  for (const days of [2, 3]) {
    const schedule = { ...source.schedule!, interval_seconds: days * 86_400, next_due_at: new Date(now + 2 * 3_600_000).toISOString() };
    const cadence = formatSourceRowSchedule(schedule);
    assert.equal(cadence, `Every ${days} days`);
    assert.equal(scheduleSentence({ ...source, schedule }, now), `${cadence} · next sync in about 2 hours`);
  }
});
