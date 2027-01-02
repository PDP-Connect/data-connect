// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dataSourceServiceName } from "@pdpp/display/data-source-service-name";
import test from "node:test";
import { toSourceInstanceView, toSourcesView, sourceRowMenuItems } from "../sources/sources-view-model.ts";
import type { RefConnectionHealthSnapshot, RefConnectorSummary, RefRenderedVerdict, RefRequiredAction } from "./ref-client.ts";
import { formatLocalTime } from "../settings/plain-text.ts";
import { countNoun, gapDetailSentences } from "./not-copied-words.ts";
import { ASK_TO_UPDATE, CUT_OFF_BY_CLOSE, canStartSync, NO_UPDATE_READY, stopNeedsUpdate, manifestCredentialKind, sourceAnswer, sourceStateSentence, sourceStatusWords, unrecognisedStopReason, type SourceStatusRow } from "./source-status-words.ts";
import { resolveSyncCause, retryPendingForRun, UNRECOGNISED_REASON_STOP } from "./sync-cause.ts";

const NOW = new Date("2026-11-24T12:00:00.000Z");
const SUCCESS = "2026-11-24T10:00:00.000Z";

test("a generic stop uses the reported next step, and an incompatible version needs an update", () => {
  const evidence = { reason: "runtime_error", connector_error: { code: "invented_block", recovery_hint: { action: "refresh_credentials" } } };
  assert.equal(resolveSyncCause(evidence, "Invented").action, "Sign in again");
  assert.equal(resolveSyncCause(evidence, "Invented").sentence, "Invented asked for a new sign-in.");
  const failed = { ...fixture(11).last_run!, status: "failed" as const, failure_reason: "protocol_capability_unsupported" };
  const value = source({ last_run: failed, owner_state: { ...healthyState, resolver: "system_degraded" }, manual_start: { admitted: true } });
  assert.equal(stopNeedsUpdate(value), true);
  assert.equal(sourceAnswer(value, { now: NOW, updateReady: true, viewerCanUpdateConnectors: true }).action?.kind, "update_connector");
  assert.equal(sourceAnswer(value, { now: NOW, updateReady: false }).action, null);
});

test("a stopped first setup cannot still be waiting for the person", () => {
  const cancelled = { ...fixture(11).last_run!, status: "cancelled" as const, failure_reason: "owner_cancelled" };
  const value = source({ last_run: cancelled, owner_state: { ...healthyState, resolver: "needs_owner" }, total_records_state: "known_zero", connection_health: health({ last_success_at: null }), rendered_verdict: verdict("Can’t collect", [requiredAction({ surface: { kind: "provider_interaction" } })]) });
  const answer = sourceAnswer(value, { now: NOW, viewerIsRunOwner: true });
  assert.equal(answer.sentence.text, "You stopped setup.");
  assert.equal(answer.needsYou, false);
  assert.equal(answer.action?.label, "Start again");
});

test("a retired setup shell is never connected even with unavailable counts and leftover kinds", () => {
  const value = source({ source_visibility: "setup_failed", status: "revoked", total_records_state: "unobserved", total_records: 0, streams: ["messages"], last_successful_run: null, connection_health: health({ last_success_at: null }) });
  assert.equal(sourceStateSentence(value, { now: NOW, name: "Northwind" }).text, "Example source was never connected.");
  assert.equal(sourceStatusWords(value, { now: NOW }).action?.label, "Set up again");
});

test("manifest service names, not old package labels, name the status sentence", () => {
  const examples = ["anthropic_live", "discord_browser", "github_browser", "oura_browser", "perplexity", "slack_browser", "strava_browser", "tiktok", "x_browser"];
  for (const id of examples) {
    const url = new URL(`../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/${id}/manifest.json`, import.meta.url);
    const manifest = JSON.parse(readFileSync(url, "utf8")) as { display_name?: string; source?: { display?: { name?: string } } };
    const authored = manifest.source?.display?.name?.trim();
    assert.ok(authored, id);
    const name = dataSourceServiceName(manifest, id);
    const value = source({ connector_id: id, connector_display_name: "Old (Browser Sign-In)", source_visibility: "setup_failed", status: "revoked", total_records_state: "unobserved", total_records: 0, last_successful_run: null, connection_health: health({ last_success_at: null }) });
    const sentence = sourceStateSentence(value, { now: NOW, name, serviceName: name }).text;
    assert.equal(sentence, `${authored} was never connected.`, id);
    assert.doesNotMatch(sentence, /\((?:browser sign-in|browser session|live session)\)/i, id);
  }
});

test("a device with zero waiting records has no send-failure state", () => {
  const value = source({ source_kind: "local_device", local_device_progress: { records_pending: 0 } as RefConnectorSummary["local_device_progress"], owner_state: { resolver: "needs_owner" } as RefConnectorSummary["owner_state"], rendered_verdict: verdict("Some records stuck", [requiredAction({ surface: { kind: "local_device" } })]) });
  assert.doesNotMatch(sourceStateSentence(value, { now: NOW, name: "Northwind", unsentRecords: 0 }).text, /could not send|stuck/);
  assert.equal(sourceStatusWords(value, { now: NOW }).action, null);
});

test("reading stopped despite a recent check-in is a problem on the shared source row and page", () => {
  const value = source({ source_kind: "local_device", local_device_progress: { records_pending: 0,
    reading_stopped: { since: "2026-11-21T12:00:00Z", reason: "blocked", device_name: "Den PC" } } as RefConnectorSummary["local_device_progress"] });
  const answer = sourceAnswer(value, { now: NOW });
  assert.equal(answer.problem, true);
  assert.equal(answer.row, 25);
  assert.equal(answer.action?.kind, "view_device");
  assert.match(sourceStateSentence(value, { now: NOW, name: "Northwind" }).text, /Den PC/);
});

function health(overrides: Partial<RefConnectionHealthSnapshot> = {}): RefConnectionHealthSnapshot {
  return {
    axes: { attention: "none", coverage: "complete", freshness: "fresh", outbox: "idle" },
    badges: { stale: false, syncing: false },
    last_success_at: SUCCESS,
    next_action: null,
    next_attempt_at: null,
    reason_code: null,
    state: "healthy",
    unknown_reasons: [],
    ...overrides,
  };
}

function requiredAction(overrides: Partial<RefRequiredAction> = {}): RefRequiredAction {
  return {
    affects: [],
    audience: "owner",
    cta: "Review this source",
    kind: "reauth",
    satisfied_when: { kind: "credential_present_and_unrejected" },
    surface: { kind: "browser_session" },
    terminal: false,
    urgency: "now",
    ...overrides,
  };
}

function verdict(label: RefRenderedVerdict["pill"]["label"] = "Healthy", actions: RefRequiredAction[] = []): RefRenderedVerdict {
  return {
    annotations: [],
    channel: "calm",
    detail: {},
    forward_statement: "The source is ready.",
    pill: { label, tone: label === "Collected, not independently checked" ? "grey" : label === "Healthy" || label === "Import complete" ? "green" : "amber" },
    progress: {
      gaps_drained_last_run: null,
      headline: "Current status.",
      last_refreshed_at: null,
      mode: "scheduled",
      records_committed_last_run: null,
      retained_records: null,
    },
    required_actions: actions,
    streams: [],
    trace: {},
  };
}

// A fixture that lists streams in its collection report and no record counts holds nothing of them: a measured zero.
function heldNothing(overrides: Partial<RefConnectorSummary>): Partial<RefConnectorSummary> {
  if (overrides.stream_records || !overrides.collection_report) return overrides;
  const stream_records = overrides.collection_report.map(({ stream }) => ({ stream, record_count: 0, retained_record_count: 0, count_state: "known_zero" as const, last_updated: null }));
  return { ...overrides, stream_records };
}

function source(rawOverrides: Partial<RefConnectorSummary> = {}): RefConnectorSummary {
  const overrides = heldNothing(rawOverrides);
  return {
    connection_health: health(),
    connection_id: "source-test-id",
    connector_id: "sample",
    display_name: "Example source",
    connector_display_name: "Example source",
    freshness: {},
    last_run: null,
    last_successful_run: null,
    manifest_version: null,
    next_action: null,
    rendered_verdict: verdict(),
    schedule: null,
    streams: [],
    total_records: 0,
    ...overrides,
  };
}

const healthyState = { evidence_as_of: SUCCESS, owner_of_state: "system" as const, posture: "observed" as const, resolver: "healthy" as const };

function assertRow(row: SourceStatusRow, words: string, tone: "plain" | "attention" | "accent" | "faint", expectedAction: ReturnType<typeof sourceStatusWords>["action"] = null, seeLastSync = false) {
  // DIRECTION.md, "One status table": row 2 is not a needs-you row.
  const needsYou = row !== 2 && expectedAction?.filled === true;
  assert.deepEqual(sourceStatusWords(fixture(row), { now: NOW }), { row, words, tone, action: expectedAction, needsYou, ...(seeLastSync ? { seeLastSync: true } : {}) });
}

function fixture(row: SourceStatusRow): RefConnectorSummary {
  const base = source({ owner_state: healthyState });
  switch (row) {
    case 1: return source({ ...base, source_visibility: "archived", status: "paused" });
    case 2: return source({ ...base, revoked_at: "2026-11-20T12:00:00Z", source_visibility: "setup_failed" });
    case 3: return source({ ...base, connector_implementation: { connector_id: "sample", state: "not_installed" }, status: "revoked" });
    case 4: return source({ ...base, connector_implementation: { connector_id: "sample", state: "not_installed" }, terminal_setup_disposition: "verified_empty" });
    case 5: return source({ ...base, owner_state: { ...healthyState, resolver: "needs_owner" }, terminal_setup_disposition: "unverified_missing_counts" });
    case 6: return source({ ...base, terminal_setup_disposition: "unverified_zero" });
    case 7: return source({ ...base, terminal_setup_disposition: "verified_empty" });
    case 8: return source({ ...base, owner_state: { ...healthyState, owner_of_state: "owner", resolver: "needs_owner" }, rendered_verdict: verdict("Can’t collect", [requiredAction()]) });
    case 9: return source({ ...base, owner_state: { ...healthyState, owner_of_state: "owner", resolver: "setup_in_progress" } });
    case 10: return source({ ...base, owner_state: { ...healthyState, owner_of_state: "owner", resolver: "owner_paused" }, status: "paused" });
    case 11: return source({ ...base, last_run: { event_count: 0, failure_reason: null, finished_at: null, first_at: SUCCESS, last_at: SUCCESS, run_id: "run-test", started_at: SUCCESS, status: "started" }, owner_state: { ...healthyState, resolver: "collecting" } });
    case 12: return source({ ...base, schedule: { active_run_id: null, automation_mode: "unattended", automation_summary: "Automatic", connector_id: "sample", created_at: SUCCESS, effective_mode: "automatic", enabled: true, human_attention_needed: false, ineligibility_reason: null, interval_seconds: 3600, jitter_seconds: 0, last_error_code: null, last_finished_at: null, last_started_at: null, last_successful_at: SUCCESS, minimum_interval_warning: null, next_due_at: null, notification_posture: "none", object: "schedule", recommended_policy: null, scheduler_backoff: { backoff_applied: true, consecutive_failures: 2, next_run_at: null, reason_class: "retry", recommended_health_state: "cooling_off" }, trigger_kind: "scheduled", updated_at: SUCCESS }, owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Missing data") });
    case 13: return source({ ...base, owner_state: { ...healthyState, resolver: "blocked_maintainer" } });
    case 14: return source({ ...base, owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Missing optional data") });
    case 15: return source({ ...base, owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Some records stuck") });
    case 16: return source({ ...base, owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Missing data") });
    case 17: return source({ ...base, owner_state: { ...healthyState, owner_of_state: "owner", resolver: "refresh_due" } });
    case 18: return source({ ...base, owner_state: { ...healthyState, resolver: "healthy" }, rendered_verdict: verdict("Import complete") });
    case 19: return source({ ...base, owner_state: healthyState, rendered_verdict: verdict("Healthy"), connection_health: health({ lateness: { state: "on_time" } }) });
    case 20: return source({ ...base, owner_state: { ...healthyState, posture: "frozen-since-last-run" }, rendered_verdict: verdict("Healthy") });
    case 21: return source({ ...base, owner_state: { ...healthyState, resolver: "not_measured" }, rendered_verdict: verdict("Collected, not independently checked"), last_successful_run: { event_count: 0, failure_reason: null, finished_at: SUCCESS, first_at: SUCCESS, last_at: SUCCESS, run_id: "run-success", started_at: SUCCESS, status: "succeeded" } });
    case 22: return source({ ...base, owner_state: { ...healthyState, resolver: "not_measured" }, last_successful_run: null, source_kind: "manual", connection_health: health({ last_success_at: null }) });
    case 23: return source({ ...base, owner_state: undefined, rendered_verdict: verdict("Healthy") });
    case 24: return source({ ...base, owner_state: undefined, rendered_verdict: null, connection_health: health({ last_success_at: null }), status: undefined, source_visibility: undefined });
    case 25: return source({ ...base, source_kind: "local_device", local_device_progress: { records_pending: 0, reading_stopped: { since: SUCCESS, reason: "incomplete", device_name: "Den PC" } } as RefConnectorSummary["local_device_progress"] });
  }
}

test("row 1 words a removed data source whose records are kept", () => assertRow(1, "Removed", "faint"));
// DIRECTION.md, "One status table": row 2 is faint with an outlined action.
test("row 2 words a setup that never completed", () => assertRow(2, "Example source was never connected.", "faint", { kind: "continue_setup", label: "Set up again", filled: true }));
test("row 3 words a revoked source", () => assertRow(3, "Disconnected", "faint", { kind: "sync_again", label: "Sync again", filled: false }));
test("a removed source that cannot come back says it needs a new setup", () => {
  const archive = source({ ...fixture(3), source_binding_kind: "historical_archive" });
  assert.equal(sourceStatusWords(archive, { now: NOW }).action?.label, "Set up again");
  assert.equal(sourceStateSentence(archive, { now: NOW, name: "Northwind", serviceName: "Northwind" }).text, "Northwind needs a new setup. Your old records stay where they are.");
});
test("row 4 keeps records visible and offers no install for an unpublished connector", () => {
  const result = sourceStatusWords(source({
    connector_implementation: { connector_id: "sample", state: "not_published" },
    status: "paused",
  }), { now: NOW });
  assert.equal(result.words, "Example source can’t sync in this version of DataConnect yet. Your records are kept.");
  assert.equal(result.tone, "plain");
  assert.equal(result.action, null);
});

test("row 4 asks the owner to wait during an automatic restore", () => {
  const value = source({
    ...fixture(4),
    connector_implementation: { connector_id: "sample", state: "restoring" },
  });
  const copy = "Restoring the Example source connection…";
  assert.deepEqual(sourceStatusWords(value, { now: NOW }), {
    row: 4, words: copy, tone: "faint", action: null, needsYou: false,
  });
  assert.deepEqual(sourceStateSentence(value, { now: NOW, name: "Example source" }), { text: copy, slot: null });
  assert.ok(!sourceRowMenuItems(toSourceInstanceView(value, { now: NOW })).some((item) => item.kind === "sync"));
});
test("row 4 offers Repair for a missing or deliberately uninstalled connector", () => assertRow(4, "Example source needs a repair.", "attention", { kind: "install", label: "Repair", filled: true }));
test("row 5 uses the server action or starts a sync when no server action exists", () => {
  const status = sourceStatusWords(fixture(5), { now: NOW });
  // DIRECTION.md, one status table row 5: the needs-you status has one next action.
  assert.deepEqual(status.action, { kind: "sync_now", label: "Try again", filled: true });

  const serverAction = sourceStatusWords(source({
    ...fixture(5),
    rendered_verdict: verdict("Can’t collect", [requiredAction({ cta: "Review setup" })]),
  }), { now: NOW });
  assert.deepEqual(serverAction.action, { kind: "review_setup", label: "Review setup", filled: true });

  const unavailableServerAction = sourceStatusWords(source({
    ...fixture(5),
    rendered_verdict: verdict("Can’t collect", [requiredAction({ satisfied_when: { kind: "none" } })]),
  }), { now: NOW });
  assert.deepEqual(unavailableServerAction.action, { kind: "sync_now", label: "Try again", filled: true });

  const pausedDevice = sourceStatusWords(source({
    ...fixture(5),
    source_kind: "local_device",
    status: "paused",
  }), { now: NOW });
  assert.deepEqual(pausedDevice.action, { kind: "view_device", label: "View this device", filled: true });
});
// Round 2 sources brief P3: first-sync retries use one action label.
test("first-sync retry actions use one label for both unverified first-sync rows", () => {
  const rowFive = sourceStatusWords(fixture(5), { now: NOW }).action;
  const rowSix = sourceStatusWords(fixture(6), { now: NOW }).action;
  assert.equal(rowFive?.label, "Try again");
  assert.equal(rowSix?.label, "Try again");
});
test("row 6 words an unverified empty first sync", () => assertRow(6, "DataConnect couldn’t confirm that any Example source records were saved.", "attention", { kind: "retry_first_sync", label: "Try again", filled: true }));
test("row 7 words a verified empty first sync", () => assertRow(7, "DataConnect checked Example source and found no records. If you expected some, check that this is the account you meant", "plain", { kind: "review_result", label: "Review result", filled: false }));
test("row 8 words a required owner action", () => assertRow(8, "Needs you to sign in again", "attention", { kind: "server_cta", label: "Review this source", filled: true }));
test("a lifecycle-paused source stays out of needs-you when an owner action is stored", () => {
  const result = sourceStatusWords(source({
    status: "paused",
    owner_state: { ...healthyState, owner_of_state: "owner", resolver: "needs_owner" },
    rendered_verdict: verdict("Can’t collect", [requiredAction({ kind: "reauth", surface: { kind: "browser_session" } })]),
  }), { now: NOW });
  assert.deepEqual(result, { row: 10, words: "Paused · last synced 2 hours ago", tone: "faint", action: { kind: "resume", label: "Resume", filled: false }, needsYou: false });
});
test("a schedule that is off on a connected source is the choice to sync by hand, not a pause", () => {
  const schedule = fixture(12).schedule;
  assert.ok(schedule);
  const ownerPaused = source({
    status: "active",
    schedule: { ...schedule, enabled: false, scheduler_backoff: null },
    owner_state: { ...healthyState, owner_of_state: "owner", resolver: "owner_paused" },
    source_binding_kind: "historical_archive",
    rendered_verdict: verdict("Healthy", [requiredAction({ kind: "reattach_schedule", cta: "Resume schedule", surface: { kind: "schedule" } })]),
  });
  assert.deepEqual(sourceStatusWords(ownerPaused, { now: NOW }), {
    row: 20,
    words: "Only when you choose Sync now · last synced 2 hours ago",
    tone: "plain",
    action: { kind: "sync_now", label: "Sync now", filled: false },
    needsYou: false,
  });
  assert.equal(sourceStateSentence(ownerPaused, { now: NOW, name: "Example source" }).text, "Only when you choose Sync now. Last synced 2 hours ago.");

  const noSuccess = source({
    ...ownerPaused,
    connection_health: health({ last_success_at: null }),
    last_successful_run: null,
    rendered_verdict: verdict("Healthy"),
  });
  assert.equal(sourceStatusWords(noSuccess, { now: NOW }).action?.kind, "sync_now");
  assert.equal(sourceStateSentence(noSuccess, { now: NOW, name: "Example source" }).text, "Only when you choose Sync now.");
});
test("row 9 words setup in progress", () => assertRow(9, "Setup in progress", "attention", { kind: "continue_setup", label: "Continue setup", filled: true }));
test("row 10 words a paused source with the time it last synced", () => assertRow(10, "Paused · last synced 2 hours ago", "faint", { kind: "resume", label: "Resume", filled: false }));
test("a paused source that never synced says Paused alone", () => {
  const never = source({ ...fixture(10), connection_health: health({ last_success_at: null }), last_successful_run: null });
  assert.equal(sourceStatusWords(never, { now: NOW }).words, "Paused");
});
test("a paused archive sentence mentions sign-in only when repair is available", () => {
  // Round 2 sources brief P2: claim that sign-in is kept only when one exists.
  const archive = source({ ...fixture(10), source_binding_kind: "historical_archive" });
  assert.match(
    sourceStateSentence(archive, { now: NOW, name: "Example source", signInRepairAvailable: false }).text,
    /^Paused\. Your records are kept\./,
  );
  assert.match(
    sourceStateSentence(archive, { now: NOW, name: "Example source", signInRepairAvailable: true }).text,
    /^Paused\. Your records and sign-in are kept\./,
  );
  assert.match(
    sourceStateSentence({ ...archive, credential_kind: "api_key" }, { now: NOW, name: "Example source", signInRepairAvailable: true }).text,
    /^Paused\. Your records are kept\.(?! The saved key)/,
  );
});
test("row 11 words an active sync", () => assertRow(11, "Syncing now", "plain"));
test("a queued retry outranks an earlier maintainer verdict", () => {
  const lastRun = fixture(11).last_run;
  assert.ok(lastRun);
  const result = sourceStatusWords(source({
    last_run: { ...lastRun, status: "pending" },
    owner_state: { ...healthyState, resolver: "blocked_maintainer" },
  }), { now: NOW });
  assert.equal(result.row, 11);
});
test("row 12 words an automatic retry; the row adds no button, and the server’s manual start is not taken away", () => {
  const answer = sourceStatusWords(fixture(12), { now: NOW });
  assert.deepEqual(answer, { row: 12, words: "Trying again on its own · last synced 2 hours ago", tone: "plain", action: null, needsYou: false });
});
test("row 13 words a stop DataConnect could not name, with the step", () => assertRow(13, "The last sync stopped. DataConnect couldn’t tell why.", "plain", { kind: "sync_now", label: "Try again", filled: true }));
test("row 14 words missing optional data", () => assertRow(14, "Some optional data is missing · last synced 2 hours ago", "plain", null, true));
test("row 15 words stuck records", () => assertRow(15, "Some records couldn’t be saved yet · last synced 2 hours ago", "plain", null, true));
test("row 16 words another degraded result", () => assertRow(16, "The last sync stopped. DataConnect couldn’t tell why.", "plain", { kind: "sync_now", label: "Try again", filled: true }));
test("row 17 words an old copy of a source that is checked only on request", () => assertRow(17, "Last synced 2 hours ago. DataConnect checks Example source only when you ask.", "plain", { kind: "sync_now", label: "Sync now", filled: false }));
test("row 17 says a refresh is due only when a schedule is on", () => {
  const due = { ...fixture(17), schedule: automaticSchedule };
  assert.equal(sourceStatusWords(due, { now: NOW }).words, "Last synced 2 hours ago");
  assert.equal(sourceStateSentence(due, { now: NOW, name: "Example source" }).text, "Last synced 2 hours ago. It should sync about every hour.");
});
// Sweep 1210 row 17: a source two days behind on an hourly schedule said "Last synced … It should sync about every hour."
// above and "It should check about every hour, but the last successful sync was …" in the Schedule row. One sentence: the second.
test("row 17 on a source far behind its schedule is the one overdue sentence, not two", () => {
  const behind = { ...fixture(17), schedule: { ...(automaticSchedule as object), last_successful_at: "2026-11-22T12:00:00.000Z" }, last_device_sync_at: "2026-11-22T12:00:00.000Z" } as never;
  const sentence = sourceStateSentence(behind, { now: NOW, name: "Example source" });
  assert.match(sentence.text, /^It should check about every hour, but the last successful sync was /);
  assert.doesNotMatch(sentence.text, /Last synced|It should sync about/);
  assert.equal(sentence.overdueScheduleStated, true);
  assert.equal(sourceStatusWords(behind, { now: NOW }).words, "Last synced 2 days ago", "the list row keeps its short words");
  const onTime = sourceStateSentence({ ...fixture(17), schedule: automaticSchedule }, { now: NOW, name: "Example source" });
  assert.equal(onTime.overdueScheduleStated, undefined, "two hours behind an hourly schedule is not overdue: the older sentence stands");
});
test("row 18 words a completed import", () => assertRow(18, "Imported 2 hours ago", "plain"));
test("row 19 says up to date when healthy, green, observed and on time", () => assertRow(19, "Up to date · synced 2 hours ago", "plain"));
test("row 20 words a healthy source without a proven on-time schedule", () => assertRow(20, "Synced 2 hours ago", "plain"));
test("row 21 words a source with a past successful sync and no measured state", () => assertRow(21, "Synced 2 hours ago", "plain"));
test("the unchecked pill belongs to row 21, not the row 20 fixture", () => {
  assert.equal(fixture(20).rendered_verdict?.pill.label, "Healthy");
  assert.equal(fixture(21).rendered_verdict?.pill.label, "Collected, not independently checked");
  // DIRECTION.md row 21: use plain words instead of the banned word "gaps".
  assert.equal(sourceStateSentence(fixture(21), { now: NOW, name: "Example source" }).text, "Synced 2 hours ago.");
});

test("pending detail work uses one shared sentence for rows 19 and 20", () => {
  // DIRECTION.md rows 19–20: pending detail wording belongs to the shared sentence function.
  for (const row of [19, 20] as const) {
    assert.equal(
      sourceStateSentence(fixture(row), { now: NOW, name: "Example source", pendingDetails: true }).text,
      "Last synced 2 hours ago."
    );
  }
});
test("pending detail work never appends a second state to a stronger sentence", () => {
  // Intake repair: before this round the page added the note on every row; row 16 must not lose it.
  assert.equal(
    sourceStateSentence(fixture(16), { now: NOW, name: "Example source", pendingDetails: true }).text,
    sourceStateSentence(fixture(16), { now: NOW, name: "Example source" }).text
  );
});
test("row 22 words a manual import with no completed import", () => assertRow(22, "Nothing imported yet", "plain"));
test("the stable pill code takes priority over its label", () => {
  const modern = verdict("Healthy");
  const value = source({
    owner_state: null,
    rendered_verdict: { ...modern, pill: { ...modern.pill, code: "missing_optional_data" } },
  });
  assert.equal(sourceStatusWords(value, { now: NOW, zone: "UTC" }).words, "Some optional data is missing · last synced 2 hours ago");
});

test("last-sync time uses the reader’s language and calendar day", () => {
  assert.equal(sourceStatusWords(fixture(19), { now: NOW, language: "fr-FR", zone: "UTC" }).words, "Up to date · synced il y a 2 heures");
  assert.equal(sourceStatusWords(fixture(19), { now: NOW, zone: "Etc/GMT+11" }).words, "Up to date · synced yesterday");
});

test("row 23 uses the pill when the owner state is missing", () => assertRow(23, "Synced 2 hours ago", "plain"));
test("row 24 is used when lifecycle and pill evidence are absent", () => assertRow(24, "DataConnect can’t tell how this data source is doing", "faint", null, true));

test("row 8 chooses words from each owner action surface and preserves its CTA", () => {
  const cases = [
    ["browser_session", "Needs you to sign in again"],
    ["stored_credential", "Needs its saved sign-in details updated"],
    ["provider_interaction", "The last sync stopped. DataConnect couldn’t tell why."],
    ["local_device", "Needs attention on your device"],
    ["runtime_retry", "Needs you"],
  ] as const;
  for (const [surface, expected] of cases) {
    const cta = `Keep CTA from ${surface}`;
    const result = sourceStatusWords(source({
      owner_state: { ...healthyState, owner_of_state: "owner", resolver: "needs_owner" },
      rendered_verdict: verdict("Can’t collect", [requiredAction({ cta, surface: { kind: surface } })]),
    }), { now: NOW });
    assert.equal(result.words, expected);
    assert.deepEqual(result.action, surface === "local_device" ? null : surface === "provider_interaction" ? { kind: "sync_now", label: "Try again", filled: true } : { kind: "server_cta", label: surface === "stored_credential" ? "Update sign-in details" : cta, filled: true });
  }
});

test("row 19 requires all four facts, and each missing or false fact gives another row", () => {
  const upToDate = fixture(19);
  assert.equal(sourceStatusWords(upToDate, { now: NOW }).row, 19);
  // the server's state is not healthy
  assert.notEqual(sourceStatusWords(source({ ...upToDate, owner_state: { ...healthyState, resolver: "refresh_due" } }), { now: NOW }).row, 19);
  // the pill is not "Healthy"
  assert.equal(sourceStatusWords(source({ ...upToDate, rendered_verdict: verdict("Missing data") }), { now: NOW }).row, 20);
  // the posture is not observed
  assert.equal(sourceStatusWords(source({ ...upToDate, owner_state: { ...healthyState, posture: "frozen-since-last-run" } }), { now: NOW }).row, 20);
  // the schedule is late, overdue, unknown, or the server did not say
  for (const state of ["late", "overdue", "unknown"] as const) {
    assert.equal(sourceStatusWords(source({ ...upToDate, connection_health: health({ lateness: { state } }) }), { now: NOW }).row, 20);
  }
  assert.equal(sourceStatusWords(source({ ...upToDate, connection_health: health({ lateness: null }) }), { now: NOW }).row, 20);
  assert.equal(sourceStatusWords(source({ ...upToDate, connection_health: health() }), { now: NOW }).row, 20);
});

test("needsYou is true exactly on the rows where the person must act", () => {
  for (let row = 1; row <= 25; row += 1) {
    const result = sourceStatusWords(fixture(row as SourceStatusRow), { now: NOW });
    // DIRECTION.md, "One status table": row 2 does not count as needs-you. Row 25 does: its step is on the computer, so its link here is plain.
    assert.equal(result.needsYou, row === 25 || (row !== 2 && result.action?.filled === true), `row ${row}`);
  }
});

test("a local-device source offers neither sync now nor resume", () => {
  const devicePaused = sourceStatusWords(source({ ...fixture(10), source_kind: "local_device" }), { now: NOW });
  const deviceRefresh = sourceStatusWords(source({ ...fixture(17), source_kind: "local_device" }), { now: NOW });
  const deviceUnmeasured = sourceStatusWords(source({ ...fixture(22), owner_state: { ...healthyState, resolver: "not_measured" }, source_kind: "local_device" }), { now: NOW });
  assert.equal(devicePaused.action?.kind, "view_device");
  assert.equal(deviceRefresh.action?.kind, "view_device");
  assert.equal(deviceUnmeasured.action?.kind, "view_device");
});

// Round 2 sources brief P2: Home and the list cannot know the detail page's repair capability.
test("a paused historical archive names the resume action and keeps credential repair distinct", () => {
  const archive = source({ ...fixture(10), source_binding_kind: "historical_archive" });
  // The source page uses this action to resume the archived source directly.
  assert.deepEqual(
    sourceStatusWords(archive, { now: NOW, signInRepairAvailable: false }).action,
    { kind: "resume", label: "Resume", filled: false }
  );
  assert.deepEqual(
    sourceStatusWords(archive, { now: NOW, signInRepairAvailable: true }).action,
    { kind: "repair_credential", label: "Resume", filled: false }
  );
  // The home and list do not know whether the source page can resume directly.
  assert.deepEqual(sourceStatusWords(archive, { now: NOW }).action, { kind: "repair_credential", label: "Resume", filled: false });
  // No server sign-in action does not mean no sign-in is needed.
  assert.equal(sourceStatusWords(archive, { now: NOW, signInRepairAvailable: true }).action?.kind, "repair_credential");
});

test("rows 17 and 22 offer sync only when this server can start it", () => {
  assert.equal(sourceStatusWords(source({ ...fixture(17), source_kind: "manual" }), { now: NOW }).action, null);
  assert.equal(sourceStatusWords(source({ ...fixture(22), source_kind: "account" }), { now: NOW }).action?.kind, "sync_now");
  assert.equal(sourceStatusWords(source({ ...fixture(22), source_kind: "browser_collector" }), { now: NOW }).action?.kind, "sync_now");
  assert.equal(sourceStatusWords(source({ ...fixture(22), source_kind: "manual" }), { now: NOW }).action, null);
});

test("first matching row wins for overlapping evidence", () => {
  const scheduleOf = fixture(12).schedule;
  assert.ok(scheduleOf);
  const schedulerBackoff = scheduleOf.scheduler_backoff;
  assert.ok(schedulerBackoff);
  const pairs: Array<[RefConnectorSummary, SourceStatusRow]> = [
    [source({ source_visibility: "archived", status: "paused", owner_state: { ...healthyState, resolver: "owner_paused" } }), 1],
    [source({ source_visibility: "setup_failed", status: "revoked", revoked_at: SUCCESS }), 2],
    [source({ status: "revoked", connector_implementation: { connector_id: "sample", state: "not_installed" } }), 3],
    [source({ connector_implementation: { connector_id: "sample", state: "not_installed" }, terminal_setup_disposition: "verified_empty" }), 4],
    [source({ terminal_setup_disposition: "unverified_missing_counts", owner_state: { ...healthyState, resolver: "needs_owner" } }), 5],
    [source({ status: "paused", owner_state: { ...healthyState, owner_of_state: "owner", resolver: "needs_owner" }, rendered_verdict: verdict("Can’t collect", [requiredAction()]) }), 10],
    [source({ status: "paused", source_binding_kind: "historical_archive", schedule: fixture(12).schedule, owner_state: { ...healthyState, resolver: "owner_paused" } }), 10],
    [source({ last_run: fixture(11).last_run, schedule: fixture(12).schedule, owner_state: { ...healthyState, resolver: "collecting" } }), 11],
    [source({ schedule: fixture(12).schedule, owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Missing data") }), 12],
    [source({ ...fixture(12), owner_state: { ...healthyState, resolver: "blocked_maintainer" } }), 13],
    [source({ ...fixture(12), schedule: { ...scheduleOf, scheduler_backoff: { ...schedulerBackoff, recommended_health_state: "blocked" } }, rendered_verdict: verdict("Missing optional data") }), 14],
    [source({ ...fixture(13), schedule: scheduleOf }), 13],
  ];
  for (const [candidate, expected] of pairs) assert.equal(sourceStatusWords(candidate, { now: NOW }).row, expected);
});

test("relative time and old dates have the required human forms and omit missing time", () => {
  assert.equal(sourceStatusWords(source({ connection_health: health({ last_success_at: "2026-11-24T12:05:00Z" }), owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Missing data") }), { now: NOW }).words, "The last sync stopped. DataConnect couldn’t tell why.");
  assert.equal(sourceStatusWords(source({ connection_health: health({ last_success_at: "2026-11-24T10:00:00Z" }), owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Missing data") }), { now: NOW }).words, "The last sync stopped. DataConnect couldn’t tell why.");
  assert.equal(sourceStatusWords(source({ connection_health: health({ last_success_at: "2026-11-23T12:00:00Z" }), owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Missing data") }), { now: NOW }).words, "The last sync stopped. DataConnect couldn’t tell why.");
  assert.equal(sourceStatusWords(source({ connection_health: health({ last_success_at: "2026-11-12T12:00:00Z" }), owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Missing data") }), { now: NOW }).words, "The last sync stopped. DataConnect couldn’t tell why.");
  assert.equal(sourceStatusWords(source({ connection_health: health({ last_success_at: null }), owner_state: { ...healthyState, resolver: "system_degraded" }, rendered_verdict: verdict("Missing data") }), { now: NOW }).words, "The last sync stopped. DataConnect couldn’t tell why.");
});

test("source page sentences use the same row and named slots for page-owned facts", () => {
  const sentence = (candidate: RefConnectorSummary) => sourceStateSentence(candidate, { now: NOW, name: "Example source" });
  assert.deepEqual(sentence(fixture(3)), { text: "Disconnected. Your records are kept.", slot: null });
  assert.deepEqual(sentence(fixture(5)), { text: "DataConnect couldn’t confirm that any Example source records were saved.", slot: "what_you_can_do" });
  assert.deepEqual(sentence(fixture(8)), { text: "Example source needs you to sign in again.", slot: null });
  assert.deepEqual(sentence(fixture(13)), { text: "The last sync stopped. DataConnect couldn’t tell why.", slot: null });
  assert.deepEqual(sentence(fixture(14)), { text: "Some optional data is missing. Last synced 2 hours ago.", slot: null });
  assert.deepEqual(sentence(fixture(22)), { text: "Nothing imported yet. Add an export to copy your records.", slot: null });
});

test("an active retry takes precedence over a stale failure verdict on the source page and row", () => {
  const running = source({ ...fixture(11), owner_state: blockedByMaintainer });
  const options = { now: NOW, name: "Example source" };
  assert.equal(sourceStatusWords(running, options).words, "Syncing now");
  assert.match(sourceStateSentence(running, options).text, /^Syncing now\./);
});

test("a run whose process is gone never shows as syncing from an older collecting verdict", () => {
  const lastRun = fixture(11).last_run!;
  const stale = source({
    owner_state: { ...healthyState, resolver: "collecting" },
    last_run: { ...lastRun, status: "failed", terminal_reason: "orphaned_started_run" },
    schedule: { ...fixture(12).schedule!, active_run_id: lastRun.run_id! },
  });
  assert.notEqual(sourceStatusWords(stale, { now: NOW }).row, 11);
  assert.doesNotMatch(sourceStateSentence(stale, { now: NOW, name: "Example source" }).text, /Syncing now/);
});

test("started time comes from the active run", () => {
  const lastRun = fixture(11).last_run!;
  for (const status of ["pending", "started", "in_progress"]) {
    const active = source({
      owner_state: { ...healthyState, resolver: "collecting" },
      last_run: { ...lastRun, started_at: "2026-11-24T11:55:00.000Z", status },
    });
    assert.equal(sourceStateSentence(active, { now: NOW, name: "Example source" }).text, "Syncing now. Started 5 minutes ago.", status);
  }
});

test("coming times are relative, and a late schedule is said plainly", () => {
  const sentence = (candidate: RefConnectorSummary) => sourceStateSentence(candidate, { now: NOW, name: "Example source" }).text;
  const scheduleOf = fixture(12).schedule;
  assert.ok(scheduleOf);
  const schedulerBackoff = scheduleOf.scheduler_backoff;
  assert.ok(schedulerBackoff);
  const inFourHours = new Date(NOW.getTime() + 4 * 60 * 60 * 1000).toISOString();
  assert.equal(sentence(source({ ...fixture(19), schedule: { ...scheduleOf, scheduler_backoff: null, next_due_at: inFourHours } })), "Up to date. Synced 2 hours ago.");
  assert.equal(sentence(fixture(19)), "Up to date. Synced 2 hours ago.");
  assert.equal(sentence(source({ ...fixture(19), connection_health: health({ lateness: { state: "late" } }) })), "Synced 2 hours ago. The next sync is late.");
  const inTwentyMinutes = new Date(NOW.getTime() + 20 * 60 * 1000).toISOString();
  const successfulRun = fixture(21).last_successful_run;
  assert.ok(successfulRun);
  assert.equal(
    sentence(source({ ...fixture(12), schedule: { ...scheduleOf, scheduler_backoff: { ...schedulerBackoff, next_run_at: inTwentyMinutes } } })),
    "The last sync did not finish. DataConnect will try again on its own in 20 minutes."
  );
  assert.equal(
    sentence(source({
      ...fixture(12),
      last_successful_run: successfulRun,
      schedule: { ...scheduleOf, scheduler_backoff: { ...schedulerBackoff, consecutive_failures: 0, reason_class: "source_pressure", next_run_at: inTwentyMinutes } },
    })),
    "Example source asked DataConnect to slow down. DataConnect will try again on its own in 20 minutes."
  );
  assert.equal(
    sentence(source({
      ...fixture(12),
      last_successful_run: successfulRun,
      schedule: { ...scheduleOf, scheduler_backoff: { ...schedulerBackoff, consecutive_failures: 0, reason_class: "retry", next_run_at: inTwentyMinutes } },
    })),
    "Example source asked DataConnect to slow down. DataConnect will try again on its own in 20 minutes."
  );
  assert.equal(sentence(fixture(12)), "The last sync did not finish. DataConnect will try again on its own.");
});

test("all returned screen strings omit raw dates, ids, and internal vocabulary", () => {
  const forbidden = /\b(verdict|coverage|fleet|projection|grant|bearer|manifest|connector|run)\b|\b(?:cin|source|conn|run)_[A-Za-z0-9_-]+\b|\b\d{4}-\d{2}-\d{2}(?:T\S+)?/i;
  for (let row = 1; row <= 25; row += 1) {
    const candidate = fixture(row as SourceStatusRow);
    const strings = [
      sourceStatusWords(candidate, { now: NOW }).words,
      sourceStatusWords(candidate, { now: NOW }).action?.label ?? "",
      sourceStatusWords(candidate, { now: NOW }).action?.kind ?? "",
      sourceStateSentence(candidate, { now: NOW, name: "Example source" }).text,
    ];
    for (const value of strings) assert.equal(forbidden.test(value), false, `row ${row}: ${value}`);
  }

  const serverCtaSource = source({
    owner_state: { ...healthyState, owner_of_state: "owner", resolver: "needs_owner" },
    rendered_verdict: verdict("Can’t collect", [requiredAction({ cta: "Review account" })]),
  });
  const serverCta = sourceStatusWords(serverCtaSource, { now: NOW });
  assert.equal(serverCta.row, 8);
  for (const value of [serverCta.words, serverCta.action?.label ?? "", sourceStateSentence(serverCtaSource, { now: NOW, name: "Example source" }).text]) {
    assert.equal(forbidden.test(value), false, `server CTA: ${value}`);
  }
});

test("only the sole unmeasured-completeness maintainer cause gets the plain synced sentence", () => {
  const unmeasured = requiredAction({ audience: "maintainer", kind: "code_fix", surface: { kind: "maintainer" }, satisfied_when: { kind: "none" }, cta: "Some data from this source isn’t being measured yet", urgency: "soon" });
  const base = source({ owner_state: { ...healthyState, resolver: "blocked_maintainer" }, rendered_verdict: verdict("Not measured", [unmeasured]) });
  const words = sourceStatusWords(base, { now: NOW });
  assert.equal(words.words, "Synced 2 hours ago");
  assert.equal(words.needsYou, words.action !== null);
  assert.equal(words.tone, "plain");
  assert.equal(words.action, null);
  assert.equal(sourceStateSentence(base, { now: NOW, name: "Northwind" }).text, "Synced 2 hours ago.");
  for (const actions of [[{ ...unmeasured, cta: "Fix the copy" }], [{ ...unmeasured, terminal: true }], [unmeasured, requiredAction()]]) {
    assert.ok((sourceStateSentence({ ...base, rendered_verdict: verdict("Not measured", actions) }, { now: NOW, name: "Northwind" }).text).includes("The last sync stopped. DataConnect couldn’t tell why."));
  }
  assert.ok((sourceStateSentence({ ...base, last_run: { run_id: "failed", status: "failed", event_count: 0, failure_reason: "failed", first_at: SUCCESS, last_at: SUCCESS, started_at: SUCCESS, finished_at: SUCCESS } }, { now: NOW, name: "Northwind" }).text).includes("The last sync stopped. DataConnect couldn’t tell why."));
  assert.ok((sourceStateSentence({ ...base, connection_health: health({ last_success_at: null }) }, { now: NOW, name: "Northwind" }).text).includes("The last sync stopped. DataConnect couldn’t tell why."));
});

test("retired setup visibility is authoritative despite leftover measurement evidence", () => {
  const base = source({ source_visibility: "setup_failed", total_records: 0, total_records_state: "known_zero", connection_health: health({ last_success_at: null }) });
  assert.equal(sourceStateSentence(base, { now: NOW, name: "Northwind" }).text, "Example source was never connected.");
  assert.equal(sourceStatusWords(base, { now: NOW }).action?.label, "Set up again");
  for (const change of [{ total_records: 1 }, { total_records_state: "unknown" as const }, { connection_health: health() }]) {
    assert.match(sourceStateSentence({ ...base, ...change }, { now: NOW, name: "Northwind" }).text, /was never connected/);
  }
});

test("a paused device sentence names where to resume", () => {
  const local = source({ status: "paused", source_kind: "local_device", owner_state: { ...healthyState, resolver: "owner_paused" } });
  assert.equal(sourceStateSentence(local, { now: NOW, name: "Northwind", deviceName: "Work computer" }).text, "Paused on Work computer. Resume it there.");
});

test("a run waiting for a security code is not a failure and leads to the place the code is entered", () => {
  const waiting = source({
    owner_state: { ...healthyState, owner_of_state: "owner", resolver: "needs_owner" },
    connection_health: health({ conditions: [{ expires_at: null, id: "AttentionClear:otp_required", message: "Owner action is required before collection can continue.", observed_at: null, origin: "runtime", reason: "otp_required", remediation: null, sensitivity: "owner", severity: "blocked", status: "false", type: "AttentionClear" } as never] }),
    rendered_verdict: verdict("Can’t collect", [requiredAction({ cta: "Complete the requested action", kind: "add_info", surface: { kind: "provider_interaction" }, target: { kind: "sync", run_id: "run-test" }, satisfied_when: { kind: "attention_resolved" } })]),
    connector_display_name: "Venmo",
  });
  const result = sourceStatusWords(waiting, { now: NOW });
  assert.equal(result.row, 8);
  assert.equal(result.words, "Venmo is waiting for a security code.");
  assert.deepEqual(result.action, { kind: "server_cta", label: "Enter the code", filled: true });
  assert.equal(sourceStateSentence(waiting, { now: NOW, name: "Venmo" }).text, "Venmo is waiting for a security code.");
});

test("a running sync that waits for a sign-in says so instead of Syncing now", () => {
  const lastRun = { ...fixture(11).last_run!, run_id: "run-test" };
  const waitsFor = (reason: string, status: "false" | "true" = "false", run_id = "run-test") => source({
    owner_state: { ...healthyState, owner_of_state: "owner", resolver: "needs_owner" },
    last_run: lastRun,
    connection_health: health({ conditions: [{ expires_at: null, id: `AttentionClear:${reason}`, message: "Waiting on you before syncing can continue.", observed_at: null, origin: "runtime", reason, remediation: null, sensitivity: "owner", severity: "blocked", status, type: "AttentionClear" } as never] }),
    rendered_verdict: verdict("Can’t collect", [requiredAction({ cta: "Complete the requested action", kind: "add_info", surface: { kind: "provider_interaction" }, target: { kind: "sync", run_id }, satisfied_when: { kind: "attention_resolved" } })]),
  });
  for (const reason of ["manual_action_required", "credentials_required"]) {
    const waiting = waitsFor(reason);
    const result = sourceStatusWords(waiting, { now: NOW });
    assert.equal(result.row, 8, reason);
    assert.equal(result.needsYou, true, reason);
    assert.equal(result.words, "Waiting for you to finish a step", reason);
    assert.deepEqual(result.action, { kind: "server_cta", label: "Finish the step", filled: true }, reason);
    assert.equal(sourceStateSentence(waiting, { now: NOW, name: "Example source" }).text, "Example source is waiting for you to finish a step.", reason);
  }
  // The step is done, or it belonged to an earlier sync: the one that runs now is not waiting.
  assert.equal(sourceStatusWords(waitsFor("manual_action_required", "true"), { now: NOW }).words, "Syncing now");
  assert.equal(sourceStatusWords(waitsFor("manual_action_required", "false", "run-earlier"), { now: NOW }).words, "Syncing now");
});

function failedRun(connector_error: unknown, terminal_reason = "connector_reported_failed") {
  return { event_count: 0, failure_reason: null, finished_at: SUCCESS, first_at: SUCCESS, last_at: SUCCESS, run_id: "run-test", started_at: SUCCESS, status: "failed", terminal_reason, connector_error } as never;
}
const blockedByMaintainer = { ...healthyState, owner_of_state: "maintainer" as const, resolver: "blocked_maintainer" as const };
const automaticSchedule = { active_run_id: null, automation_mode: "unattended", automation_summary: "Automatic", connector_id: "sample", created_at: SUCCESS, effective_mode: "automatic", enabled: true, human_attention_needed: false, ineligibility_reason: null, interval_seconds: 3600, jitter_seconds: 0, minimum_interval_warning: null, next_due_at: null, notification_posture: "none", object: "schedule", scheduler_backoff: null, trigger_kind: "scheduled", updated_at: SUCCESS } as never;
const maintainerAction = requiredAction({ audience: "maintainer", kind: "code_fix", cta: "Coverage gap needs review", surface: { kind: "maintainer" }, satisfied_when: { kind: "none" } });

test("a service that was unavailable is not a wait on the maintainers", () => {
  const unavailable = { code: "upstream_unavailable", message: "Steam answered 503", origin: null, retryable: true };
  const base = { connector_display_name: "Steam", owner_state: blockedByMaintainer, last_run: failedRun(unavailable), rendered_verdict: verdict("Can’t collect", [maintainerAction]) };
  const withSchedule = sourceStatusWords(source({ ...base, schedule: automaticSchedule }), { now: NOW });
  assert.equal(withSchedule.words, "Steam was not available.");
  assert.deepEqual(withSchedule.action, { kind: "sync_now", label: "Try again", filled: false });
  const manual = sourceStatusWords(source(base), { now: NOW });
  assert.equal(manual.words, "Steam was not available.");
  assert.deepEqual(manual.action, { kind: "sync_now", label: "Try again", filled: false });
});

test("a service under maintenance leaves a retry without asking the owner to sign in", () => {
  const value = source({
    last_run: failedRun({ code: "login_page_unavailable", message: "The service is down for scheduled maintenance." }),
    manual_start: { admitted: true },
    schedule: null,
  });
  const answer = sourceAnswer(value, { now: NOW });
  assert.equal(answer.needsYou, false);
  assert.deepEqual(answer.action, { kind: "sync_now", label: "Try again", filled: false });
  assert.match(answer.sentence.text, /was not available/u);
});

test("a scheduled retry keeps the cause of an unavailable service", () => {
  const next = new Date(NOW.getTime() + 20 * 60 * 1000).toISOString();
  const base = fixture(12);
  const value = source({
    ...base,
    connector_display_name: "Steam",
    last_run: failedRun({ code: "upstream_unavailable", message: "Steam answered 503", retryable: true }),
    schedule: { ...base.schedule!, scheduler_backoff: { ...base.schedule!.scheduler_backoff!, next_run_at: next } },
  });
  const answer = sourceAnswer(value, { now: NOW });
  assert.match(answer.words, /Steam was not available/);
  assert.equal(answer.sentence.text, "Steam was not available. DataConnect will try again on its own in 20 minutes.");
});

test("a stale schedule cannot promise a retry after the schedule read failed", () => {
  const unavailable = { code: "upstream_unavailable", message: "Steam answered 503", origin: null, retryable: true };
  const value = source({
    connector_display_name: "Steam",
    owner_state: blockedByMaintainer,
    last_run: failedRun(unavailable),
    rendered_verdict: verdict("Can’t collect", [maintainerAction]),
    schedule: automaticSchedule,
  });
  assert.equal(sourceAnswer(value, { now: NOW, scheduleConfirmed: false }).sentence.text,
    "Steam was not available.");
  assert.equal(sourceAnswer(value, { now: NOW, scheduleConfirmed: true }).sentence.text,
    "Steam was not available.");
});

test("a rejected saved key asks for the key, never for another sync", () => {
  const rejected = { code: "invalid_credentials", message: "Steam rejected the key", origin: null, retryable: false };
  const result = sourceStatusWords(source({ connector_display_name: "Steam", source_binding_kind: "static_secret", credential_kind: "api_key", owner_state: blockedByMaintainer, last_run: failedRun(rejected), rendered_verdict: verdict("Can’t collect", [maintainerAction]) }), { now: NOW });
  assert.equal(result.words, "Steam didn’t accept the key.");
  assert.deepEqual(result.action, { kind: "repair_sign_in", label: "Enter the key again", filled: true });
});

test("a source that stopped reading because its saved key was refused asks for the key", () => {
  const rejected = { code: "invalid_credentials", message: "Steam rejected the key", origin: null, retryable: false };
  const stopped = source({ ...fixture(25), connector_display_name: "Steam", source_binding_kind: "static_secret", credential_kind: "api_key", last_run: failedRun(rejected) });
  const result = sourceStatusWords(stopped, { now: NOW });
  assert.equal(result.words, "Steam didn’t accept the key.");
  // The key is saved on the computer that holds the data, so the step is there.
  assert.equal(result.action?.kind, "view_device");
  assert.equal(sourceStatusWords({ ...stopped, last_run: null }, { now: NOW }).row, 25);
});

test("a rejected saved username and password agrees with first sync: sign in again, not the key", () => {
  const rejected = { code: "invalid_credentials", message: "Venmo rejected the password", origin: null, retryable: false };
  const result = sourceStatusWords(source({ connector_display_name: "Venmo", source_binding_kind: "static_secret", credential_kind: "username_password", owner_state: blockedByMaintainer, last_run: failedRun(rejected), rendered_verdict: verdict("Can’t collect", [maintainerAction]) }), { now: NOW });
  assert.equal(result.words, "Venmo didn’t accept the sign-in.");
  assert.deepEqual(result.action, { kind: "repair_sign_in", label: "Sign in again", filled: true });
});

test("only a fault in DataConnect’s own program keeps the maintainers sentence", () => {
  const result = sourceStatusWords(source({ connector_display_name: "Steam", owner_state: blockedByMaintainer, last_run: failedRun(null, "connector_protocol_violation"), rendered_verdict: verdict("Can’t collect", [maintainerAction]) }), { now: NOW });
  assert.equal(result.row, 13);
  assert.equal(result.words, "The last sync stopped. DataConnect couldn’t tell why.");
});

test("a sync that could not connect says so, and what to check, even when the server blames the program", () => {
  const offline = { code: null, message: "HTTP request failed after retry budget was exhausted: fetch failed: getaddrinfo ENOTFOUND api.example.test", origin: null, retryable: true };
  const result = sourceStatusWords(source({ connector_display_name: "Steam", owner_state: blockedByMaintainer, last_run: failedRun(offline), rendered_verdict: verdict("Can’t collect", [maintainerAction]) }), { now: NOW });
  assert.equal(result.words, "DataConnect could not reach everything it needed to sync Steam. Check the internet connection of the computer DataConnect runs on, and any server address you entered for Steam.");
  assert.equal(result.action?.label, "Try again");
});

test("a sign-in that expired is the person’s step even when the server blames the program", () => {
  const expired = { code: "session_expired", message: "Venmo ended the session", origin: null, retryable: false };
  const result = sourceStatusWords(source({ connector_display_name: "Venmo", owner_state: blockedByMaintainer, last_run: failedRun(expired), rendered_verdict: verdict("Can’t collect", [maintainerAction]) }), { now: NOW });
  assert.equal(result.words, "Venmo asked for a new sign-in.");
  assert.equal(result.action?.label, "Sign in again");
});

test("a sign-in failure still needs the owner when this computer cannot start it", () => {
  const expired = { code: "session_expired", message: "Venmo ended the session", origin: null, retryable: false };
  const device = source({
    connector_display_name: "Venmo",
    source_kind: "local_device",
    owner_state: blockedByMaintainer,
    last_run: failedRun(expired),
    rendered_verdict: verdict("Can’t collect", [maintainerAction]),
  });
  const answer = sourceAnswer(device, { now: NOW });
  assert.equal(answer.row, 16);
  assert.match(answer.sentence.text, /new sign-in/);
  assert.equal(answer.action, null);
  assert.equal(answer.needsYou, true);
  assert.equal(sourceStatusWords(device, { now: NOW }).needsYou, true);
});

test("an idle source that only syncs when asked is not broken", () => {
  const idle = source({
    connector_display_name: "Steam",
    owner_state: { ...healthyState, resolver: "system_degraded" },
    rendered_verdict: verdict("Needs refresh"),
    connection_health: health({ last_success_at: "2026-11-14T12:00:00Z" }),
    last_run: { event_count: 0, failure_reason: null, finished_at: "2026-11-14T12:00:00Z", first_at: "2026-11-14T12:00:00Z", last_at: "2026-11-14T12:00:00Z", run_id: "run-test", started_at: "2026-11-14T12:00:00Z", status: "succeeded" } as never,
  });
  const manual = sourceStatusWords({ ...idle, schedule: null }, { now: NOW });
  assert.equal(manual.words, "Last synced Nov\u00a014. DataConnect checks Steam only when you ask.");
  assert.deepEqual(manual.action, { kind: "sync_now", label: "Sync now", filled: false });
  assert.equal(sourceStateSentence({ ...idle, schedule: null }, { now: NOW, name: "Steam" }).text, manual.words);
  const scheduled = sourceStatusWords({ ...idle, schedule: automaticSchedule }, { now: NOW });
  assert.equal(scheduled.words, "Last synced Nov\u00a014");
  assert.deepEqual(scheduled.action, { kind: "sync_now", label: "Sync now", filled: false });
});

function partialRun(known_gaps: unknown[], status = "succeeded_with_gaps") {
  return { event_count: 0, failure_reason: null, finished_at: SUCCESS, first_at: SUCCESS, known_gaps, last_at: SUCCESS, run_id: "run-test", started_at: SUCCESS, status } as never;
}
const sessionGap = { kind: "skip_result", stream: "transactions", reason: "session_expired", message: "Venmo ended the session (session_expired) before transactions were read" };

test("a partial sync with a known cause gives that cause and next step, as the first-sync page does", () => {
  const result = sourceStatusWords(source({ connector_display_name: "Venmo", owner_state: blockedByMaintainer, last_run: partialRun([sessionGap]), rendered_verdict: verdict("Can’t collect", [maintainerAction]) }), { now: NOW });
  assert.equal(result.words, "Venmo asked for a new sign-in.");
  assert.equal(result.action?.label, "Sign in again");
});

test("a partial sync with no known cause gives no cause and does not say it stopped", () => {
  const result = sourceStatusWords(source({ connector_display_name: "Venmo", owner_state: blockedByMaintainer, last_run: partialRun([{ kind: "skip_result", stream: "transactions", reason: "unknown_thing" }]), rendered_verdict: verdict("Can’t collect", [maintainerAction]) }), { now: NOW });
  assert.equal(result.row, 13);
  assert.equal(result.words, "Synced 2 hours ago");
});

test("a partial sync with a known cause reads it when the server says only that something stopped", () => {
  const result = sourceStatusWords(source({ connector_display_name: "Venmo", owner_state: { ...healthyState, resolver: "system_degraded" }, last_run: partialRun([sessionGap]), rendered_verdict: verdict("Can’t collect") }), { now: NOW });
  assert.equal(result.words, "Venmo asked for a new sign-in.");
});

test("an enabled schedule alone does not establish that a failed sync will be retried", () => {
  const unknown = source({ connector_display_name: "Steam", owner_state: blockedByMaintainer, last_run: failedRun(null, "connector_protocol_violation"), rendered_verdict: verdict("Can’t collect", [maintainerAction]) });
  const without = sourceStateSentence({ ...unknown, schedule: null }, { now: NOW, name: "Steam" }).text;
  assert.equal(without, "The last sync stopped. DataConnect couldn’t tell why.");
  const withSchedule = sourceStateSentence({ ...unknown, schedule: automaticSchedule }, { now: NOW, name: "Steam" }).text;
  assert.equal(withSchedule, without);
  assert.deepEqual(sourceStatusWords(unknown, { now: NOW }).action, { kind: "sync_now", label: "Try again", filled: true });
});

test("neither a list row nor the page sentence carries the completeness caveat; the page puts it in its technical details", () => {
  const unmeasured = requiredAction({ audience: "maintainer", kind: "code_fix", surface: { kind: "maintainer" }, satisfied_when: { kind: "none" }, cta: "Some data from this source isn’t being measured yet", urgency: "soon" });
  for (const base of [
    source({ owner_state: { ...healthyState, resolver: "blocked_maintainer" }, rendered_verdict: verdict("Not measured", [unmeasured]) }),
    fixture(21),
  ]) {
    assert.doesNotMatch(sourceStatusWords(base, { now: NOW }).words, /can’t yet tell/);
    const text = sourceStateSentence(base, { now: NOW, name: "Steam" }).text;
    assert.doesNotMatch(text, /can’t yet tell/);
  }
});

test("the credential kind is read from a manifest the way the server reads it: kind, then credential_kind", () => {
  assert.equal(manifestCredentialKind({ setup: { credential_capture: { kind: "username_password" } } }), "username_password");
  assert.equal(manifestCredentialKind({ setup: { credential_capture: { credential_kind: "api_key" } } }), "api_key");
  assert.equal(manifestCredentialKind({ setup: { credential_capture: { credential_kind: "api_key", kind: "username_password" } } }), "username_password");
  assert.equal(manifestCredentialKind({ setup: {} }), null);
  assert.equal(manifestCredentialKind(null), null);
});

// Closing judge, round 6 (F5, F16): one label and one action for "run it again after a failure".
test("every failed state offers the same retry action, scheduled or not", () => {
  const retry = { kind: "sync_now", label: "Try again", filled: false };
  const failed = source({ last_run: { ...(source({}).last_run as object), status: "failed", failure_reason: "upstream_unavailable" } as never, schedule: { enabled: true, effective_mode: "automatic", interval_seconds: 3600 } as never });
  assert.deepEqual(sourceStatusWords(failed, { now: NOW }).action, retry);
});

// Round 7 review B1: an optional "Sync now" is not something the owner must do.
test("only a required action makes a source need the person; an optional Sync now stays quiet", () => {
  const optional = sourceStatusWords(fixture(17), { now: NOW });
  assert.equal(optional.action?.kind, "sync_now");
  assert.equal(optional.action?.filled, false);
  assert.equal(optional.needsYou, false);
  const failed = sourceStatusWords(fixture(16), { now: NOW });
  assert.equal(failed.action?.filled, true);
  assert.equal(failed.needsYou, true);
  const device = sourceStatusWords(fixture(20), { now: NOW });
  assert.equal(device.needsYou, false);
});

// Round 8 (F49, F51): "Not copied." with the cause; when the cause is "asked to slow down" the retry is quiet.
test("a slow-down without a confirmed retry still gives the person a next step", () => {
  const slow = source({
    connector_display_name: "Steam",
    schedule: automaticSchedule,
    collection_report: [{ stream: "friends", coverage_condition: "retryable_gap", collected: 0 }] as never,
    last_run: partialRun([{ kind: "skip_result", stream: "friends", reason: "rate_limited" }]),
  });
  const result = sourceStatusWords(slow, { now: NOW });
  assert.match(result.words, /^Not copied: friends\. Steam asked DataConnect to slow down\./);
  assert.equal(result.action?.label, "Try again");
  assert.equal(result.action?.filled, false);
  assert.equal(result.needsYou, false);
  assert.ok(!sourceStateSentence(slow, { now: NOW, name: "Steam" }).text.includes("will try again"));
});

// Rule (sync-cause.ts): a slow-down does not require the person. Its retry is optional and never counts in Needs you.
test("a rate-limited partial result without automatic retry does not count in Needs you", () => {
  const slow = source({
    connector_display_name: "Steam",
    schedule: automaticSchedule,
    collection_report: [{ stream: "friends", coverage_condition: "retryable_gap", collected: 0 }] as never,
    last_run: partialRun([{ kind: "skip_result", stream: "friends", reason: "rate_limited" }]),
  });
  const result = sourceStatusWords(slow, { now: NOW });
  assert.equal(result.action?.filled, false);
  assert.equal(result.needsYou, false);
});

test("a rate-limited failed run without automatic retry shows the unfilled retry and does not count in Needs you", () => {
  const rateLimited = { code: "rate_limited", message: "Steam asked to slow down", origin: null, retryable: true };
  const failed = source({ connector_display_name: "Steam", schedule: automaticSchedule, last_run: failedRun(rateLimited) });
  const result = sourceStatusWords(failed, { now: NOW });
  assert.deepEqual(result.action, { kind: "sync_now", label: "Try again", filled: false });
  assert.equal(result.needsYou, false);
});

test("a partial outage with an automatic retry scheduled keeps the outage cause in the words", () => {
  const next = new Date(NOW.getTime() + 20 * 60 * 1000).toISOString();
  const outage = source({
    connector_display_name: "Steam",
    owner_state: healthyState,
    collection_report: [{ stream: "friends", coverage_condition: "retryable_gap", collected: 0 }] as never,
    last_run: partialRun([{ kind: "skip_result", stream: "friends", reason: "upstream_unavailable" }]),
    schedule: Object.assign({}, automaticSchedule, { scheduler_backoff: { backoff_applied: true, consecutive_failures: 1, next_run_at: next, reason_class: "upstream_unavailable", recommended_health_state: "cooling_off" } }) as never,
  });
  const result = sourceStatusWords(outage, { now: NOW });
  assert.equal(result.words, "Steam was not available. DataConnect will try again on its own in 20 minutes.");
  assert.equal(result.needsYou, false);
});

test("a failure back-off never takes the manual start away; only the server’s refusal does, finished run or not", () => {
  const next = new Date(NOW.getTime() + 20 * 60 * 1000).toISOString();
  const schedule = Object.assign({}, automaticSchedule, { scheduler_backoff: { backoff_applied: true, consecutive_failures: 1, next_run_at: next, reason_class: "upstream_unavailable", recommended_health_state: "cooling_off" } }) as never;
  const gap = [{ kind: "skip_result", stream: "friends", reason: "upstream_unavailable" }];
  const outage = (last_run: never, extra: Partial<RefConnectorSummary> = {}) => source({ connector_display_name: "Steam", owner_state: healthyState, collection_report: [{ stream: "friends", coverage_condition: "retryable_gap", collected: 0 }] as never, last_run, schedule, ...extra });
  const failedOutage = failedRun({ code: "upstream_unavailable", message: "x", retryable: true });
  const finished = sourceStatusWords(outage(partialRun(gap)), { now: NOW });
  // The words still say a retry is coming; the manual start stays open.
  assert.match(finished.words, /will try again on its own/);
  assert.equal(canStartSync(outage(partialRun(gap))), true);
  // A run that failed in the same cooling-off schedule keeps it open too: the server admits the run (or has said nothing).
  for (const manual_start of [undefined, { admitted: true as const }]) {
    const failedRunOutage = sourceStatusWords(outage(failedOutage, { manual_start }), { now: NOW });
    assert.match(failedRunOutage.words, /on its own/);
    assert.equal(canStartSync(outage(failedOutage, { manual_start })), true, JSON.stringify(manual_start));
  }
  // No answer from the server (null) is not an admission: the words about the schedule stand, and no start is offered.
  assert.match(sourceStatusWords(outage(failedOutage, { manual_start: null }), { now: NOW }).words, /on its own/);
  assert.equal(canStartSync(outage(failedOutage, { manual_start: null })), false);
  // What the server refuses takes it away, for a failed or a finished run, and drops the row's own button.
  const refusal = { manual_start: { admitted: false as const, reason: "provider_pressure_cooldown", until: next } };
  assert.equal(canStartSync(outage(failedOutage, refusal)), false);
  const refusedFinished = sourceStatusWords(outage(partialRun(gap), refusal), { now: NOW });
  assert.equal(canStartSync(outage(partialRun(gap), refusal)), false);
  assert.equal(refusedFinished.action, null);
  // The console never reads the health snapshot or the clock to decide this: a cooling-off health with no refusal refuses nothing.
  const cooling = { connection_health: health({ state: "cooling_off", reason_code: "source_pressure", next_attempt_at: next } as never) };
  assert.equal(canStartSync(outage(failedOutage, cooling)), true);
});

// The state table of "what the server says about a manual start" by "what the newest stop suggests": the stop's words and its
// preferred button are the stop's; whether any "Sync now" exists is the server's answer alone.
const ADMISSION_STATES: ReadonlyArray<[string, RefConnectorSummary["manual_start"], boolean]> = [
  ["nothing asked (sample data: the field is absent)", undefined, false],
  ["unknown (null: not asked, left for later, or the read failed)", null, true],
  ["admitted (idle, an elapsed cooldown, a retry armed, no schedule)", { admitted: true }, false],
  ["provider pressure", { admitted: false, reason: "provider_pressure_cooldown", until: "2026-12-01T13:00:00.000Z" }, true],
  ["a run already active", { admitted: false, reason: "run_already_active", until: null }, true],
  ["no implementation", { admitted: false, reason: "connector_not_installed", until: null }, true],
];
const SUGGESTING_STOPS: ReadonlyArray<[string, Record<string, unknown>, string | null]> = [
  ["blocked", { recovery_hint: { action: "upstream_unblock" } }, "Sync again"],
  ["retry_by_runtime", { recovery_hint: { action: "retry_by_runtime" } }, null],
  ["not_retriable", { recovery_hint: { action: "not_retriable" } }, null],
  ["update_selector", { recovery_hint: { action: "update_selector" } }, null],
];

test("a stop’s preferred button is a suggestion: only the server’s answer shows or hides Sync now, in every state, and no answer hides it", () => {
  for (const [stateLabel, manual_start, withheld] of ADMISSION_STATES) for (const [stopLabel, hint, preferred] of SUGGESTING_STOPS) for (const schedule of [undefined, ARMED]) {
    const label = `${stateLabel} / ${stopLabel} / ${schedule ? "armed" : "no schedule"}`;
    const error = { code: "some_new_source_code", retryable: false, ...hint };
    const base = failedAfterSource(error);
    const summary = { ...base, last_run: { ...(base.last_run as object), trigger_kind: "manual" } as never, ...(schedule ? { schedule } : {}), manual_start };
    const answer = sourceAnswer(summary, HINT_OPTIONS);
    assert.equal(canStartSync(summary), !withheld, label);
    assert.equal(answer.genericStart, true, label);
    if (withheld) {
      assert.notEqual(answer.action?.kind, "sync_now", label);
    } else if (preferred && !schedule) {
      assert.equal(answer.action?.label, preferred, label);
    }
  }
});

test("no answer from the server hides the button, not the fact that a failed source needs the person", () => {
  const admitted = sourceStatusWords({ ...fixture(16), manual_start: { admitted: true } }, { now: NOW });
  assert.equal(admitted.action?.kind, "sync_now");
  assert.equal(admitted.needsYou, true);
  const unknown = sourceStatusWords({ ...fixture(16), manual_start: null }, { now: NOW });
  assert.notEqual(unknown.action?.kind, "sync_now", "no start is offered");
  assert.equal(unknown.needsYou, true, "the next step is still the person’s");
});

test("a degraded partial slow-down with no automatic retry shows the slow-down cause and no filled retry", () => {
  const slow = source({
    connector_display_name: "Steam",
    owner_state: { ...healthyState, resolver: "system_degraded" as const },
    collection_report: [{ stream: "friends", coverage_condition: "retryable_gap", collected: 0 }] as never,
    last_run: partialRun([{ kind: "skip_result", stream: "friends", reason: "rate_limited" }]),
    schedule: automaticSchedule,
  });
  const result = sourceStatusWords(slow, { now: NOW });
  assert.equal(result.words, "Not copied: friends. Steam asked DataConnect to slow down. Wait a while, then try again.");
  assert.deepEqual(result.action, { kind: "sync_now", label: "Try again", filled: false });
  assert.equal(result.needsYou, false);
  // When the server refuses a sync by hand, no button is drawn, so the line gives the server's answer.
  const refused = sourceStatusWords({ ...slow, manual_start: { admitted: false, reason: "provider_pressure_cooldown", until: new Date(NOW.getTime() + 3_600_000).toISOString() } }, { now: NOW });
  assert.equal(refused.action, null);
  assert.match(refused.words, /^Not copied: friends\. Steam asked DataConnect to slow down\. \S+/);
});

// Round 8 B3: "needs the owner" is its own fact; a device state with no local step still needs them.
test("a device that needs the owner but has no step to offer still counts as needing the owner", () => {
  const value = source({ source_kind: "local_device", local_device_progress: { device_name: "Den PC" } as RefConnectorSummary["local_device_progress"], owner_state: { resolver: "needs_owner" } as RefConnectorSummary["owner_state"], rendered_verdict: verdict("Some records stuck", [requiredAction({ surface: { kind: "local_device" } })]) });
  const answer = sourceAnswer(value, { now: NOW });
  assert.equal(answer.action, null);
  assert.equal(answer.needsYou, true);
  assert.equal(sourceAnswer({ ...fixture(10), source_kind: "local_device" }, { now: NOW }).needsYou, false);
});

// Round 10 (R2): a sign-in gap under system_degraded is the person's step, not a generic "Some records stuck".
test("a sign-in gap under system_degraded still needs the owner", () => {
  const expired = { kind: "skip_result", stream: "friends", reason: "auth_failed" };
  const value = source({
    connector_display_name: "Steam",
    owner_state: { ...healthyState, resolver: "system_degraded" },
    rendered_verdict: verdict("Some records stuck"),
    collection_report: [{ stream: "friends", coverage_condition: "terminal_gap", collected: 0 }] as never,
    last_run: partialRun([expired]),
  });
  const answer = sourceAnswer(value, { now: NOW });
  assert.equal(answer.needsYou, true);
  assert.match(answer.sentence.text, /^Not copied: friends\./);
});

// Round 10 (R2): the sentence above the sections reads the same schedule-confirmed fact as the status words.
test("a stale cooling-off schedule promises no retry when the schedule read failed", () => {
  const stale = fixture(12);
  const words = sourceStateSentence(stale, { now: NOW, name: "Example source", scheduleConfirmed: false }).text;
  assert.doesNotMatch(words, /try again on its own|Next check/);
});

test("stale, reported-only and missing evidence never say current or healthy", () => {
  for (const value of [
    source({
      owner_state: { ...healthyState, posture: "frozen-since-last-run" },
      connection_health: health({
        badges: { stale: true, syncing: false },
        axes: { attention: "none", coverage: "complete", freshness: "stale", outbox: "idle" },
      }),
    }),
    source({
      owner_state: { ...healthyState, resolver: "not_measured" },
      rendered_verdict: verdict("Collected, not independently checked"),
      connection_health: health({ unknown_reasons: ["coverage_reported_collected"] }),
    }),
    source({ rendered_verdict: undefined, connection_health: health({ state: "unknown", last_success_at: null }) }),
  ]) {
    const answer = sourceAnswer(value, { now: NOW });
    assert.doesNotMatch(`${answer.words} ${answer.sentence.text}`, /up to date|healthy|current/i);
    assert.notEqual(answer.row, 19);
  }
});

test("verified scheduler success outranks a newer local ingest", () => {
  const value = source({
    source_kind: "local_device",
    owner_state: healthyState,
    connection_health: health({ last_success_at: SUCCESS }),
    local_device_progress: { last_ingest_at: "2026-11-24T11:59:00Z" } as RefConnectorSummary["local_device_progress"],
  });
  assert.match(sourceAnswer(value, { now: NOW }).sentence.text, /2 hours ago/);
});

test("stalled local work and partial scope never offer a remote sync", () => {
  const value = source({
    source_kind: "local_device",
    owner_state: { ...healthyState, resolver: "needs_owner" },
    rendered_verdict: verdict("Some records stuck", [
      requiredAction({
        kind: "add_info",
        surface: { kind: "local_device" },
        remediation: {
          kind: "local_collector_recovery",
          cause: "dead_letter_backlog",
          label: "Recover uploads",
          summary: "Inspect the device backlog.",
          target: { kind: "local_device", identity_source: "source_instance_bindings" },
          commands: [
            {
              kind: "local_collector_doctor",
              command_template: "collector doctor --connection {connectionId}",
              label: "Inspect device",
            },
          ],
        },
      }),
    ]),
    local_device_progress: { records_pending: 7 } as RefConnectorSummary["local_device_progress"],
  });
  const answer = sourceAnswer(value, { now: NOW });
  assert.notEqual(answer.action?.kind, "sync_now");
  assert.equal(answer.action?.label, "What to do");
  const row = toSourceInstanceView(value, { now: NOW });
  assert.equal(row.statusWords.action?.label, answer.action?.label);
  assert.ok(!sourceRowMenuItems(row).some((item) => item.kind === "sync"));
  const partial = source({
    owner_state: { ...healthyState, resolver: "system_degraded" },
    rendered_verdict: verdict("Missing optional data", [
      requiredAction({ audience: "maintainer", kind: "code_fix", satisfied_when: { kind: "none" } }),
    ]),
  });
  assert.equal(sourceAnswer(partial, { now: NOW }).action, null);
});

test("a computer whose last run read nothing is not said to have unsent records", () => {
  const value = source({
    source_kind: "local_device",
    owner_state: { ...healthyState, resolver: "needs_owner" },
    rendered_verdict: verdict("Can’t collect", [
      requiredAction({
        kind: "add_info",
        surface: { kind: "local_device" },
        remediation: {
          kind: "local_collector_recovery",
          cause: "run_ended_without_records",
          label: "Run DataConnect on that computer again",
          summary: "The last run stopped before it read anything new.",
          target: { kind: "local_device", identity_source: "source_instance_bindings" },
          commands: [{ kind: "local_collector_run", command_template: "collector run", label: "Run DataConnect on that computer" }],
        },
      }),
    ]),
    // The failure note is the one row that waits.
    local_device_progress: { device_name: "Den PC", records_pending: 1 } as RefConnectorSummary["local_device_progress"],
  });
  const line = "The last run on Den PC stopped before it read anything new from Example source. Run it there again to see the reason.";
  assert.equal(sourceStateSentence(value, { name: "Example source", now: NOW }).text, line);
  const words = sourceStatusWords(value, { now: NOW });
  assert.equal(words.words, line.slice(0, -1));
  assert.equal(words.action?.label, "What to do");
});

function sourceWithOlderGap(retry: "pending" | "exhausted"): RefConnectorSummary {
  const entry = {
    checkpoint: "committed",
    collected: 5000,
    considered: "unknown",
    coverage_condition: retry === "pending" ? "retryable_gap" : "terminal_gap",
    forward_disposition: retry === "pending" ? "resumable" : "terminal",
    pending_detail_gaps: retry === "pending" ? 1 : 0,
    detail_gap_retry: retry,
    skipped: null,
    stream: "mail_stream",
  } as const;
  const { schedule } = fixture(12);
  assert.ok(schedule);
  return source({
    schedule: { ...schedule, scheduler_backoff: null, next_due_at: "2026-11-24T12:10:00.000Z" },
    owner_state: { ...healthyState, resolver: retry === "pending" ? "system_degraded" : "blocked_maintainer" },
    rendered_verdict: verdict("Missing data", retry === "pending"
      ? [requiredAction({ audience: "none", kind: "wait", surface: { kind: "none" }, satisfied_when: { kind: "none" } })]
      : [requiredAction({ audience: "maintainer", kind: "code_fix", affects: [entry.stream], surface: { kind: "maintainer" }, satisfied_when: { kind: "none" }, terminal: true })]),
    collection_report: [entry],
    last_run: partialRun([], "succeeded"),
    last_successful_run: partialRun([], "succeeded"),
  });
}

test("an older gap with a scheduled retry stays out of Needs you", () => {
  const value = sourceWithOlderGap("pending");
  const answer = sourceAnswer(value, { now: NOW });
  assert.equal(answer.words, "Last synced 2 hours ago", "a small backlog is in Details once, not on the main line");
  assert.equal(answer.sentence.text, `${answer.words}.`);
  assert.equal(answer.row, 12);
  assert.equal(answer.tone, "plain");
  assert.equal(answer.needsYou, false);
  assert.equal(answer.action, null);
  assert.notEqual(sourceAnswer(value, { now: NOW, scheduleConfirmed: false }).row, 12, "an unconfirmed schedule does not promise the retry");
});

// A recorded gap reason is DataConnect's own retry: it explains a pending gap, it never asks the person for anything.
test("a retryable rate-limit gap with a recorded reason stays out of Needs you and changes nothing else about the source", () => {
  const plain = sourceWithOlderGap("pending");
  const withReason: RefConnectorSummary = {
    ...plain,
    rendered_verdict: {
      ...(plain.rendered_verdict as RefRenderedVerdict),
      streams: [
        {
          action_ref: null,
          collected: 2,
          considered: null,
          coverage: "retryable_gap",
          disposition: "resumable",
          gap_reason: "rate_limited",
          statement: "The next run is expected to fill the rest.",
          stream_id: "mail_stream",
        },
      ],
    },
  };
  const answer = sourceAnswer(withReason, { now: NOW });
  assert.equal(answer.needsYou, false);
  assert.equal(answer.action, null);
  assert.equal(answer.tone, "plain");
  assert.deepEqual(answer, sourceAnswer(plain, { now: NOW }));
});

test("an older quarantined gap offers Try again and needs the person", () => {
  const streams = [{ name: "mail_stream", display: { label: "Messages" } }];
  const answer = sourceAnswer(sourceWithOlderGap("exhausted"), { now: NOW, streams });
  assert.equal(answer.words, "Some older messages could not be copied.");
  assert.equal(answer.sentence.text, answer.words);
  assert.deepEqual(answer.action, { kind: "sync_now", label: "Try again", filled: true, retryOlderItems: true });
  assert.equal(answer.needsYou, true);
  assert.equal(sourceAnswer(sourceWithOlderGap("exhausted"), { now: NOW }).words, "Some older items could not be copied.");
});

test("a past dispatch time leaves a waiting older item off the main line", () => {
  const value = sourceWithOlderGap("pending");
  const { schedule } = value;
  assert.ok(schedule);
  const answer = sourceAnswer({ ...value, schedule: { ...schedule, next_due_at: SUCCESS } }, { now: NOW, scheduleConfirmed: true });
  assert.equal(answer.words, "Last synced 2 hours ago", "a waiting older item is in Details, not on the main line");
  assert.equal(answer.tone, "plain");
  assert.equal(answer.needsYou, false);
  assert.equal(answer.action, null);
});

test("a failed fresh schedule read leaves a waiting older item off the main line", () => {
  const answer = sourceAnswer(sourceWithOlderGap("pending"), { now: NOW, scheduleConfirmed: false });
  assert.equal(answer.words, "Last synced 2 hours ago", "a waiting older item is in Details, not on the main line");
  assert.equal(answer.tone, "plain");
  assert.equal(answer.needsYou, false);
  assert.equal(answer.action, null);
});

test("an explicit owner retry remains actionable until a future retry is confirmed", () => {
  const value = sourceWithOlderGap("pending");
  value.owner_state = { ...healthyState, resolver: "needs_owner" };
  value.rendered_verdict = verdict("Missing data", [requiredAction({ kind: "retry_gap" })]);
  const unconfirmed = sourceAnswer(value, { now: NOW, scheduleConfirmed: false });
  assert.equal(unconfirmed.needsYou, true);
  assert.ok(unconfirmed.action);
  const scheduled = sourceAnswer(value, { now: NOW, scheduleConfirmed: true });
  assert.equal(scheduled.words, "Last synced 2 hours ago");
  assert.equal(scheduled.needsYou, false);
  assert.equal(scheduled.action, null);
});

function unknownFailure(count: number, scheduled: boolean): RefConnectorSummary {
  const schedule = scheduled ? { ...automaticSchedule as object, next_due_at: "2026-12-01T14:00:00Z" } as RefConnectorSummary["schedule"] : null;
  return source({ connector_display_name: "Steam", owner_state: blockedByMaintainer, last_run: failedRun(null, "unclassified_failure"), schedule, scheduled_failure_streak: count, source_work: !scheduled || count >= 3 ? "needs_owner" : "system_issue" } as Partial<RefConnectorSummary>);
}

test("first unknown scheduled failure offers a quiet retry and promises the next check", () => {
  const answer = sourceAnswer(unknownFailure(1, true), { now: NOW });
  assert.equal(answer.needsYou, false);
  assert.equal(answer.action?.label, "Try again");
  assert.equal(answer.action?.filled, false);
  assert.match(answer.sentence.text, /DataConnect will try again at the next check\./);
  assert.doesNotMatch(answer.sentence.text, /nothing.*(do|need)/i);
});

test("third consecutive scheduled failure needs the person", () => {
  const answer = sourceAnswer(unknownFailure(3, true), { now: NOW });
  assert.equal(answer.needsYou, true);
  assert.equal(answer.action?.label, "Try again");
  assert.equal(answer.action?.filled, true);
});

test("third consecutive scheduled failure says when the source last synced and why it stopped", () => {
  const value = unknownFailure(3, true);
  value.connection_health = { ...value.connection_health, last_success_at: SUCCESS };
  const answer = sourceAnswer(value, { now: NOW });
  assert.equal(answer.sentence.text, `Steam has not synced since ${formatLocalTime(SUCCESS, { language: "en-US", now: NOW.getTime(), zone: 0 })}. The last 3 checks did not finish.`);
  assert.equal(answer.words, answer.sentence.text);
  assert.equal(answer.needsYou, true);
});

test("third consecutive scheduled failure with no successful sync says it has not synced yet", () => {
  const value = unknownFailure(3, true);
  value.connection_health = { ...value.connection_health, last_success_at: null };
  value.last_successful_run = null;
  const answer = sourceAnswer(value, { now: NOW });
  assert.equal(answer.sentence.text, "Steam has not synced yet. The last 3 checks did not finish.");
  assert.equal(answer.words, answer.sentence.text);
  assert.equal(answer.needsYou, true);
  assert.equal(answer.action?.label, "Try again");
  assert.equal(answer.action?.filled, true);
});

test("third scheduled failure after a sync yesterday names the day as well as the time", () => {
  const yesterday = new Date(NOW.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const value = unknownFailure(3, true);
  value.connection_health = { ...value.connection_health, last_success_at: yesterday };
  const answer = sourceAnswer(value, { now: NOW });
  assert.equal(answer.sentence.text, `Steam has not synced since ${formatLocalTime(yesterday, { language: "en-US", now: NOW.getTime(), zone: 0 })}. The last 3 checks did not finish.`);
  assert.match(answer.sentence.text, /has not synced since [A-Z][a-z]{2}\u00a0\d{1,2}, \d{1,2}:\d{2}\u00a0[AP]M\./);
  assert.equal(answer.action?.filled, true);
});

test("third scheduled failure after a sync earlier today shows the time only", () => {
  const earlier = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();
  const value = unknownFailure(3, true);
  value.connection_health = { ...value.connection_health, last_success_at: earlier };
  const answer = sourceAnswer(value, { now: NOW });
  assert.equal(answer.sentence.text, `Steam has not synced since ${formatLocalTime(earlier, { language: "en-US", now: NOW.getTime(), zone: 0 })}. The last 3 checks did not finish.`);
  assert.doesNotMatch(answer.sentence.text, /[A-Z][a-z]{2} \d{1,2}, /);
});

test("a success resets the scheduled failure count", () => {
  assert.equal(sourceAnswer(unknownFailure(1, true), { now: NOW }).needsYou, false);
});

test("an unknown failure with no scheduled check needs the person immediately", () => {
  const answer = sourceAnswer(unknownFailure(1, false), { now: NOW });
  assert.equal(answer.needsYou, true);
  assert.equal(answer.action?.label, "Try again");
  assert.equal(answer.action?.filled, true);
  assert.doesNotMatch(answer.sentence.text, /next check|nothing.*(do|need)/i);
});

test("a device with stored records of a declared kind has synced even without run history", () => {
  const before = source({
    source_kind: "local_device",
    connection_health: health({ last_success_at: null }),
    owner_state: { ...healthyState, resolver: "not_measured" },
    streams: ["messages"],
  });
  const diagnostic = { stream: "old_kind", record_count: 1, last_updated: null };
  const after = { ...before, stream_records: [diagnostic, { ...diagnostic, stream: "messages" }] };
  assert.equal(sourceStatusWords({ ...before, stream_records: [diagnostic] }, { now: NOW }).words, "Not synced yet");
  assert.equal(sourceStatusWords(after, { now: NOW }).words, "Synced");
  assert.equal(sourceStateSentence(after, { name: "Example source", now: NOW }).text, "Synced.");
  assert.match(sourceStatusWords({ ...before, last_device_sync_at: SUCCESS }, { now: NOW }).words, /^Synced /);
});

test("source status sentences retain the published name when it includes a suffix", () => {
  const value = { ...fixture(8), connector_display_name: "Example (Live Session)" };
  assert.match(sourceStateSentence(value, { now: NOW, name: "Example" }).text, /^Example \(Live Session\) needs you/);
});

test("a run cut off by the app closing says how to finish, never 'doesn’t know why'", () => {
  const base = fixture(13);
  const cut = (kind?: "manual") => source({ ...base, ...(kind ? { source_kind: kind } : {}), last_run: { ...base.last_run!, terminal_reason: "orphaned_started_run" } });
  const options = { now: NOW, name: "Example source" };
  for (const [src, line] of [[cut(), "Sync again to copy the rest."], [cut("manual"), "Import the file again to copy the rest."]] as const) {
    assert.equal(sourceStatusWords(src, options).words, line);
    assert.equal(sourceStateSentence(src, options).text, line);
  }
  assert.match(sourceStateSentence(source(base), options).text, /couldn’t tell why/);
});

test("a run cut off by the app closing names no step the page does not offer", () => {
  const base = fixture(13);
  const device = source({ ...base, source_kind: "local_device", last_run: { ...base.last_run!, terminal_reason: "orphaned_started_run" } });
  const options = { now: NOW, name: "Example source" };
  assert.equal(sourceStatusWords(device, options).action, null, "fixture: this device offers no sync button");
  assert.equal(sourceStateSentence(device, options).text, CUT_OFF_BY_CLOSE);
  assert.doesNotMatch(sourceStatusWords(device, options).words, /Sync again|doesn’t know why/);
});

test("a run cut off by the app closing leaves any other sentence unchanged", () => {
  // The cut-off rewrite applies only to the "doesn't know why" sentence; a known cause such as a needed sign-in stays.
  const base = fixture(8);
  const cut = source({ ...base, last_run: { ...base.last_run!, terminal_reason: "orphaned_started_run" } });
  const options = { now: NOW, name: "Example source" };
  assert.deepEqual(sourceAnswer(cut, options), sourceAnswer(source(base), options));
  assert.equal(sourceAnswer(cut, options).sentence.text, "Example source needs you to sign in again.");
});

// A source whose newest sync succeeded never says a sync stopped. Live shape (two sources on one real instance showed the
// stop line over a succeeded newest run): the server marks one kind as permanently not collectable, so the verdict is
// "Missing data" and a maintainer, not the person, owns the fix. Ids and names are invented.
const STOP_WORDS = /sync stopped|know why|recognis/;

function succeededRun(overrides: Partial<NonNullable<RefConnectorSummary["last_run"]>> = {}): NonNullable<RefConnectorSummary["last_run"]> {
  return { event_count: 3, failure_reason: null, finished_at: SUCCESS, first_at: SUCCESS, known_gaps: [], last_at: SUCCESS, records_accepted: 3, run_id: "run-live-shape", started_at: SUCCESS, status: "succeeded", trigger_kind: "scheduled", ...overrides };
}

function reportEntry(stream: string, coverage_condition: string): NonNullable<RefConnectorSummary["collection_report"]>[number] {
  return { checkpoint: "committed", collected: 0, considered: 0, coverage_condition, covered: 0, forward_disposition: "none", pending_detail_gaps: 0, skipped: null, stream } as unknown as NonNullable<RefConnectorSummary["collection_report"]>[number];
}

function missingDataAfterSuccess(resolver: "blocked_maintainer" | "system_degraded", overrides: Partial<RefConnectorSummary> = {}): RefConnectorSummary {
  const maintainer = requiredAction({ affects: ["attachments"], audience: "maintainer", cta: "Coverage gap needs review", kind: "code_fix", satisfied_when: { kind: "none" }, surface: { kind: "maintainer" }, terminal: true, urgency: "soon" });
  return source({
    collection_report: [reportEntry("messages", "complete"), reportEntry("attachments", "terminal_gap")],
    connection_health: health({ axes: { attention: "none", coverage: "terminal_gap", freshness: "fresh", outbox: "unknown" }, state: "degraded" }),
    last_run: succeededRun(),
    last_successful_run: succeededRun(),
    owner_state: { ...healthyState, owner_of_state: "maintainer", resolver },
    rendered_verdict: { ...verdict("Missing data", [maintainer]), forward_statement: "Latest collection completed with known coverage gaps." },
    source_work: "system_issue",
    ...overrides,
  });
}

test("a source whose newest sync succeeded with a permanent gap says what was not copied, never that a sync stopped", () => {
  for (const resolver of ["blocked_maintainer", "system_degraded"] as const) {
    const answer = sourceAnswer(missingDataAfterSuccess(resolver), { now: NOW });
    assert.doesNotMatch(answer.sentence.text, STOP_WORDS, resolver);
    assert.doesNotMatch(answer.words, STOP_WORDS, resolver);
    assert.equal(answer.sentence.text, "Not copied: attachments. Last synced 2 hours ago.", resolver);
    assert.equal(answer.words, answer.sentence.text.replace(/\.$/u, ""), `${resolver}: the row line drops only the closing full stop`);
    assert.equal(answer.action, null, `${resolver}: the fix belongs to a maintainer, so no filled step is offered`);
    assert.equal(answer.needsYou, false, resolver);
  }
});

test("a source whose newest sync succeeded, with no kind named as not copied, says only when it last synced", () => {
  const answer = sourceAnswer(missingDataAfterSuccess("blocked_maintainer", { collection_report: [] }), { now: NOW });
  assert.equal(answer.sentence.text, "Synced 2 hours ago.");
});

test("no resolver, verdict and newest-succeeded combination ever shows a stop line", () => {
  const resolvers = ["healthy", "needs_owner", "blocked_maintainer", "system_degraded", "refresh_due", "not_measured", "collecting"] as const;
  const labels = ["Healthy", "Missing data", "Missing optional data", "Some records stuck", "Needs refresh", "Can’t collect", "Collected, not independently checked"] as const;
  for (const resolver of resolvers) for (const label of labels) for (const status of ["succeeded", "succeeded_with_gaps"]) {
    const candidate = source({ ...fixture(19), last_run: succeededRun({ status }), owner_state: { ...healthyState, resolver }, rendered_verdict: verdict(label) });
    const text = sourceAnswer(candidate, { now: NOW }).sentence.text;
    assert.doesNotMatch(text, STOP_WORDS, `${resolver} / ${label} / ${status}`);
  }
});

// Live failures, exact shapes with the source's own words (ids invented): both are sign-in problems.
const JELLYFIN_FAILURE = { code: null, message: "jellyfin_auth_failed", retryable: false };
const CHALLENGE_FAILURE = { message: "amazon_empty_list_page_source_auth_or_challenge", retryable: false };

function failedAfterSource(connector_error: unknown, overrides: Partial<RefConnectorSummary> = {}): RefConnectorSummary {
  return source({ ...fixture(13), last_run: failedRun(connector_error), rendered_verdict: verdict("Can’t collect", [maintainerAction]), owner_state: blockedByMaintainer, ...overrides });
}

test("a source that reports a refused sign-in, with its own prefix on the code, shows Sign in again", () => {
  const cause = resolveSyncCause({ reason: "connector_reported_failed", connector_error: JELLYFIN_FAILURE }, "Jellyfin");
  assert.equal(cause.sentence, "Jellyfin didn’t accept the sign-in.");
  assert.equal(cause.action, "Sign in again");
  assert.equal(cause.credentialRejected, true);
  const row = sourceStatusWords(failedAfterSource(JELLYFIN_FAILURE), { now: NOW });
  assert.equal(row.action?.label, "Sign in again");
  assert.equal(row.needsYou, true);
});

test("a rejected credential before any completed run reads as wrong details; after one, as a new sign-in", () => {
  const expired = { code: "session_expired", message: "Jellyfin ended the session", origin: null, retryable: false };
  const neverCompleted = failedAfterSource(expired, {
    connector_display_name: "Jellyfin",
    source_binding_kind: "static_secret", credential_kind: "username_password",
    connection_health: health({ last_success_at: null }),
    last_successful_run: null,
    total_records: 0,
  });
  const first = sourceStatusWords(neverCompleted, { now: NOW });
  // A needs-reauth stop does not say the details were refused, only that the sign-in did not work.
  assert.equal(first.words, "Jellyfin couldn’t sign in with the username and password.");
  assert.deepEqual(first.action, { kind: "repair_sign_in", label: "Check and try again", filled: true });
  const refusedFirst = failedAfterSource(JELLYFIN_FAILURE, {
    connector_display_name: "Jellyfin",
    source_binding_kind: "static_secret", credential_kind: "username_password",
    connection_health: health({ last_success_at: null }),
    last_successful_run: null,
    total_records: 0,
  });
  assert.equal(sourceStatusWords(refusedFirst, { now: NOW }).words, "Jellyfin didn’t accept the sign-in.");
  // A source that offers a retry sends the same refused details again: before any completed run they come first.
  const refusedRetryable = { message: "jellyfin_auth_failed", retryable: true };
  const retryableFirst = sourceStatusWords({ ...refusedFirst, last_run: failedRun(refusedRetryable) }, { now: NOW });
  assert.equal(retryableFirst.words, "Jellyfin didn’t accept the sign-in.");
  assert.deepEqual(retryableFirst.action, { kind: "repair_sign_in", label: "Check and try again", filled: true });
  assert.equal(retryableFirst.needsYou, true);
  const retryableLater = sourceStatusWords(failedAfterSource(refusedRetryable, { connector_display_name: "Jellyfin", source_binding_kind: "static_secret", credential_kind: "username_password" }), { now: NOW });
  assert.equal(retryableLater.words, "Jellyfin didn’t accept the sign-in this time. If it happens again, check the sign-in details you saved.");
  assert.equal(retryableLater.action?.label, "Try again");
  // The same rejection after an earlier successful run keeps the sign-in-again words.
  const workedBefore = failedAfterSource(expired, { connector_display_name: "Jellyfin", source_binding_kind: "static_secret", credential_kind: "username_password" });
  const later = sourceStatusWords(workedBefore, { now: NOW });
  assert.equal(later.words, "Jellyfin asked for a new sign-in.");
  assert.deepEqual(later.action, { kind: "repair_sign_in", label: "Sign in again", filled: true });
});

test("a first sync whose saved sign-in details were not found keeps its own words", () => {
  const missing = { code: "static_secret_credential_unavailable", message: "no saved secret", origin: null, retryable: false };
  const neverCompleted = failedAfterSource(missing, {
    connector_display_name: "Jellyfin",
    source_binding_kind: "static_secret", credential_kind: "username_password",
    connection_health: health({ last_success_at: null }),
    last_successful_run: null,
    total_records: 0,
  });
  const row = sourceStatusWords(neverCompleted, { now: NOW });
  assert.doesNotMatch(row.words, /didn’t accept|couldn’t sign in with/);
});

test("a first sync that copied records before its sign-in ended is not worded as wrong details", () => {
  const expired = { code: "session_expired", message: "Jellyfin ended the session", origin: null, retryable: false };
  const copied = failedAfterSource(expired, {
    connector_display_name: "Jellyfin",
    source_binding_kind: "static_secret", credential_kind: "username_password",
    connection_health: health({ last_success_at: null }),
    last_successful_run: null,
    total_records: 12,
  });
  assert.doesNotMatch(sourceStatusWords(copied, { now: NOW }).words, /couldn’t sign in with|didn’t accept the sign-in/);
});

test("a source that cannot tell a refused sign-in from a check to finish shows Sign in again, not a password claim", () => {
  const cause = resolveSyncCause({ reason: "connector_reported_failed", connector_error: CHALLENGE_FAILURE }, "Amazon");
  assert.equal(cause.sentence, "Amazon asked for a new sign-in.");
  assert.equal(cause.action, "Sign in again");
  assert.equal(cause.credentialRejected, undefined);
  assert.equal(sourceStatusWords(failedAfterSource(CHALLENGE_FAILURE), { now: NOW }).action?.label, "Sign in again");
});

test("the sign-in patterns are bounded: near-miss codes stay unrecognised", () => {
  for (const message of ["oauth_failed", "auth_failed_twice", "xsource_auth_or_challenge", "source_auth_or_challenge_later", "author_failed"]) {
    const cause = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { message } }, "Example");
    assert.equal(cause.action === "Sign in again", false, message);
    assert.equal(cause.reasonGiven, undefined, `${message}: a message is never shown, even one that looks like an identifier`);
    assert.equal(cause.unrecognised, true, message);
    assert.equal(resolveSyncCause({ reason: "connector_reported_failed", connector_error: { code: message } }, "Example").reasonGiven, message);
  }
});

test("a connector’s declared recovery hint decides: refresh_credentials is a sign-in, manual_action_required is a step", () => {
  const signIn = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { message: "something unlisted", recovery_hint: "refresh_credentials" } }, "Example");
  assert.equal(signIn.action, "Sign in again");
  // The source names the action, and the hint does not: it is a step for the person, never called a sign-in.
  for (const hint of ["manual_action_required", { action: "manual_action_required" }]) {
    const step = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { message: "something unlisted", recovery_hint: hint } }, "Example");
    assert.equal(step.sentence, "Example is waiting for you to finish a step.", JSON.stringify(hint));
    assert.equal(step.needsPerson, true);
    assert.notEqual(step.action, "Sign in again");
  }
  assert.equal(resolveSyncCause({ reason: "connector_reported_failed", connector_error: { message: "x", recovery_hint: "not_retriable" } }, "Example").needsPerson, false);
});

test("a refresh claim retains explicit rejection-code wording, including a retryable rejection", () => {
  for (const retryable of [false, true]) {
    const error = { code: "credential_rejected", message: "Synthetic rejection", retryable };
    const before = resolveSyncCause({ reason: "connector_reported_failed", connector_error: error }, "Example source");
    const after = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { ...error, recovery_hint: "refresh_credentials" } }, "Example source");
    assert.deepEqual(after, before);
  }
});

test("a previously synced saved key with only a refresh claim says the key was refused", () => {
  const error = { code: null, message: "Synthetic replacement requested.", origin: null, retryable: false, recovery_hint: "refresh_credentials" as const };
  const source = failedAfterSource(error, { connector_display_name: "Example source", source_binding_kind: "static_secret", credential_kind: "api_key" });
  const row = sourceStatusWords(source, { now: NOW });
  assert.equal(row.words, "Example source didn’t accept the key.");
  assert.deepEqual(row.action, { kind: "repair_sign_in", label: "Enter the key again", filled: true });
  assert.equal(row.needsYou, true);
});

test("a refresh claim after a refusal that may be a block names no key and no new sign-in", () => {
  const error = { code: null, message: "HTTP 403", origin: null, retryable: false, recovery_hint: "refresh_credentials" as const };
  const words = "Example source didn’t let DataConnect in. Signing in again may help.";
  // A browser sign-in, a saved username and password, and a page that does not know what is saved.
  for (const [binding, credential_kind] of [["account", undefined], ["static_secret", "username_password"], ["static_secret", undefined]] as const) {
    const source = failedAfterSource(error, { connector_display_name: "Example source", source_binding_kind: binding, credential_kind });
    const row = sourceStatusWords(source, { now: NOW });
    assert.equal(row.words, words);
    assert.equal(row.action?.label, "Sign in again");
    assert.equal(row.needsYou, true);
  }
  // Before the first good sync, a browser sign-in still has no key to name.
  const first = failedAfterSource(error, { connector_display_name: "Example source", source_binding_kind: "account", last_successful_run: null });
  assert.equal(sourceStatusWords(first, { now: NOW }).words, words);
});

test("an explicit recovery hint that is not a sign-in beats text that names one", () => {
  const signInWords = ["jellyfin_auth_failed", "amazon_empty_list_page_source_auth_or_challenge", "auth_failed", "session_expired", "auth_blocked"];
  for (const message of signInWords) for (const recovery_hint of ["retry_by_runtime", "not_retriable", "upstream_unblock", "update_selector"]) {
    const cause = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { code: message, message, recovery_hint, retryable: false } }, "Example");
    assert.notEqual(cause.action, "Sign in again", `${message} / ${recovery_hint}`);
    assert.equal(cause.needsPerson, false, `${message} / ${recovery_hint}`);
  }
});

test("a retryable error, or prose that merely contains a sign-in code, is not a sign-in", () => {
  for (const message of ["jellyfin_auth_failed", "amazon_empty_list_page_source_auth_or_challenge"]) {
    const retryable = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { code: null, message, retryable: true } }, "Example");
    assert.notEqual(retryable.action, "Sign in again", `retryable ${message}`);
  }
  for (const message of ["previous error was jellyfin_auth_failed", "the source said: amazon_empty_list_page_source_auth_or_challenge (try later)"]) {
    const prose = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { code: null, message, retryable: false } }, "Example");
    assert.notEqual(prose.action, "Sign in again", message);
    assert.equal(prose.needsPerson, false, message);
  }
});

test("typed recovery is the only authority: legacy prose never makes a retryable or hinted error a sign-in", () => {
  const legacy = ["session_expired", "Your session is no longer active", "auth_blocked", "static_secret_credential_unavailable", "interaction_timeout", "venmo_login_incomplete_after_submit"];
  for (const message of legacy) {
    // (a) historical prose on an error the connector marks retryable
    const retryable = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { message, retryable: true } }, "Example");
    assert.notEqual(retryable.action, "Sign in again", `retryable: ${message}`);
    assert.equal(retryable.needsPerson, false, `retryable: ${message}`);
    // (b) a typed retry contradicted by legacy text
    for (const recovery_hint of ["retry_by_runtime", "not_retriable"]) {
      const typed = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { message, retryable: false, recovery_hint } }, "Example");
      assert.notEqual(typed.action, "Sign in again", `${recovery_hint}: ${message}`);
      assert.equal(typed.needsPerson, false, `${recovery_hint}: ${message}`);
    }
    // The same prose with nothing typed still selects its authored sentence.
    assert.equal(resolveSyncCause({ reason: "connector_reported_failed", connector_error: { message, retryable: false } }, "Example").needsPerson, true, `untyped: ${message}`);
  }
});

// A hint that rules out a retry decides the action: no filled "Try again", nothing under Needs you, whatever the text says.
test("not_retriable and retry_by_runtime offer no step, even when the message text names one", () => {
  const conflicting = ["interaction_timeout", "venmo_login_incomplete_after_submit", "upstream_unavailable", "stream_collection_failed", "queued_before_upgrade", "rate_limited", "session_expired", "some_unlisted_code"];
  for (const message of conflicting) for (const recovery_hint of ["not_retriable", "retry_by_runtime"]) {
    const label = `${recovery_hint}: ${message}`;
    const cause = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { message, retryable: false, recovery_hint } }, "Example");
    assert.equal(cause.action, null, label);
    assert.equal(cause.needsPerson, false, label);
    const answer = sourceAnswer(failedAfterSource({ message, retryable: false, recovery_hint }), { now: NOW });
    assert.equal(answer.action, null, label);
    assert.equal(answer.needsYou, false, label);
  }
});

// An unfamiliar code with a recognised hint: the hint has its own words, so the row never says DataConnect does not recognise the reason.
test("not_retriable says retrying will not help and offers no step, whatever the schedule", () => {
  const words = "Example source said this sync can’t succeed by trying again. Nothing for you to do.";
  for (const code of ["some_unlisted_code", "gone_for_good"]) for (const schedule of [undefined, ARMED]) for (const trigger_kind of ["manual", "scheduled"]) {
    const label = `${code} ${schedule ? "armed" : "no schedule"} ${trigger_kind}`;
    const cause = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { code, retryable: false, recovery_hint: { action: "not_retriable" } } }, "Example source");
    assert.equal(cause.known, true, label);
    assert.equal(cause.sentence, words, label);
    assert.equal(cause.action, null, label);
    const answer = sourceAnswer(stoppedWithHint("not_retriable", { trigger_kind, failure_reason: null, terminal_reason: "connector_reported_failed", connector_error: { code, retryable: false, recovery_hint: { action: "not_retriable" } } }, schedule ? { schedule } : {}), HINT_OPTIONS);
    assert.equal(answer.sentence.text, words, label);
    assert.equal(answer.action, null, label);
    assert.equal(answer.needsYou, false, label);
    assert.equal(answer.genericStart, true, label);
    assert.doesNotMatch(answer.sentence.text, /recognise|know why|try again at the next check|on its own/i, label);
  }
});

test("retry_by_runtime says the source asked for a later retry, and promises one only while one is armed", () => {
  const head = "Example source asked DataConnect to try again later.";
  const code = "some_unlisted_code";
  const error = { code, retryable: false, recovery_hint: { action: "retry_by_runtime" } };
  const cause = resolveSyncCause({ reason: "connector_reported_failed", connector_error: error }, "Example source");
  assert.equal(cause.known, true);
  assert.equal(cause.sentence, head);
  const run = (trigger_kind: string) => ({ trigger_kind, failure_reason: null, terminal_reason: "connector_reported_failed", connector_error: error });
  // A retry is armed on the newest run: the promise is made, whoever started it, and there is no button to duplicate it.
  for (const trigger_kind of ["scheduled", "manual"]) {
    const armed = sourceAnswer(stoppedWithHint("retry_by_runtime", run(trigger_kind), { schedule: ARMED }), HINT_OPTIONS);
    assert.equal(armed.sentence.text, `${head} ${RETRY_BY_ITSELF}`, trigger_kind);
    assert.equal(armed.action, null, trigger_kind);
    assert.equal(armed.needsYou, false, trigger_kind);
  }
  // Nothing is scheduled: no promise, no step, and never "doesn't recognise".
  const unarmed = sourceAnswer(stoppedWithHint("retry_by_runtime", run("scheduled")), HINT_OPTIONS);
  assert.equal(unarmed.sentence.text, head);
  assert.equal(unarmed.action, null);
  assert.equal(unarmed.needsYou, false);
  assert.equal(unarmed.genericStart, true, "no schedule and a runtime hint: the server’s answer decides Sync now, not the hint");
  // A stop that does offer its button carries no such decision.
  const offered = sourceAnswer(stoppedWithHint("upstream_unblock", { trigger_kind: "manual" }), HINT_OPTIONS);
  assert.equal(offered.action?.label, "Sync again");
});

test("a blocked stop with a retry armed hides only the row’s own button; the manual start stays open", () => {
  const blocked = (trigger_kind: string) => sourceAnswer(stoppedWithHint("upstream_unblock", { trigger_kind }, { schedule: ARMED }), HINT_OPTIONS);
  for (const trigger_kind of ["scheduled", "manual"]) {
    const answer = blocked(trigger_kind);
    assert.match(answer.sentence.text, /blocked this sync/, trigger_kind);
  }
  // A blocked stop is retried whenever a schedule is armed, whoever started it, so the row names the retry and adds no button.
  for (const trigger_kind of ["scheduled", "manual"]) assert.equal(blocked(trigger_kind).action, null, trigger_kind);
});

test("an unrecognised stop uses the plain fallback and keeps the bounded code in technical details", () => {
  const given = { code: "some_new_source_code", retryable: false };
  const answer = sourceAnswer(failedAfterSource(given), { now: NOW });
  assert.equal(answer.sentence.text, "The last sync stopped. DataConnect couldn’t tell why.");
  assert.doesNotMatch(answer.sentence.text, /some_new_source_code/);
  assert.equal(unrecognisedStopReason(failedAfterSource(given)), "some_new_source_code");
  // An identifier-shaped message is still free text: it is a reason given, but never shown.
  assert.equal(unrecognisedStopReason(failedAfterSource({ message: "some_new_source_code", retryable: false })), null);
  // Free text is a reason too, so the sentence is the same, but it is never shown: only a bounded identifier is.
  const prose = { message: "the upstream said: boom-7731 for jane@example.test", retryable: false };
  assert.equal(sourceAnswer(failedAfterSource(prose), { now: NOW }).sentence.text, "The last sync stopped. DataConnect couldn’t tell why.");
  assert.equal(unrecognisedStopReason(failedAfterSource(prose)), null);
  assert.equal(unrecognisedStopReason(failedAfterSource({ code: "Has Spaces And Caps", message: "x".repeat(200) })), null);
  assert.equal(unrecognisedStopReason(failedAfterSource({ code: "a".repeat(81) })), null);
  assert.equal(resolveSyncCause({ reason: "connector_reported_failed", connector_error: given }, "Example").sentence, UNRECOGNISED_REASON_STOP);
});

test("a stop with no reason uses the same plain sentence as an unrecognised reason", () => {
  for (const connector_error of [null, undefined, {}, { code: null, message: "  " }]) {
    const answer = sourceAnswer(failedAfterSource(connector_error), { now: NOW });
    assert.equal(answer.sentence.text, "The last sync stopped. DataConnect couldn’t tell why.");
    assert.equal(unrecognisedStopReason(failedAfterSource(connector_error)), null);
  }
});

test("a sync cut off by a restart while it waited for the person says so and offers to start it again", () => {
  const run = { ...(failedRun(null, "controller_terminated_while_awaiting_owner_interaction") as object), status: "abandoned" } as never;
  const answer = sourceAnswer(source({ ...fixture(13), last_run: run, owner_state: { ...healthyState, resolver: "healthy" } }), { now: NOW });
  assert.equal(answer.sentence.text, "DataConnect restarted while Example source was waiting for you. Sync again to get a new request.");
  assert.equal(answer.action?.kind, "sync_now");
});

test("a source whose syncs took DataConnect down says when it tries again, and after three asks for the person", () => {
  const cut = { ...(failedRun(null, "controller_terminated_before_run_finished") as object), status: "abandoned" } as never;
  const held = (reason: string, start: "later" | "person", next_due_at: string | null) =>
    sourceAnswer(source({ ...fixture(13), last_run: cut, owner_state: { ...healthyState, resolver: "healthy" }, schedule: { effective_mode: "automatic", enabled: true, hold: { crashes: 3, reason, start }, human_attention_needed: start === "person", interval_seconds: 3600, next_due_at } as never }), { now: NOW });

  const later = held("crashed", "later", new Date(NOW.getTime() + 30 * 60_000).toISOString());
  assert.equal(later.sentence.text, "DataConnect closed unexpectedly while Example source was syncing. It will try again in 30 minutes.");
  assert.equal(later.needsYou, false);

  const waits = held("crashed", "person", null);
  assert.equal(waits.sentence.text, "DataConnect closed unexpectedly 3 times while Example source was syncing, so Example source is waiting for you.");
  assert.equal(waits.action?.label, "Sync again");
  assert.equal(waits.needsYou, true);
  assert.equal(held("asked_cut", "person", null).needsYou, true);
  for (const reason of ["asked", "sign_in_repair"]) {
    const waiting = held(reason, "person", null);
    assert.equal(waiting.needsYou, true);
    assert.match(waiting.sentence.text, /waiting for you to sign in/);
  }
});

test("a source without a private display says what to install, also after a good sync the person started", () => {
  const sentence = "This source opens a browser. Install Xvfb to sync it in the background, or choose Sync now.";
  const schedule = (reason: string | null) => ({ effective_mode: "automatic", enabled: true, hold: reason && { crashes: 0, reason, start: "person" }, human_attention_needed: reason !== null, interval_seconds: 3600, next_due_at: null }) as never;
  const healthy = { ...healthyState, resolver: "healthy" } as never;
  const refused = failedRun(null, "private_display_unavailable");
  const good = { ...(refused as object), failure_reason: null, status: "succeeded", terminal_reason: null } as never;
  for (const [last_run, hold] of [[refused, "display_missing"], [good, "display_missing"]] as const) {
    const answer = sourceAnswer(source({ ...fixture(13), last_run, owner_state: healthy, schedule: schedule(hold) }), { now: NOW });
    assert.equal(answer.sentence.text, sentence);
    assert.equal(answer.action?.kind, "sync_now");
    assert.equal(answer.action?.label, "Sync now");
    assert.equal(answer.needsYou, true);
  }
  const without = sourceAnswer(source({ ...fixture(13), last_run: good, owner_state: healthy, schedule: schedule(null) }), { now: NOW });
  assert.notEqual(without.sentence.text, sentence);

  const refusedNow = (over: Partial<RefConnectorSummary>) => sourceAnswer(source({ ...fixture(13), last_run: refused, owner_state: healthy, ...over }), { now: NOW });
  const gone = refusedNow({ schedule: schedule(null) });
  assert.equal(gone.sentence.text, "The last background sync could not open its browser. DataConnect will try again at the next check.");
  assert.equal(gone.needsYou, false, "the server holds nothing back: there is nothing to install");
  assert.equal(refusedNow({ schedule: null }).sentence.text, sentence, "no schedule says that the cause is gone");
  const noStart = refusedNow({ manual_start: null, schedule: schedule("display_missing") });
  assert.equal(noStart.sentence.text, "This source opens a browser. Install Xvfb to sync it in the background.", "a button that is not there is not named");
  assert.equal(noStart.action, null);
});

// The three recovery hints with their own words. {Source} is the source's own display name, passed in, never in code.
const NAME = "Example source";
function stoppedWithHint(recovery_hint: string, run: Record<string, unknown> = {}, overrides: Partial<RefConnectorSummary> = {}): RefConnectorSummary {
  const base = failedAfterSource({ message: "some_source_code", retryable: false, recovery_hint });
  return { ...base, last_run: { ...(base.last_run as object), ...run } as never, ...overrides };
}
const ARMED = { ...(automaticSchedule as object), next_due_at: "2026-11-24T13:00:00Z" } as never;
const HINT_OPTIONS = { now: NOW };
const RETRY_BY_ITSELF = "DataConnect will try again on its own.";

test("upstream_unblock says the source blocked the sync, then either the armed retry or one button, never both", () => {
  const armed = sourceAnswer(stoppedWithHint("upstream_unblock", { trigger_kind: "scheduled" }, { schedule: ARMED }), HINT_OPTIONS);
  assert.equal(armed.sentence.text, `${NAME} blocked this sync. ${RETRY_BY_ITSELF}`);
  assert.equal(armed.action, null);
  // The block lifts by waiting, so an armed retry is promised whoever started the run: no button for a manual stop either.
  const manual = sourceAnswer(stoppedWithHint("upstream_unblock", { trigger_kind: "manual" }, { schedule: ARMED }), HINT_OPTIONS);
  assert.equal(manual.sentence.text, `${NAME} blocked this sync. ${RETRY_BY_ITSELF}`);
  assert.equal(manual.action, null);
  const manualNoSchedule = sourceAnswer(stoppedWithHint("upstream_unblock", { trigger_kind: "manual" }), HINT_OPTIONS);
  assert.equal(manualNoSchedule.action?.label, "Sync again");
  const noSchedule = sourceAnswer(stoppedWithHint("upstream_unblock", { trigger_kind: "scheduled" }), HINT_OPTIONS);
  assert.equal(noSchedule.sentence.text, `${NAME} blocked this sync.`);
  assert.equal(noSchedule.action?.label, "Sync again");
  for (const answer of [armed, manual, manualNoSchedule, noSchedule]) assert.equal(answer.sentence.text.includes(RETRY_BY_ITSELF) && answer.action !== null, false);
});

test("a history row promises the armed retry for a blocked or busy manual run, and for no stop the scheduler does not resume", () => {
  const resolve = resolveSyncCause;
  const armed = { retryArmed: true, lastRunId: "run-1" };
  const blocked = resolve({ reason: "connector_reported_failed", connector_error: { message: "x", recovery_hint: "upstream_unblock" } }, NAME).stop;
  // DataConnect's own stops that the scheduler does not resume keep the trigger rule; one it resumes promises the retry whoever started it.
  const closed = resolve({ reason: "controller_terminated_before_run_finished" }, NAME).stop;
  const busy = resolve({ reason: "ingest_endpoint_saturated" }, NAME).stop;
  assert.equal(retryPendingForRun(armed, "run-1", "manual", blocked), true);
  assert.equal(retryPendingForRun(armed, "run-1", "manual", busy), true);
  assert.equal(retryPendingForRun(armed, "run-1", "manual", closed), false);
  assert.equal(retryPendingForRun(armed, "run-0", "manual", blocked), false);
  assert.equal(retryPendingForRun({ retryArmed: false, lastRunId: "run-1" }, "run-1", "manual", blocked), false);
});

test("other stops keep the trigger rule: a manual stop with a schedule armed still offers the button", () => {
  const closed = { failure_reason: "controller_terminated_before_run_finished", connector_error: null, trigger_kind: "manual" };
  const answer = sourceAnswer(stoppedWithHint("retry_by_runtime", closed, { schedule: ARMED }), HINT_OPTIONS);
  assert.equal(answer.sentence.text.includes(RETRY_BY_ITSELF), false);
  assert.equal(answer.action?.label, "Sync again");
});

// A schedule that is off reads "Only when you choose Sync now" while nothing is wrong. A newest sync that stopped is
// said as for any other source.
function pausedWithStop(connector_error: unknown, run: Record<string, unknown> = {}): RefConnectorSummary {
  const base = failedAfterSource(connector_error);
  // The schedule is paused (an owner state), not the whole source: its status is still active.
  const paused = source({ ...fixture(10), status: "active" });
  return { ...paused, last_run: { ...(base.last_run as object), ...run } as never, rendered_verdict: base.rendered_verdict };
}

test("a schedule that is off reports a stopped sync, and a run-now follows the server’s answer whatever the stop suggests", () => {
  for (const recovery_hint of ["not_retriable", "retry_by_runtime", "update_selector", "retry_on_connector_upgrade"]) {
    const stopped = pausedWithStop({ code: "some_new_source_code", retryable: false, recovery_hint });
    const answer = sourceAnswer(stopped, { now: NOW });
    assert.deepEqual([answer.row, answer.problem], [16, true], recovery_hint);
    const refusedSummary = { ...stopped, manual_start: { admitted: false as const, reason: "run_already_active", until: null } };
    assert.equal(sourceAnswer(refusedSummary, { now: NOW }).row, 16, recovery_hint);
    assert.equal(canStartSync(stopped), true, recovery_hint);
    assert.equal(canStartSync(refusedSummary), false, recovery_hint);
  }
});

test("a schedule that is off still allows a run-now after an ordinary stop or a finished sync", () => {
  const ordinary = sourceAnswer(pausedWithStop({ code: "some_new_source_code", retryable: false }), { now: NOW });
  assert.deepEqual([ordinary.row, ordinary.problem], [16, true]);
  const finishedSummary = pausedWithStop({ code: "x", recovery_hint: { action: "not_retriable" } }, { status: "succeeded" });
  assert.equal(canStartSync(finishedSummary), true, "a finished sync with no refusal still allows a run-now");
});

const UPDATE_STOPS = [
  ["update_selector", `${NAME} changed its site, and this data source can’t read it yet.`],
  ["retry_on_connector_upgrade", "This data source needs an update before it can sync again."],
] as const;

test("a stop only an update fixes, with an update ready: the sentence and one Update button, under Needs you", () => {
  for (const [hint, head] of UPDATE_STOPS) {
    const answer = sourceAnswer(stoppedWithHint(hint), { ...HINT_OPTIONS, updateReady: true, viewerCanUpdateConnectors: true });
    assert.equal(answer.sentence.text, head, hint);
    assert.deepEqual(answer.action, { kind: "update_connector", label: "Update", filled: true }, hint);
    assert.equal(answer.needsYou, true, hint);
    assert.doesNotMatch(answer.sentence.text, /try again|Nothing for you to do/i, hint);
  }
});

test("a stop only an update fixes, with none ready: says so, offers nothing, is not under Needs you, promises no retry", () => {
  for (const [hint, head] of UPDATE_STOPS) {
    for (const schedule of [null, ARMED]) {
      const answer = sourceAnswer(stoppedWithHint(hint, { trigger_kind: "scheduled" }, { schedule }), { ...HINT_OPTIONS, updateReady: false });
      assert.equal(answer.sentence.text, `${head} ${NO_UPDATE_READY}`, hint);
      assert.equal(answer.action, null, hint);
      assert.equal(answer.needsYou, false, hint);
      assert.doesNotMatch(answer.sentence.text, /try again/i, hint);
    }
  }
});

test("a stop only an update fixes, when the page did not read updates, says only the stop", () => {
  for (const [hint, head] of UPDATE_STOPS) {
    const answer = sourceAnswer(stoppedWithHint(hint), HINT_OPTIONS);
    assert.equal(answer.sentence.text, head);
    assert.equal(answer.action, null);
    assert.equal(answer.needsYou, false);
  }
});

test("someone who may not update sees the ask line and no Update button, and the row is not under Needs you", () => {
  for (const [hint, head] of UPDATE_STOPS) {
    const answer = sourceAnswer(stoppedWithHint(hint), { ...HINT_OPTIONS, updateReady: true, viewerCanUpdateConnectors: false });
    assert.equal(answer.sentence.text, `${head} ${ASK_TO_UPDATE}`, hint);
    assert.equal(answer.sentence.text.endsWith("Ask an admin to update it."), true, "the design lead’s ruling 13");
    assert.equal(answer.action, null, hint);
    assert.equal(answer.needsYou, false, hint);
  }
});

// Risk: a page that leaves out who is reading offered Update to a member, whose press the server refuses (Dot, #1479).
test("a page that does not say whether the reader may update offers no Update: the permission is never assumed", () => {
  for (const [hint, head] of UPDATE_STOPS) {
    const answer = sourceAnswer(stoppedWithHint(hint), { ...HINT_OPTIONS, updateReady: true });
    assert.equal(answer.action, null, hint);
    assert.equal(answer.needsYou, false, hint);
    assert.equal(answer.sentence.text, `${head} ${ASK_TO_UPDATE}`, hint);
  }
});

test("the Data sources list puts the row under Needs you only when an update is ready and the viewer may apply it", () => {
  const stopped = stoppedWithHint("update_selector");
  const row = (updateReadyFor?: (id: string) => boolean | undefined, viewerCanUpdateConnectors = true) => toSourcesView([stopped], { now: NOW, updateReadyFor, viewerCanUpdateConnectors })[0]!.statusWords;
  assert.equal(row(() => true).needsYou, true);
  assert.equal(row(() => true).action?.label, "Update");
  assert.equal(row(() => true, false).needsYou, false, "a member is not asked to do what only an admin can");
  assert.equal(row(() => true, false).action, null, "a member gets no Update");
  assert.match(row(() => true, false).words, /Ask an admin to update it\.$/);
  assert.equal(row(() => false).needsYou, false);
  assert.equal(row().needsYou, false);
  assert.equal(stopNeedsUpdate(stopped), true);
  assert.equal(stopNeedsUpdate(stoppedWithHint("upstream_unblock")), false);
  assert.equal(stopNeedsUpdate(source({ last_run: succeededRun() })), false);
});

// A finished sync with a gap that names a whole-run cause (a timeout) says what was not copied, never that a sync stopped.
// The same gap on a sync that did fail still says it stopped. Invented ids.
const timeoutGap = { kind: "skip_result", stream: "friends", reason: "run_timed_out", message: "run_timed_out" };

function timeoutGapSource(status: string): RefConnectorSummary {
  return source({
    connector_display_name: "Steam",
    collection_report: [reportEntry("friends", "retryable_gap")],
    last_run: succeededRun({ status, known_gaps: [timeoutGap] }),
    last_successful_run: succeededRun(),
    owner_state: { ...healthyState, resolver: "system_degraded" },
    rendered_verdict: verdict("Missing data"),
  });
}

test("a finished sync with a known timeout gap says what was not copied and names no stop", () => {
  for (const status of ["succeeded", "succeeded_with_gaps"]) {
    const answer = sourceAnswer(timeoutGapSource(status), { now: NOW });
    assert.match(answer.sentence.text, /^Not copied: friends\./, status);
    assert.doesNotMatch(answer.sentence.text, /stop|took too long|did not finish|know why/i, status);
    assert.equal(answer.words, answer.sentence.text.replace(/\.$/u, ""), status);
  }
});

test("a finished sync whose gap carries a stop code (busy, restart) still names no stop", () => {
  for (const reason of ["ingest_endpoint_saturated", "controller_restarted", "connector_exit_without_done"]) {
    const gap = { kind: "skip_result", stream: "friends", reason, message: reason };
    const base = timeoutGapSource("succeeded_with_gaps");
    const answer = sourceAnswer({ ...base, last_run: { ...base.last_run!, known_gaps: [gap] } }, { now: NOW });
    assert.match(answer.sentence.text, /^Not copied: friends\./, reason);
    assert.doesNotMatch(answer.sentence.text, /stop|busy|restart|before the sync finished|did not finish/i, reason);
  }
});

test("a failed sync with the same timeout gap still says it stopped", () => {
  const answer = sourceAnswer(timeoutGapSource("failed"), { now: NOW });
  assert.match(answer.sentence.text, /stopped/);
});

// A finished sync is answered as finished in every part: the text, the control and the Needs-you group together. The stopped
// row it replaces must not leave its "Try again", its problem badge or its Needs-you entry behind. Invented ids.
test("a finished sync under an unrecognised system_degraded verdict reads Synced, offers no retry and is not under Needs you", () => {
  for (const status of ["succeeded", "succeeded_with_gaps"]) {
    const answer = sourceAnswer(source({
      connector_display_name: "Steam",
      last_run: succeededRun({ status }),
      last_successful_run: succeededRun(),
      owner_state: { ...healthyState, resolver: "system_degraded" },
      rendered_verdict: verdict("Missing data"),
    }), { now: NOW });
    assert.equal(answer.sentence.text, "Synced 2 hours ago.", status);
    assert.equal(answer.words, "Synced 2 hours ago", status);
    assert.equal(answer.action, null, `${status}: no retry for a sync that finished`);
    assert.equal(answer.problem, false, status);
    assert.equal(answer.needsYou, false, status);
    assert.equal(answer.tone, "plain", status);
  }
});

test("a finished sync keeps a gap’s own sign-in step, because the gap supports it", () => {
  const base = timeoutGapSource("succeeded_with_gaps");
  const answer = sourceAnswer({ ...base, connector_display_name: "Venmo", collection_report: [reportEntry("transactions", "retryable_gap")], last_run: { ...base.last_run!, known_gaps: [sessionGap] } }, { now: NOW });
  assert.equal(answer.sentence.text, "Not copied: transactions. Venmo asked for a new sign-in.");
  assert.equal(answer.action?.label, "Sign in again");
  assert.equal(answer.needsYou, true);
});

test("a finished sync keeps the server’s own owner step: the words say it synced, the step and Needs you stay", async () => {
  const { buildSourcesDemoSummaries } = await import("../sources/sources-demo-data.ts");
  const owner = buildSourcesDemoSummaries("attention").find((row) => row.connector_id === "chatgpt")!;
  assert.equal(owner.last_run?.status, "succeeded");
  assert.equal(owner.owner_state?.resolver, "needs_owner");
  const answer = sourceAnswer(owner, { now: NOW });
  assert.doesNotMatch(answer.sentence.text, STOP_WORDS);
  assert.equal(answer.needsYou, true);
  assert.ok(answer.action, "the owner’s step is still offered");
});

// A needs-owner resolver alone is not evidence of a step. A finished sync keeps an owner step only when the server's own
// required action backs it. Invented ids.
function finishedUnderNeedsOwner(requiredActions: ReturnType<typeof requiredAction>[], overrides: Partial<RefConnectorSummary> = {}): RefConnectorSummary {
  return source({
    connector_display_name: "Steam",
    last_run: succeededRun(),
    last_successful_run: succeededRun(),
    owner_state: { ...healthyState, owner_of_state: "owner", resolver: "needs_owner" },
    rendered_verdict: verdict("Can’t collect", requiredActions),
    ...overrides,
  });
}

test("a finished sync under a needs_owner resolver with no required action is not under Needs you and offers no retry", () => {
  const answer = sourceAnswer(finishedUnderNeedsOwner([]), { now: NOW });
  assert.equal(answer.sentence.text, "Synced 2 hours ago.");
  assert.equal(answer.needsYou, false);
  assert.equal(answer.action, null);
  assert.equal(answer.tone, "plain");
});

test("a finished sync keeps a real sign-in action and a local-device control", () => {
  const signIn = sourceAnswer(finishedUnderNeedsOwner([requiredAction({ kind: "reauth", surface: { kind: "browser_session" } })]), { now: NOW });
  assert.equal(signIn.needsYou, true);
  assert.ok(signIn.action, "the sign-in step is still offered");
  assert.doesNotMatch(signIn.sentence.text, STOP_WORDS);
  const device = sourceAnswer(finishedUnderNeedsOwner([requiredAction({ surface: { kind: "local_device" } })], {
    source_kind: "local_device",
    local_device_progress: { device_name: "Den PC", records_pending: 7 } as RefConnectorSummary["local_device_progress"],
  }), { now: NOW });
  assert.equal(device.needsYou, true);
  assert.doesNotMatch(device.sentence.text, STOP_WORDS);
});

// What did not copy: the main line says it only for a whole kind, a real share (more than 1 in 100) or a step for the
// person; everything else is one sentence per cause in the Details fold. Real shipped manifests, real-shaped gap facts.
function shippedStreams(connector: string) {
  const url = new URL(`../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/${connector}/manifest.json`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")).streams as never[];
}

type Entry = Record<string, unknown>;
function gapEntry(stream: string, coverage_condition: string, extra: Entry = {}) {
  return { checkpoint: "committed", collected: 5, considered: "unknown", coverage_condition, forward_disposition: "none", pending_detail_gaps: 0, skipped: null, stream, ...extra } as unknown as NonNullable<RefConnectorSummary["collection_report"]>[number];
}
function records(counts: Record<string, number>): RefConnectorSummary["stream_records"] {
  return Object.entries(counts).map(([stream, record_count]) => ({ stream, record_count, last_updated: SUCCESS, count_state: record_count === 0 ? "known_zero" as const : "known" as const }));
}
function finishedSource(name: string, collection_report: NonNullable<RefConnectorSummary["collection_report"]>, counts: Record<string, number> | null, extra: Partial<RefConnectorSummary> = {}): RefConnectorSummary {
  return source({
    connector_display_name: name,
    collection_report,
    ...(counts ? { stream_records: records(counts) } : { stream_records: [] }),
    last_run: succeededRun(),
    last_successful_run: succeededRun(),
    owner_state: { ...healthyState, resolver: "system_degraded" },
    rendered_verdict: verdict("Missing data"),
    ...extra,
  });
}
const GMAIL_COUNTS = { messages: 120_000, message_bodies: 118_000, attachments: 11_400, threads: 90_000 };
/** A waiting item as the report carries it: when it first failed, its last try, and whether a try is recorded. */
const wait = (first_failed_at: string, tried: boolean | null, last_attempt_at: string | null = tried ? "2026-11-20T00:00:00.000Z" : null) => ({ first_failed_at, last_attempt_at, tried });
function gmailCase(tried: boolean, bodiesSince = "2026-09-05T08:00:00.000Z"): RefConnectorSummary {
  return finishedSource("Gmail", [
    gapEntry("attachments", "terminal_gap", { permanent_items: 3, set_aside_items: 3, permanent_reasons: [{ reason: null, count: 3 }] }),
    gapEntry("messages", "retryable_gap", { pending_detail_gaps: 1, waiting_items_complete: true, waiting_items: [wait("2026-11-17T09:12:00.000Z", tried)] }),
    gapEntry("message_bodies", "retryable_gap", { pending_detail_gaps: 1, waiting_items_complete: true, waiting_items: [wait(bodiesSince, tried)] }),
  ], GMAIL_COUNTS);
}
const detailAt = (value: RefConnectorSummary, name = "Gmail", manifest = "gmail", zone: number | string = 0, now = NOW, said?: ReadonlySet<string>) => gapDetailSentences(value, { now, language: "en-GB", serviceName: name, streams: shippedStreams(manifest), zone, ...(said ? { said } : {}) });
const detailWords = (value: RefConnectorSummary, name = "Gmail", manifest = "gmail") => detailAt(value, name, manifest);

test("Gmail with 3 attachments lost and 2 items waiting says only when it last synced, and the rest sits in Details", () => {
  const value = gmailCase(false);
  const answer = sourceAnswer(value, { now: NOW, streams: shippedStreams("gmail") });
  assert.equal(answer.sentence.text, "Last synced 2 hours ago.");
  assert.equal(answer.words, "Last synced 2 hours ago");
  assert.equal(answer.needsYou, false);
  assert.equal(answer.problem, false);
  assert.equal(answer.action, null);
  assert.deepEqual(detailWords(value), [
    "3 attachments could not be copied.",
    "1 text of your email was not copied on 5\u00a0Sept.",
    "1 message was not copied on 17\u00a0Nov.",
  ]);
});

test("items with a recorded try within 30 days are still being tried; none is promised before a try", () => {
  const sentences = detailWords(gmailCase(true, "2026-11-01T08:00:00.000Z"));
  assert.deepEqual(sentences.slice(1), ["1 text of your email and 1 message are still being tried."]);
  assert.ok(!detailWords(gmailCase(false)).some((sentence) => /still being tried|still tries/.test(sentence)));
});

test("a tried item still failing after more than 30 days says since when, and is not counted as being tried", () => {
  assert.deepEqual(detailWords(gmailCase(true)), [
    "3 attachments could not be copied.",
    "1 message is still being tried.",
    "1 text of your email has not copied since 5\u00a0Sept. DataConnect still tries now and then.",
  ]);
});

test("the 30-day line is crossed only after 30 days, and 'still tries' needs a try within them", () => {
  const stale = (first: string, last: string | null, tried: boolean | null = true) => finishedSource("Gmail", [gapEntry("messages", "retryable_gap", { pending_detail_gaps: 1, waiting_items_complete: true, waiting_items: [wait(first, tried, last)] })], GMAIL_COUNTS);
  // NOW is 2026-11-24T12:00Z: 30 days back is 2026-10-25T12:00Z.
  assert.deepEqual(detailWords(stale("2026-10-25T12:00:00.000Z", "2026-11-20T00:00:00.000Z")), ["1 message is still being tried."], "exactly 30 days is not more than 30");
  assert.deepEqual(detailWords(stale("2026-10-25T11:59:00.000Z", "2026-11-20T00:00:00.000Z")), ["1 message has not copied since 25\u00a0Oct. DataConnect still tries now and then."]);
  assert.deepEqual(detailWords(stale("2026-09-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z")), ["1 message has not copied since 1\u00a0Sept."], "no try in 30 days: no promise");
  assert.deepEqual(detailWords(stale("2026-09-01T00:00:00.000Z", null)), ["1 message was not copied on 1\u00a0Sept."], "a try with no time is unknown evidence: the neutral sentence, no promise");
});

test("a row with no try evidence is not called never tried or tried", () => {
  const unknown = finishedSource("Gmail", [gapEntry("messages", "retryable_gap", { pending_detail_gaps: 1, waiting_items_complete: true, waiting_items: [wait("2026-11-17T09:12:00.000Z", null)] })], GMAIL_COUNTS);
  assert.deepEqual(detailWords(unknown), ["1 message was not copied on 17\u00a0Nov."]);
});

test("never-tried items are one sentence per kind: one day, several days, or no dates when the rows read do not cover the count", () => {
  const kind = (rows: ReturnType<typeof wait>[], pending = rows.length, extra: Entry = {}) =>
    finishedSource("Gmail", [gapEntry("messages", "retryable_gap", { pending_detail_gaps: pending, waiting_items_complete: true, waiting_items: rows, ...extra })], { ...GMAIL_COUNTS, messages: 500_000 });
  assert.deepEqual(detailWords(kind([wait("2026-11-17T09:12:00.000Z", false)])), ["1 message was not copied on 17\u00a0Nov."]);
  assert.deepEqual(detailWords(kind([wait("2026-11-17T09:12:00.000Z", false), wait("2026-11-17T20:00:00.000Z", false)])), ["2 messages were not copied on 17\u00a0Nov."]);
  const week = Array.from({ length: 7 }, (_, index) => wait(`2026-11-${String(10 + index).padStart(2, "0")}T12:00:00.000Z`, false));
  assert.deepEqual(detailWords(kind(week)), ["7 messages were not copied between 10\u00a0Nov and 16\u00a0Nov."], "no list of days, only the range");
  assert.deepEqual(detailWords(kind(week, 51)), ["51 messages were not copied."], "the rows read cannot see the whole range, so no dates are given");
  assert.deepEqual(detailWords(kind(week, 51, { pending_detail_gaps_is_floor: true })), [], "a count that is only a floor is not said");
});

test("a missing number that is only in the sync's counts is said, on the main line for a real share and in Details otherwise", () => {
  const counted = (considered: number | "unknown", covered: number | "unknown", condition = "partial", extra: Entry = {}) =>
    finishedSource("Gmail", [gapEntry("messages", condition, { considered, covered, ...extra })], { ...GMAIL_COUNTS, messages: 1000 });
  assert.deepEqual(detailWords(counted(1003, 1000)), ["3 messages were not copied."]);
  assert.deepEqual(detailWords(counted(1001, 1000)), ["1 message was not copied."]);
  assert.match(sourceAnswer(counted(1050, 1000), { now: NOW, streams: shippedStreams("gmail") }).sentence.text, /^50 of your 1,050 messages are not copied yet\./);
  assert.deepEqual(detailWords(counted(1050, 1000)), [], "Details does not repeat the main line");
  assert.deepEqual(detailWords(counted("unknown", 1000)), [], "no total, no number");
  assert.deepEqual(detailWords(counted(1003, "unknown")), []);
  assert.deepEqual(detailWords(counted(1000, 1003)), []);
  assert.deepEqual(detailWords(counted(1003, 1000, "complete")), [], "a kind that is complete has nothing missing");
  assert.deepEqual(detailWords(counted(1003, 1000, "retryable_gap", { pending_detail_gaps: 2 })), ["2 messages were not copied."], "items on record come before the counts");
});

test("waiting days are the owner’s days, not UTC days", () => {
  const early = finishedSource("Gmail", [gapEntry("messages", "retryable_gap", { pending_detail_gaps: 2, waiting_items_complete: true, waiting_items: [wait("2026-10-31T07:15:00.000Z", false), wait("2026-10-31T20:00:00.000Z", false)] })], GMAIL_COUNTS);
  assert.deepEqual(detailAt(early, "Gmail", "gmail", 0), ["2 messages were not copied on 31\u00a0Oct."]);
  assert.deepEqual(gapDetailSentences(early, { now: NOW, language: "en-US", serviceName: "Gmail", streams: shippedStreams("gmail"), zone: 0 }), ["2 messages were not copied on Oct\u00a031."]);
  assert.deepEqual(detailAt(early, "Gmail", "gmail", -480), ["2 messages were not copied between 30\u00a0Oct and 31\u00a0Oct."], "07:15Z is the evening before at UTC-8");
  assert.deepEqual(detailAt(early, "Gmail", "gmail", "Pacific/Honolulu"), ["2 messages were not copied between 30\u00a0Oct and 31\u00a0Oct."], "a named zone cuts the same days");
});

test("Up to date is never said while anything is still waiting", () => {
  const healthy = (pending: number) => source({
    owner_state: healthyState,
    rendered_verdict: verdict("Healthy"),
    connection_health: health({ lateness: { state: "on_time" } }),
    collection_report: [gapEntry("messages", "retryable_gap", { pending_detail_gaps: pending, waiting_items_complete: true, waiting_items: pending ? [wait("2026-11-17T09:12:00.000Z", false)] : [] })],
    stream_records: records({ messages: 500_000 }),
  });
  assert.match(sourceAnswer(healthy(0), { now: NOW }).sentence.text, /^Up to date/, "control: a source with nothing waiting can say it");
  for (const pending of [1, 2_000]) {
    const answer = sourceAnswer(healthy(pending), { now: NOW });
    assert.doesNotMatch(answer.sentence.text, /Up to date/, `${pending} waiting`);
    assert.doesNotMatch(answer.words, /Up to date/, `${pending} waiting`);
    assert.match(answer.sentence.text, /^Last synced 2 hours ago\.$/, `${pending} waiting`);
  }
});

test("every recorded reason keeps its own sentence; unworded reasons share the plain one", () => {
  const permanent = (permanent_reasons: { reason: string | null; count: number }[], extra: Entry = {}) =>
    finishedSource("Gmail", [gapEntry("attachments", "terminal_gap", { permanent_items: permanent_reasons.reduce((sum, { count }) => sum + count, 0), permanent_reasons, ...extra })], GMAIL_COUNTS);
  assert.deepEqual(detailWords(permanent([{ reason: "permanent_forbidden", count: 3 }])), ["3 attachments could not be copied. Gmail does not let DataConnect copy them."]);
  assert.deepEqual(detailWords(permanent([{ reason: "not_found", count: 1 }])), ["1 attachment could not be copied. Gmail no longer has it."]);
  assert.deepEqual(detailWords(permanent([{ reason: "a_code_with_no_words", count: 2 }, { reason: null, count: 1 }])), ["3 attachments could not be copied."]);
  assert.deepEqual(detailWords(permanent([{ reason: "not_found", count: 2 }, { reason: "too_large", count: 1 }, { reason: null, count: 4 }])), [
    "2 attachments could not be copied. Gmail no longer has them.",
    "1 attachment could not be copied. It is too large to copy.",
    "4 attachments could not be copied.",
  ]);
  assert.deepEqual(detailWords(permanent([{ reason: null, count: 3 }], { permanent_items_is_floor: true })), [], "a bounded count with no exact count behind it is not said");
});

test("a kind with none of it held is the main line, lower-cased; an unknown held count makes no claim", () => {
  const value = finishedSource("Gmail", [gapEntry("attachments", "terminal_gap", { collected: 0, permanent_items: 3 })], { ...GMAIL_COUNTS, attachments: 0 });
  assert.equal(sourceAnswer(value, { now: NOW, streams: shippedStreams("gmail") }).sentence.text, "Not copied: your attachments. Last synced 2 hours ago.");
  const bodies = finishedSource("Gmail", [gapEntry("message_bodies", "terminal_gap", { collected: 0 })], { ...GMAIL_COUNTS, message_bodies: 0 });
  assert.equal(sourceAnswer(bodies, { now: NOW, streams: shippedStreams("gmail") }).sentence.text, "Not copied: the text of your emails. Last synced 2 hours ago.");
  const unknown = finishedSource("Gmail", [gapEntry("attachments", "terminal_gap", { collected: 0, permanent_items: 3 })], null);
  assert.equal(sourceAnswer(unknown, { now: NOW, streams: shippedStreams("gmail") }).sentence.text, "Last synced 2 hours ago.", "an unknown count is not an empty kind");
});

test("the share is missing out of held plus missing, from exact counts; a count that is only a floor says nothing", () => {
  const share = (missing: number, extra: Entry = {}, held = 11_400) => sourceAnswer(finishedSource("Gmail", [gapEntry("attachments", "retryable_gap", { pending_detail_gaps: missing, ...extra })], { ...GMAIL_COUNTS, attachments: held }), { now: NOW, streams: shippedStreams("gmail") }).sentence.text;
  assert.equal(share(228), "About 230 of your 11,628 attachments are not copied yet. Last synced 2 hours ago.");
  assert.equal(share(1_243), "About 1,200 of your 12,643 attachments are not copied yet. Last synced 2 hours ago.", "1,243 missing of 12,643");
  assert.equal(share(150), "150 of your 11,550 attachments are not copied yet. Last synced 2 hours ago.");
  assert.equal(share(1, {}, 99), "Last synced 2 hours ago.", "1 in 100 is not more than 1 in 100");
  assert.equal(share(2, {}, 98), "2 of your 100 attachments are not copied yet. Last synced 2 hours ago.", "the total includes what is missing");
  assert.equal(share(57), "Last synced 2 hours ago.");
  assert.equal(share(1_243, { pending_detail_gaps_is_floor: true }), "Last synced 2 hours ago.");
  assert.equal(share(0, { permanent_items: 300, permanent_items_is_floor: true }), "Last synced 2 hours ago.");
});

test("a sign-in the person can redo keeps the action line and the Needs you entry", () => {
  const value = finishedSource("Gmail", [gapEntry("attachments", "retryable_gap", { pending_detail_gaps: 2 })], GMAIL_COUNTS, {
    last_run: succeededRun({ status: "succeeded_with_gaps", known_gaps: [{ kind: "skip_result", stream: "attachments", reason: "session_expired" }] }),
  });
  const answer = sourceAnswer(value, { now: NOW, streams: shippedStreams("gmail") });
  assert.equal(answer.sentence.text, "Not copied: your attachments. Gmail asked for a new sign-in.");
  assert.equal(answer.action?.label, "Sign in again");
  assert.equal(answer.needsYou, true);
});

test("one USAA transaction that could not be copied goes to Details only, and the name keeps USAA", () => {
  const value = finishedSource("USAA", [gapEntry("transactions", "terminal_gap", { permanent_items: 1, permanent_reasons: [{ reason: "not_found", count: 1 }] })], { transactions: 4_800 });
  const answer = sourceAnswer(value, { now: NOW, streams: shippedStreams("usaa") });
  assert.equal(answer.sentence.text, "Last synced 2 hours ago.");
  assert.equal(answer.needsYou, false);
  assert.deepEqual(detailWords(value, "USAA", "usaa"), ["1 USAA transaction could not be copied. USAA no longer has it."]);
  const many = finishedSource("USAA", [gapEntry("transactions", "terminal_gap", { permanent_items: 4 })], { transactions: 4_800 });
  assert.deepEqual(detailWords(many, "USAA", "usaa"), ["4 USAA transactions could not be copied."]);
});

test("no gap fact makes no Details sentence", () => {
  assert.deepEqual(detailWords(finishedSource("Gmail", [gapEntry("messages", "complete")], GMAIL_COUNTS)), []);
});

test("Details dates use the source page’s date helper, with the year only when it is not this year", () => {
  const old = finishedSource("Gmail", [gapEntry("messages", "retryable_gap", { pending_detail_gaps: 1, waiting_items_complete: true, waiting_items: [wait("2025-09-05T08:00:00.000Z", false)] })], GMAIL_COUNTS);
  assert.deepEqual(detailWords(old), ["1 message was not copied on 5\u00a0Sept\u00a02025."]);
  const sept = finishedSource("Gmail", [gapEntry("messages", "retryable_gap", { pending_detail_gaps: 1, waiting_items_complete: true, waiting_items: [wait("2026-09-05T08:00:00.000Z", false)] })], GMAIL_COUNTS);
  assert.deepEqual(detailWords(sept), ["1 message was not copied on 5\u00a0Sept."]);
});

test("a count noun is the display helper’s singular, without Your and lower-cased", () => {
  const noun = (connector: string, name: string, count: number, service: string) => countNoun(name, count, { serviceName: service, streams: shippedStreams(connector) });
  assert.equal(noun("gmail", "messages", 1, "Gmail"), "message");
  assert.equal(noun("gmail", "attachments", 1, "Gmail"), "attachment");
  assert.equal(noun("gmail", "attachments", 3, "Gmail"), "attachments");
  assert.equal(noun("gmail", "message_bodies", 1, "Gmail"), "text of your email");
  assert.equal(noun("usaa", "transactions", 1, "USAA"), "USAA transaction");
  assert.equal(noun("usaa", "transactions", 2, "USAA"), "USAA transactions");
  assert.equal(noun("chase", "transactions", 1, "Chase"), "Chase transaction");
});

test("waiting items are grouped by what is known of each before any word is chosen", () => {
  const entry = (rows: ReturnType<typeof wait>[]) => finishedSource("Gmail", [gapEntry("messages", "retryable_gap", { pending_detail_gaps: rows.length, waiting_items_complete: true, waiting_items: rows })], { ...GMAIL_COUNTS, messages: 500_000 });
  // One of two old items was tried lately: only that one carries "still tries"; the other says since when, without the promise.
  assert.deepEqual(
    detailWords(entry([wait("2026-09-01T00:00:00.000Z", true, "2026-11-20T00:00:00.000Z"), wait("2026-09-02T00:00:00.000Z", true, "2026-10-01T00:00:00.000Z")])),
    ["1 message has not copied since 2\u00a0Sept.", "1 message has not copied since 1\u00a0Sept. DataConnect still tries now and then."]
  );
  // A try with no time, and a row with no evidence at all, are unknown: the neutral sentence, never "still being tried".
  assert.deepEqual(detailWords(entry([wait("2026-11-17T09:12:00.000Z", true, null), wait("2026-11-17T10:00:00.000Z", null)])), ["2 messages were not copied on 17\u00a0Nov."]);
  // An unreadable first-failure time is no day: no date is invented.
  assert.deepEqual(detailWords(entry([wait("not a time", null), wait("2026-11-17T10:00:00.000Z", false)])), ["2 messages were not copied."]);
  assert.ok(!detailWords(entry([wait("2026-11-10T00:00:00.000Z", true, null)])).some(sentence => /still being tried/.test(sentence)));
});

test("a kind said once on the main line is not repeated in Details, and is worded in Details when another status wins", () => {
  // Gmail: 30 attachments held, 1 waiting. The main line says "1 of your 31 attachments is not copied yet."
  const value = finishedSource("Gmail", [gapEntry("attachments", "retryable_gap", { pending_detail_gaps: 1, waiting_items_complete: true, waiting_items: [wait("2026-11-17T09:12:00.000Z", null)] })], { ...GMAIL_COUNTS, attachments: 30 });
  const main = sourceAnswer(value, { now: NOW, streams: shippedStreams("gmail") });
  assert.match(main.words, /^1 of your 31 attachments is not copied yet\./);
  assert.deepEqual(detailWords(value), ["1 attachment was not copied on 17\u00a0Nov."], "the date is new; the count is not said again as a count alone");
  const undated = finishedSource("Gmail", [gapEntry("attachments", "retryable_gap", { pending_detail_gaps: 1, waiting_items_complete: true, waiting_items: [wait("not a time", null)] })], { ...GMAIL_COUNTS, attachments: 30 });
  assert.match(sourceAnswer(undated, { now: NOW, streams: shippedStreams("gmail") }).words, /^1 of your 31 attachments is not copied yet\./);
  assert.deepEqual(detailWords(undated), [], "no reason, no date, no split: nothing new, so nothing repeated");
  // Another status won the main line, so it never said the count: Details carries it, with its date.
  assert.deepEqual(detailAt(value, "Gmail", "gmail", 0, NOW, new Set()), ["1 attachment was not copied on 17\u00a0Nov."]);
  // Said on the main line, one item lost for a reason: the reason is new, so Details keeps it.
  const lost = finishedSource("Gmail", [gapEntry("attachments", "terminal_gap", { permanent_items: 1, permanent_reasons: [{ reason: "not_found", count: 1 }] })], { ...GMAIL_COUNTS, attachments: 30 });
  assert.deepEqual(detailWords(lost), ["1 attachment could not be copied. Gmail no longer has it."]);
  // The split between waiting and lost is new too.
  const split = finishedSource("Gmail", [gapEntry("attachments", "retryable_gap", { pending_detail_gaps: 1, permanent_items: 1, permanent_reasons: [{ reason: null, count: 1 }], waiting_items_complete: true, waiting_items: [wait("2026-11-17T09:12:00.000Z", null)] })], { ...GMAIL_COUNTS, attachments: 30 });
  assert.equal(detailWords(split).length, 2);
});

test("a small backlog the person cannot act on never says more than when it last synced, whichever status path it takes", () => {
  const entries = [gapEntry("attachments", "retryable_gap", { pending_detail_gaps: 2, detail_gap_retry: "pending", waiting_items_complete: true, waiting_items: [wait("2026-11-17T09:12:00.000Z", null), wait("2026-11-17T09:13:00.000Z", null)] })];
  const retrying = { ...healthyState, resolver: "system_degraded" as const };
  const arming = { schedule: { enabled: true, effective_mode: "automatic", next_due_at: "2026-11-25T12:00:00.000Z" } as RefConnectorSummary["schedule"] };
  for (const label of ["Missing optional data", "Some records stuck", "Missing data"] as const) {
    const value = finishedSource("Gmail", entries, GMAIL_COUNTS, { rendered_verdict: verdict(label), owner_state: retrying, ...arming });
    const answer = sourceAnswer(value, { now: NOW, streams: shippedStreams("gmail") });
    assert.match(answer.words, /^Last synced /, label);
    assert.equal(answer.needsYou, false, label);
    assert.equal(answer.action, null, label);
  }
});

test("a receipt’s tally of one attempt is never a share’s denominator", () => {
  const value = finishedSource("Gmail", [gapEntry("attachments", "retryable_gap", { pending_detail_gaps: 1, collected: 30 })], null, {
    last_run: { ...succeededRun(), collection_facts: { streams: [{ stream: "attachments", collected: 30 }] } } as RefConnectorSummary["last_run"],
  });
  assert.equal(sourceAnswer(value, { now: NOW, streams: shippedStreams("gmail") }).words.includes("not copied yet"), false);
  assert.equal(sourceAnswer(value, { now: NOW, streams: shippedStreams("gmail") }).words.startsWith("Not copied"), false);
});


test("duplicate waiting evidence without a distinct coverage proof cannot overstate missing items", () => {
  const duplicate = wait("2026-11-17T09:12:00.000Z", true, "2026-11-20T09:12:00.000Z");
  for (const count of [1, 2]) {
    const value = finishedSource("Gmail", [gapEntry("messages", "retryable_gap", {
      pending_detail_gaps: count, waiting_items: [duplicate, duplicate],
    })], { ...GMAIL_COUNTS, messages: 500_000 });
    assert.deepEqual(detailWords(value), [count === 1 ? "1 message was not copied." : "2 messages were not copied."]);
  }
});

test("the Not copied list uses in-sentence phrases and the shared serial comma", () => {
  const kinds = ["attachments", "message_bodies", "messages"];
  const value = finishedSource("Gmail", kinds.map(kind => gapEntry(kind, "terminal_gap", { collected: 0, permanent_items: 1 })), {
    attachments: 0, message_bodies: 0, messages: 0,
  });
  assert.match(sourceAnswer(value, { now: NOW, streams: shippedStreams("gmail") }).sentence.text,
    /^Not copied: your attachments, the text of your emails, and your messages\./);
});

test("an early sign-in page failure sends USAA to Needs you without prompting to replace credentials", () => {
  const usaa = source({
    connector_id: "https://registry.pdpp.dev/connectors/usaa",
    connector_display_name: "USAA",
    last_run: {
      event_count: 1, failure_reason: "sign_in_page_unexpected",
      finished_at: SUCCESS, first_at: SUCCESS, last_at: SUCCESS,
      run_id: "run-fixture-usaa", started_at: SUCCESS, status: "failed", terminal_reason: "connector_reported_failed",
    },
  });
  const answer = sourceAnswer(usaa, { now: new Date(SUCCESS) });
  assert.equal(answer.needsYou, true);
  assert.equal(answer.words, "USAA needs you to get past a page.");
  assert.equal(answer.action, null);
});

// Every action that starts an ordinary manual sync follows the server's answer, not only "Sync now".
test("the server’s refusal removes the first-sync retry as well as Sync now, and an admitted or unknown answer keeps it", () => {
  const refused = { admitted: false as const, reason: "run_already_active", until: null };
  const unverified = source({ ...fixture(6) });
  assert.equal(sourceAnswer(unverified, { now: NOW }).action?.kind, "retry_first_sync", "no answer: the retry stays");
  assert.equal(sourceAnswer({ ...unverified, manual_start: { admitted: true } }, { now: NOW }).action?.kind, "retry_first_sync");
  const answer = sourceAnswer({ ...unverified, manual_start: refused }, { now: NOW });
  assert.equal(answer.action, null, "refused: no control that starts a sync");
  assert.equal(answer.needsYou, false, "with no control there is nothing for the person to press");
});

test("an ordinary sync refusal never hides a sign-in or key repair, which is not a sync", () => {
  const refused = { admitted: false as const, reason: "provider_pressure_cooldown", until: "2026-11-24T13:00:00Z" };
  const rejected = failedAfterSource(JELLYFIN_FAILURE);
  assert.equal(sourceStatusWords(rejected, { now: NOW }).action?.label, "Sign in again");
  const withRefusal = sourceStatusWords({ ...rejected, manual_start: refused }, { now: NOW });
  assert.equal(withRefusal.action?.label, "Sign in again", "the repair link stays while a sync is refused");
  assert.equal(withRefusal.action?.kind, "repair_sign_in");
  assert.equal(withRefusal.needsYou, true);
});

test("an unexplained failure promises the next check only while the shared rule says a retry is armed: a blocked back-off promises none", () => {
  const blocked = {
    ...(automaticSchedule as object),
    next_due_at: "2026-12-01T14:00:00Z",
    scheduler_backoff: { backoff_applied: true, consecutive_failures: 4, next_run_at: "2026-12-01T14:00:00Z", reason_class: "retry", recommended_health_state: "blocked" },
  } as RefConnectorSummary["schedule"];
  assert.match(sourceAnswer(unknownFailure(1, true), { now: NOW }).sentence.text, /will try again at the next check\./, "armed: promised");
  assert.doesNotMatch(sourceAnswer({ ...unknownFailure(1, true), schedule: blocked }, { now: NOW }).sentence.text, /try again at the next check/, "blocked: not promised");
});

test("a stopped sync that has lost its sync button to the server’s refusal ends on what the server said, and never on the stop alone", () => {
  const until = new Date(NOW.getTime() + 20 * 60_000).toISOString();
  const refusals: Array<[string, RefConnectorSummary["manual_start"], RegExp]> = [
    ["a cooldown with a time", { admitted: false, reason: "provider_pressure_cooldown", until }, /DataConnect can sync it again in 20 minutes\.$/],
    ["a cooldown with no time", { admitted: false, reason: "provider_pressure_cooldown", until: null }, /DataConnect can’t start a sync yet\.$/],
    ["a run already going", { admitted: false, reason: "run_already_active", until: null }, /A sync is already running\.$/],
  ];
  const stops: Array<[string, unknown]> = [
    ["a service that was not available", { code: "upstream_unavailable", message: "503", origin: null, retryable: true }],
    ["a reason nobody has words for", null],
  ];
  for (const [stop, error] of stops) {
    for (const [label, manual_start, tail] of refusals) {
      const answer = sourceAnswer({ ...failedAfterSource(error), manual_start }, { now: NOW });
      assert.equal(answer.action, null, `${stop}, ${label}: no sync button while refused`);
      assert.match(answer.sentence.text, tail, `${stop}, ${label}`);
      assert.equal(answer.words, answer.sentence.text, `${stop}, ${label}: the row and the page say the same`);
    }
    // Admitted or unknown: the button is the next step, and the refusal has nothing to add.
    for (const manual_start of [undefined, { admitted: true as const }]) {
      const answer = sourceAnswer({ ...failedAfterSource(error), manual_start }, { now: NOW });
      assert.ok(answer.action, `${stop}: a button follows`);
      assert.doesNotMatch(answer.sentence.text, /can sync it again|can’t start a sync yet|already running/);
    }
  }
  // A retry that is coming is the next step: the promise is said, and the refusal is not added beside it.
  const armed = sourceAnswer({ ...unknownFailure(1, true), manual_start: { admitted: false, reason: "provider_pressure_cooldown", until } }, { now: NOW });
  assert.match(armed.sentence.text, /will try again at the next check\./);
  assert.doesNotMatch(armed.sentence.text, /can sync it again/);
  // Reasons the page has no plain words for add nothing.
  const other = sourceAnswer({ ...failedAfterSource({ code: "upstream_unavailable", message: "503", origin: null, retryable: true }), manual_start: { admitted: false, reason: "connector_not_installed", until: null } }, { now: NOW });
  assert.doesNotMatch(other.sentence.text, /can sync it again|already running|can’t start/);
});

// Risk: a coming time ("Next sync in 4 hours", "will try again in 20 minutes") was worded in en-US whatever language the page was asked in.
test("coming times are worded in the page’s language, and a past one in the viewer’s own day", () => {
  const scheduleOf = fixture(12).schedule;
  assert.ok(scheduleOf);
  const schedulerBackoff = scheduleOf.scheduler_backoff;
  assert.ok(schedulerBackoff);
  const inFourHours = new Date(NOW.getTime() + 4 * 60 * 60 * 1000).toISOString();
  const inTwentyMinutes = new Date(NOW.getTime() + 20 * 60 * 1000).toISOString();
  const refreshing = source({ ...fixture(17), schedule: { ...scheduleOf, ineligibility_reason: null, scheduler_backoff: null, next_due_at: inFourHours } });
  assert.match(sourceStateSentence(refreshing, { now: NOW, name: "Example source" }).text, /Next sync in 4 hours/);
  assert.match(sourceStateSentence(refreshing, { now: NOW, name: "Example source", language: "de-DE" }).text, /Next sync in 4 Stunden/);
  const retrying = source({ ...fixture(12), schedule: { ...scheduleOf, scheduler_backoff: { ...schedulerBackoff, next_run_at: inTwentyMinutes } } });
  assert.equal(sourceStateSentence(retrying, { now: NOW, name: "Example source", language: "de-DE" }).text, "The last sync did not finish. DataConnect will try again on its own in 20 Minuten.");
  // A last sync more than a week old reads as the viewer's own day: 03:00Z on Nov 30 is still Nov 29 in Los Angeles.
  const oldSync = source({ ...fixture(17), connection_health: health({ last_success_at: "2026-11-30T03:00:00.000Z" }) });
  const later = new Date("2026-12-08T20:00:00Z");
  assert.match(sourceStatusWords(oldSync, { now: later, language: "en-US", zone: "America/Los_Angeles" }).words, /Nov\u00a029/);
  assert.match(sourceStatusWords(oldSync, { now: later, language: "en-US", zone: 0 }).words, /Nov\u00a030/);
});

// Risk: an omitted permission read as "allowed", so a page that forgot to pass it offered Update to anyone (Dot, #1458).
test("a stop only an update fixes offers Update only when the page says the person may update", () => {
  for (const [hint, head] of UPDATE_STOPS) {
    const admin = sourceAnswer(stoppedWithHint(hint), { ...HINT_OPTIONS, updateReady: true, viewerCanUpdateConnectors: true });
    assert.equal(admin.action?.label, "Update", hint);
    assert.equal(admin.needsYou, true, hint);
    for (const viewerCanUpdateConnectors of [false, undefined]) {
      const answer = sourceAnswer(stoppedWithHint(hint), { ...HINT_OPTIONS, updateReady: true, ...(viewerCanUpdateConnectors === undefined ? {} : { viewerCanUpdateConnectors }) });
      assert.equal(answer.action, null, `${hint}: ${String(viewerCanUpdateConnectors)}`);
      assert.equal(answer.needsYou, false, hint);
      assert.equal(answer.sentence.text, `${head} ${ASK_TO_UPDATE}`, hint);
    }
  }
});

test("each problem with no step of its own says what happened and asks for the last sync to be shown", () => {
  const cases: Array<[Parameters<typeof verdict>[0], string]> = [
    ["Missing data", "Some records weren’t copied"],
    ["Can’t collect", "DataConnect can’t copy from Northwind right now"],
    ["Some records stuck", "Some records couldn’t be saved yet"],
  ];
  for (const [label, words] of cases) {
    const value = source({ owner_state: null as never, rendered_verdict: verdict(label), connection_health: health({ last_success_at: null }), last_successful_run: null, last_run: { run_id: "run-1", status: "succeeded" } as never });
    const answer = sourceStatusWords(value, { now: NOW, serviceName: "Northwind" });
    assert.deepEqual([answer.words, answer.seeLastSync, answer.needsYou], [words, true, false], label);
    // With no sync at all there is nothing to explain: it says so, with the ordinary first step.
    // "Can’t collect" says more than "not synced yet", so it keeps its words and gains only the step.
    const never = sourceAnswer({ ...value, last_run: null, manual_start: { admitted: true } }, { now: NOW, serviceName: "Northwind" });
    const cannot = label === "Can’t collect";
    assert.deepEqual([never.words, never.problem, never.action?.label], [cannot ? words : "Not synced yet", cannot, "Sync now"], label);
  }
});

// A switched-off schedule says how often a source syncs, never how it is doing.
function handSynced(run: Record<string, unknown>, verdictFor: RefRenderedVerdict = verdict("Healthy"), status = "active"): RefConnectorSummary {
  const schedule = fixture(12).schedule!;
  return source({
    status: status as never,
    schedule: { ...schedule, enabled: false, scheduler_backoff: null },
    manual_start: { admitted: true },
    owner_state: { ...healthyState, owner_of_state: "owner", resolver: "owner_paused" },
    last_run: { ...(failedAfterSource({ code: "some_new_source_code", retryable: false }).last_run as object), ...run } as never,
    rendered_verdict: { ...verdictFor, required_actions: [requiredAction({ kind: "reattach_schedule", cta: "Resume schedule", surface: { kind: "schedule" } })] },
  });
}

test("a source the person paused stays under Paused, whatever its newest sync did", () => {
  assert.equal(sourceAnswer(handSynced({}, verdict("Healthy"), "paused"), { now: NOW }).row, 10);
});

test("a source synced by hand reports a failed sync like any other source", () => {
  const byHand = handSynced({});
  const ordinary = { ...byHand, owner_state: { ...healthyState }, rendered_verdict: verdict("Healthy") };
  const answer = sourceAnswer(byHand, { now: NOW });
  assert.equal(answer.problem, true);
  assert.deepEqual(answer, sourceAnswer(ordinary, { now: NOW }));
});

test("a source synced by hand with records missing says so, and reads calm only when nothing is missing", () => {
  const finished = { status: "succeeded", connector_error: null, failure_reason: null, terminal_reason: null };
  const missing = sourceAnswer(handSynced(finished, verdict("Some records stuck")), { now: NOW });
  assert.deepEqual([missing.row, missing.problem], [15, true]);
  const calm = sourceAnswer(handSynced(finished), { now: NOW });
  assert.deepEqual([calm.row, calm.problem, calm.words], [20, false, "Only when you choose Sync now · last synced 2 hours ago"]);
});

test("a switched-off schedule is not the step a half-set-up source asks for", () => {
  const value = source({ terminal_setup_disposition: "unverified_missing_counts", manual_start: { admitted: true },
    rendered_verdict: verdict("Healthy", [requiredAction({ kind: "reattach_schedule", cta: "Resume schedule", surface: { kind: "schedule" } })]) });
  assert.equal(sourceStatusWords(value, { now: NOW }).action?.label, "Try again");
});

test("a limit at the service: with a sync coming there is no retry to press, with none the line says to wait", () => {
  const rateLimited = { code: "rate_limited", message: "x", origin: null, retryable: true };
  const failed = (next: string | null) => sourceStatusWords(source({ connector_display_name: "Steam", last_run: failedRun(rateLimited),
    schedule: Object.assign({}, automaticSchedule, { next_due_at: next }) }), { now: NOW });
  const coming = failed(new Date(NOW.getTime() + 60 * 60 * 1000).toISOString());
  assert.equal(coming.words, "Steam asked DataConnect to slow down. DataConnect will try again on its own.");
  assert.equal(coming.action, null);
  const waiting = failed(null);
  assert.equal(waiting.words, "Steam asked DataConnect to slow down. Wait a while, then try again.");
  assert.equal(waiting.action?.label, "Try again");
});

test("an ordinary blocked schedule describes daily and weekly checks without promising a successful sync", () => {
  const base = unknownFailure(7, true);
  const schedule = {
    ...base.schedule!,
    enabled: true,
    effective_mode: "automatic" as const,
    human_attention_needed: false,
    ineligibility_reason: null,
    active_run_id: null,
    scheduler_backoff: {
      backoff_applied: true, consecutive_failures: 7, reason_class: "retry",
      next_run_at: "2026-11-25T12:00:00Z", recommended_health_state: "blocked" as const,
      daily_slot: { state: "waiting" as const, interval_seconds: 86400, slots_started: 2 },
    },
  };
  const waiting = sourceAnswer({ ...base, schedule }, { now: NOW });
  assert.match(waiting.sentence.text, /will try once a day/);
  assert.equal(waiting.action?.label, "Sync now");
  assert.equal(waiting.problem, true);
  const busy = sourceAnswer({ ...base, schedule, manual_start: { admitted: false, reason: "run_already_active", until: null } }, { now: NOW });
  assert.equal(busy.action, null, "ordinary daily copy cannot override the existing manual-start admission");
  const slower = sourceAnswer({ ...base, schedule: { ...schedule, scheduler_backoff: { ...schedule.scheduler_backoff,
    daily_slot: { ...schedule.scheduler_backoff.daily_slot, interval_seconds: 691200 } } } }, { now: NOW });
  assert.match(slower.sentence.text, /usual schedule/);
  assert.doesNotMatch(slower.sentence.text, /once a day/);
  const weekly = sourceAnswer({ ...base, schedule: { ...schedule, scheduler_backoff: { ...schedule.scheduler_backoff,
    daily_slot: { ...schedule.scheduler_backoff.daily_slot, interval_seconds: 604800, slots_started: 7 } } } }, { now: NOW });
  assert.match(weekly.sentence.text, /will try once a week/);
  assert.equal(weekly.action?.label, "Sync now");
  const exhausted = sourceAnswer({ ...base, schedule: { ...schedule, scheduler_backoff: { ...schedule.scheduler_backoff, next_run_at: null,
    daily_slot: { ...schedule.scheduler_backoff.daily_slot, state: "exhausted", slots_started: 7 } } } }, { now: NOW });
  assert.match(exhausted.sentence.text, /Syncs have stopped until you start one/);
  assert.equal(exhausted.action?.label, "Sync now");
  const switchedOff = sourceAnswer({ ...base, schedule: { ...schedule, enabled: false } }, { now: NOW });
  assert.doesNotMatch(switchedOff.sentence.text, /once a day/);
});

test("saved progress refusal says what happens and what helps, even when no records are waiting", () => {
  const value = source({
    source_kind: "local_device",
    owner_state: { ...healthyState, resolver: "needs_owner" },
    rendered_verdict: verdict("Can’t collect", [requiredAction({
      kind: "add_info", surface: { kind: "local_device" },
      remediation: {
        kind: "local_collector_recovery", cause: "saved_place_refused",
        label: "Update DataConnect on the computer that holds this data",
        summary: "DataConnect cannot save how far it has read, so every run reads the same part again and may not reach the rest. The server, or a proxy in front of it, refused a message that was too large.",
        target: { kind: "local_device", identity_source: "source_instance_bindings" },
        commands: [{ kind: "local_collector_run", command_template: "collector run", label: "Run DataConnect on that computer" }],
      },
    })]),
    local_device_progress: { device_name: "Den PC", records_pending: 0 } as RefConnectorSummary["local_device_progress"],
  });
  const answer = sourceAnswer(value, { now: NOW });
  assert.match(answer.sentence.text, /reads the same part again.*proxy.*too large/i);
  assert.match(answer.sentence.text, /Update DataConnect on Den PC.*50 MB/);
  assert.equal(answer.action?.label, "What to do");
});

test("the row for stuck uploads carries the step the server names", () => {
  const step = requiredAction({ audience: "owner", cta: "Upload records stuck on your computer", kind: "add_info", surface: { kind: "local_device" } } as never);
  const stuck = source({ ...fixture(15), rendered_verdict: verdict("Some records stuck", [step]) });
  assert.deepEqual(sourceStatusWords(stuck, { now: NOW }).action, { kind: "server_cta", label: "What to do", filled: true });
});

test("a source that waits for its next try says when", () => {
  const next = new Date(NOW.getTime() + 20 * 60 * 1000).toISOString();
  const waiting = source({ ...fixture(20), connection_health: health({ state: "cooling_off", next_attempt_at: next } as never) });
  const answer = sourceAnswer(waiting, { now: NOW });
  assert.match(answer.words, / · tries again in 20 minutes$/);
  assert.match(answer.sentence.text, / DataConnect will try again on its own in 20 minutes\.$/);

  const failing = source({ ...fixture(12), schedule: Object.assign({}, automaticSchedule, { scheduler_backoff: { backoff_applied: true, consecutive_failures: 2, next_run_at: next, reason_class: "retry", recommended_health_state: "cooling_off" } }) as never });
  assert.match(sourceStatusWords(failing, { now: NOW }).words, /^Trying again on its own in 20 minutes/);
});
