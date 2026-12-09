// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RUNTIME_FAILURE_REASONS } from "../../../../../../reference-implementation/runtime/classify-runtime-failure.ts";
import { syncDaySentence } from "../syncs/daily-syncs-view.tsx";
import { SyncDayRows } from "../syncs/day/sync-day-view.tsx";
import { HistoryRuns } from "../syncs/history-runs.tsx";
import type { HistorySource } from "../history/source-names.ts";
import { buildSourcesDemoSummaries } from "../sources/sources-demo-data.ts";
import type { RefConnectorSummary, SyncDay, SyncEntry } from "./ref-client.ts";
import { sourceAnswer, sourceStatusWords, syncingSentence, WAITING_FOR_SAVE } from "./source-status-words.ts";
import { keptSentence, recordCount, resolveSyncCause, retryPendingForRun } from "./sync-cause.ts";

// The brand icon in a row needs React in scope, as in the other rendered history tests.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const BUSY = "ingest_endpoint_saturated";
const STOPPED = "This sync stopped because DataConnect was busy saving other data.";
const PAUSED = "This sync paused because DataConnect was busy saving other data.";
const ON_ITS_OWN = "DataConnect will try again on its own.";

function busySource(trigger: string | undefined, accepted: number | undefined, armed = true): RefConnectorSummary {
  const base = buildSourcesDemoSummaries("mixed")[0]!;
  return {
    ...base,
    display_name: "Northwind",
    connector_display_name: "Northwind",
    last_run: {
      ...base.last_run!,
      failure_reason: BUSY,
      status: "failed",
      ...(accepted === undefined ? {} : { records_accepted: accepted }),
      ...(trigger === undefined ? {} : { trigger_kind: trigger }),
    },
    owner_state: { ...base.owner_state!, resolver: "system_degraded" as const },
    schedule: { ...base.schedule!, enabled: armed },
  };
}
const words = (source: RefConnectorSummary) => sourceStatusWords(source, { now: new Date("2026-06-13T00:00:00Z") });

test("a sync that stopped because DataConnect was busy says it paused and will try again, with no count and no button", () => {
  for (const accepted of [1200, 1, 0, undefined]) {
    const answer = words(busySource("scheduled", accepted));
    assert.equal(answer.words, `${PAUSED} ${ON_ITS_OWN}`, String(accepted));
    assert.equal(answer.action, null, String(accepted));
  }
  assert.equal(words(busySource("retry", undefined)).words, `${PAUSED} ${ON_ITS_OWN}`);
});

test("a sync the person started is resumed by the schedule too: no button, the same promise", () => {
  for (const accepted of [1200, 0, undefined]) {
    const answer = words(busySource("manual", accepted));
    assert.equal(answer.words, `${PAUSED} ${ON_ITS_OWN}`, String(accepted));
    assert.equal(answer.action, null, String(accepted));
  }
  assert.equal(words(busySource(undefined, undefined)).action, null, "a run with no recorded trigger is resumed as well");
});

test("with no armed schedule nothing resumes the sync, so it says stopped and offers Sync again", () => {
  for (const trigger of ["scheduled", "manual"]) {
    const stopped = words(busySource(trigger, 40, false));
    assert.equal(stopped.words, STOPPED);
    assert.equal(stopped.action?.label, "Sync again");
    assert.equal(stopped.action?.kind, "sync_now");
  }
});

test("a count of what the sync saved is never printed beside the page's own list total", () => {
  for (const source of [busySource("scheduled", 6535), busySource("manual", 6535), busySource("manual", 6535, false)]) {
    assert.doesNotMatch(words(source).words, /\d|at least/i);
  }
});

test("a schedule with no next run ahead of it promises no retry and keeps the button", () => {
  const source = busySource("scheduled", 40);
  const withNext = (next_due_at: string | null | undefined) => ({
    ...source,
    schedule: { ...source.schedule!, next_due_at: next_due_at as string, scheduler_backoff: null },
  });
  assert.match(words(withNext("2026-06-14T08:00:00Z")).words, new RegExp(ON_ITS_OWN));
  for (const next of [undefined, null, "2026-06-12T08:00:00Z", "not a time"]) {
    const answer = words(withNext(next));
    assert.equal(answer.words, STOPPED, String(next));
    assert.equal(answer.action?.label, "Sync again", String(next));
  }
});

test("a sync that is waiting for DataConnect to finish saving says it carries on by itself and shows no button", () => {
  const base = busySource("manual", undefined);
  const waiting: RefConnectorSummary = {
    ...base,
    last_run: { ...base.last_run!, failure_reason: null, status: "in_progress", waiting_for_save: { since: "2026-06-12T23:50:00Z" } },
  };
  const answer = words(waiting);
  assert.equal(answer.words, "Waiting for DataConnect to finish saving. This sync carries on by itself.");
  assert.equal(answer.action, null);
  assert.doesNotMatch(answer.words, /Sync again|stopped|busy/);
  // A running sync that is not waiting keeps its own words.
  const running = words({ ...waiting, last_run: { ...waiting.last_run!, waiting_for_save: undefined } });
  assert.match(running.words, /^Syncing now/);
});

test("a scheduled sync that has backed off after three failures still reads as paused while a check is armed", () => {
  const source = busySource("scheduled", 0);
  const backedOff = {
    ...source,
    schedule: {
      ...source.schedule!,
      scheduler_backoff: {
        backoff_applied: true,
        consecutive_failures: 3,
        effective_interval_ms: 86_400_000,
        next_run_at: "2026-06-14T08:00:00Z",
        reason_class: "failure:ingest_endpoint_saturated",
        recommended_health_state: "cooling_off" as const,
      },
    },
  };
  assert.equal(words(backedOff).words, `${PAUSED} ${ON_ITS_OWN}`);
});

test("the busy words name no update, no code and no other person", () => {
  for (const source of [
    busySource("scheduled", 5),
    busySource("manual", 5),
    busySource("manual", 0),
    busySource(undefined, undefined),
  ]) {
    const text = words(source).words;
    assert.doesNotMatch(text, /update|ingest_endpoint_saturated|saturated|checking/i);
  }
  const cause = resolveSyncCause({ reason: BUSY }, "Northwind");
  assert.equal(cause.sentence, STOPPED);
  assert.equal(cause.known, true);
  assert.ok(cause.stop, "the busy code has its own worded entry");
});

test("the recent-syncs list says Paused for a retry that is armed and Stopped otherwise, never the code", () => {
  const entry = (trigger: string | null, id: string): SyncEntry => ({
    at: "2026-06-12T08:00:00Z",
    started_at: "2026-06-12T08:00:00Z",
    completed_at: "2026-06-12T08:01:00Z",
    connection_id: "cin_busy",
    connector_id: "gmail",
    cause: BUSY,
    evidence: { connector_error: null, error: null, reason: BUSY },
    history_id: id,
    id,
    outcome: "failed",
    records: 12,
    trigger,
  });
  // Every row below is the source's newest run unless a test says otherwise.
  const armed: HistorySource = { connector: "gmail", id: "cin_busy", lastRunId: "run_a", name: "Northwind", retryArmed: true };
  const html = (rows: SyncEntry[], sources: HistorySource[]) =>
    renderToStaticMarkup(createElement(HistoryRuns, { language: "en-US", offset: 0, rows, sources }));
  const scheduled = html([entry("scheduled", "run_a")], [armed]);
  assert.match(scheduled, /Paused: DataConnect was busy\./);
  // A busy stop is resumed by the scheduler whoever started it, so a sync the person started reads the same.
  const byPerson = html([entry("manual", "run_a")], [armed]);
  assert.match(byPerson, /Paused: DataConnect was busy\./);
  assert.match(
    html([entry("scheduled", "run_a")], [{ ...armed, retryArmed: false }]),
    /Stopped: DataConnect was busy\./
  );
  assert.match(html([entry(null, "run_a")], [armed]), /Paused: DataConnect was busy\./);
  // An older run never promises a retry because a schedule is armed today: only the source's newest run can.
  assert.match(html([entry("scheduled", "run_old")], [armed]), /Stopped: DataConnect was busy\./);
  for (const markup of [scheduled, byPerson])
    assert.doesNotMatch(markup, /ingest_endpoint_saturated|storage/);
  const busy = resolveSyncCause({ reason: BUSY }, "Northwind").stop!;
  assert.equal(busy.list(true), "Paused: DataConnect was busy.");
  assert.equal(busy.list(false), "Stopped: DataConnect was busy.");
});

test("an old failed row stays Stopped when a newer sync succeeded and a schedule is armed today", () => {
  const row = (id: string, outcome: "failed" | "finished"): SyncEntry => ({
    at: "2026-06-12T08:00:00Z",
    started_at: "2026-06-12T08:00:00Z",
    completed_at: "2026-06-12T08:01:00Z",
    connection_id: "cin_busy",
    connector_id: "gmail",
    cause: outcome === "failed" ? BUSY : null,
    evidence: outcome === "failed" ? { connector_error: null, error: null, reason: BUSY } : undefined,
    history_id: id,
    id,
    outcome,
    records: 12,
    trigger: "scheduled",
  });
  // The source's newest run is the successful one; the schedule is armed now.
  const source: HistorySource = { connector: "gmail", id: "cin_busy", lastRunId: "run_new", name: "Northwind", retryArmed: true };
  const rows = [row("run_new", "finished"), row("run_old", "failed")];
  const list = renderToStaticMarkup(createElement(HistoryRuns, { language: "en-US", offset: 0, rows, sources: [source] }));
  assert.match(list, /Stopped: DataConnect was busy\./);
  assert.doesNotMatch(list, /Paused/);
  const day = renderToStaticMarkup(
    createElement(SyncDayRows, { day: "2026-06-12", name: "Northwind", offset: 0, rows, sources: [source] })
  );
  assert.match(day, /This sync stopped because DataConnect was busy/);
  assert.doesNotMatch(day, /try again on its own|paused/i);
});

test("a day row that stopped because DataConnect could not save names the limit in effect, and its spent tries", () => {
  const stalled = "ingest_storage_stalled";
  const rows: SyncEntry[] = [{
    at: "2026-06-12T08:00:00Z",
    started_at: "2026-06-12T08:00:00Z",
    completed_at: "2026-06-12T08:01:00Z",
    connection_id: "cin_busy",
    connector_id: "gmail",
    cause: stalled,
    evidence: { connector_error: null, error: null, reason: stalled },
    history_id: "run_new",
    id: "run_new",
    outcome: "failed",
    records: 0,
    trigger: "manual",
  }];
  const sourceWith = (extra: Partial<HistorySource>): HistorySource => ({ connector: "gmail", id: "cin_busy", lastRunId: "run_new", name: "Northwind", retryArmed: true, ...extra });
  const day = (source: HistorySource) => renderToStaticMarkup(createElement(SyncDayRows, { day: "2026-06-12", name: "Northwind", offset: 0, rows, sources: [source] }));
  assert.match(day(sourceWith({ savingLimitMs: 600_000, savingResumeTries: 0 })), /could not save for 10 minutes\./);
  assert.match(day(sourceWith({ savingResumeTries: 0 })), /could not save for 20 minutes\./, "no limit sent: the default");
  assert.doesNotMatch(day(sourceWith({ savingResumeTries: 3 })), /try again on its own/);
  assert.match(day(sourceWith({ savingResumeTries: 3 })), /tried again 3 times/);
  assert.match(day(sourceWith({ savingResumeTries: 1 })), /try again on its own/);
});

test("a day row says Paused or Stopped from the newest sync's trigger", () => {
  const day = (trigger: string): SyncDay => ({
    cause: BUSY,
    connection_id: "cin_busy",
    connector_id: "gmail",
    could_not_start: 0,
    day: "2026-06-12",
    evidence: { connector_error: null, error: null, reason: BUSY },
    failed: 1,
    finished: 0,
    interrupted: 0,
    last_at: "2026-06-12T08:01:00Z",
    last_outcome: "failed",
    last_trigger: trigger,
    manual: trigger === "manual" ? 1 : 0,
    ran: 1,
    records: 0,
    stopped: 0,
  });
  // The caller says whether this day's newest run has a retry pending (`retryPendingForRun`).
  assert.equal(syncDaySentence(day("scheduled"), "Northwind", [], true), "Paused: DataConnect was busy.");
  assert.equal(syncDaySentence(day("scheduled"), "Northwind", [], false), "Stopped: DataConnect was busy.");
  assert.equal(syncDaySentence(day("manual"), "Northwind", [], true), "Paused: DataConnect was busy.");
});

test("a row promises a retry only when it is the source's newest run, the schedule started it, and the schedule is armed", () => {
  const source = { lastRunId: "run_new", retryArmed: true };
  assert.equal(retryPendingForRun(source, "run_new", "scheduled"), true);
  assert.equal(retryPendingForRun(source, "run_new", "retry"), true);
  assert.equal(retryPendingForRun(source, "run_new", "manual"), false);
  assert.equal(retryPendingForRun(source, "run_new", "webhook"), false);
  assert.equal(retryPendingForRun(source, "run_new", null), false);
  assert.equal(retryPendingForRun(source, "run_new", undefined), false);
  assert.equal(retryPendingForRun(source, "run_old", "scheduled"), false);
  assert.equal(retryPendingForRun(source, null, "scheduled"), false);
  assert.equal(retryPendingForRun({ ...source, retryArmed: false }, "run_new", "scheduled"), false);
  assert.equal(retryPendingForRun({ retryArmed: true }, "run_new", "scheduled"), false);
  assert.equal(retryPendingForRun(undefined, "run_new", "scheduled"), false);
  // A busy stop is the one cause the scheduler resumes whoever started it; it still needs the newest run and an armed schedule.
  const busy = resolveSyncCause({ reason: BUSY }, "Northwind").stop!;
  const other = resolveSyncCause({ reason: "controller_terminated_before_run_finished" }, "Northwind").stop!;
  for (const trigger of ["manual", "webhook", null, undefined]) assert.equal(retryPendingForRun(source, "run_new", trigger, busy), true, String(trigger));
  assert.equal(retryPendingForRun(source, "run_new", "manual", other), false);
  assert.equal(retryPendingForRun(source, "run_old", "manual", busy), false);
  assert.equal(retryPendingForRun({ ...source, retryArmed: false }, "run_new", "manual", busy), false);
});

test("a stored record count is a non-negative safe integer or nothing", () => {
  for (const good of [0, 1, 1200, Number.MAX_SAFE_INTEGER]) assert.equal(recordCount(good), good);
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "12", null, undefined, {}]) {
    assert.equal(recordCount(bad), null, String(bad));
  }
  assert.equal(keptSentence(-5), null);
  assert.equal(keptSentence(2.5), null);
  assert.equal(keptSentence(3), "Copied at least 3 records.");
});

// Failure codes the runtime and the scheduler can write. Every one needs an entry in the sync-cause table, so a
// failed sync gets words and not "DataConnect doesn't know why".
//
// Not a run failure at all: the code scan reads every code the runtime writes, and these never end a sync.
const NOT_A_RUN_FAILURE = {
  quarantined: "per-item event, never ends a sync",
} as const satisfies Record<string, string>;

const RUNTIME_DIR = join(import.meta.dirname, "../../../../../../reference-implementation/runtime");
function sources(directory: string, found: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) sources(path, found);
    else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) found.push(path);
  }
  return found;
}
function writtenFailureCodes(): Set<string> {
  const codes = new Set<string>();
  for (const file of sources(RUNTIME_DIR)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(
      /(?:failure_reason|failureReason|terminal_reason|terminalReason)\??\s*[:=]\s*"([a-z][a-z0-9_]+)"/g
    ))
      codes.add(match[1]!);
    for (const match of text.matchAll(/_FAILURE_REASON\s*=\s*"([a-z][a-z0-9_]+)"/g)) codes.add(match[1]!);
  }
  // Codes the runtime's classifier can return, from the list it exports, not from patterns that can miss a form of write.
  for (const code of RUNTIME_FAILURE_REASONS) codes.add(code);
  const types = readFileSync(join(RUNTIME_DIR, "scheduler-domain-types.ts"), "utf8");
  for (const union of types.matchAll(/type Terminal\w+Reason =([^;]+);/g))
    for (const member of union[1]!.matchAll(/"([a-z_]+)"/g)) codes.add(member[1]!);
  return codes;
}

test("every failure code the runtime writes has words in the sync-cause table, or waits on a named row", () => {
  const codes = writtenFailureCodes();
  // The runtime no longer records the busy code (it never ends a sync now); old history rows still carry it, and the table keeps its words.
  assert.ok(codes.has("ingest_retries_exhausted") && codes.has("ingest_storage_stalled"), "the scan finds the saving codes, so it is reading the right files");
  assert.ok(codes.size > 10);
  const wordless = (code: string) => !resolveSyncCause({ reason: code }, "Northwind").known;
  const unworded = [...codes].filter(
    (code) => wordless(code) && !(code in NOT_A_RUN_FAILURE)
  );
  assert.deepEqual(unworded, [], "add an entry for each new failure code in lib/sync-cause.ts");
  const stale = Object.keys(NOT_A_RUN_FAILURE).filter((code) => !codes.has(code));
  assert.deepEqual(stale, [], "drop codes from the list once they stop being written");
  // Words, or out of the scan with a reason, never both: a code in the scan list has no entry because it is not a failure.
  for (const code of Object.keys(NOT_A_RUN_FAILURE)) assert.ok(wordless(code), `${code} is not a sync failure and must not render as one`);
});

// The source page and the sync page tell one running sync in one sentence, from the same instant, language and zone.
test("one running sync reads the same on the source page and on the sync page, and keeps the waiting-for-save sentence", () => {
  const base = busySource("manual", undefined);
  const startedAt = "2026-06-12T23:57:00Z";
  const running: RefConnectorSummary = { ...base, last_run: { ...base.last_run!, failure_reason: null, started_at: startedAt, status: "in_progress" } };
  const now = new Date("2026-06-13T00:00:00Z");
  assert.equal(sourceAnswer(running, { language: "en-US", now, zone: 0 }).sentence.text, "Syncing now. Started 3 minutes ago.");
  for (const [language, zone] of [["en-US", 0], ["en-US", 330], ["fr-FR", 0], ["de-DE", -300]] as const) {
    const options = { language, now, zone };
    assert.equal(sourceAnswer(running, options).sentence.text, syncingSentence(startedAt, options), `${language} ${zone}`);
  }
  const waiting: RefConnectorSummary = { ...running, last_run: { ...running.last_run!, waiting_for_save: { since: "2026-06-12T23:58:00Z" } } };
  assert.equal(sourceAnswer(waiting, { language: "en-US", now, zone: 0 }).sentence.text, WAITING_FOR_SAVE);
  assert.equal(syncingSentence(startedAt, { language: "en-US", now, zone: 0 }, true), WAITING_FOR_SAVE);
  assert.equal(sourceAnswer(waiting, { language: "en-US", now, zone: 0 }).tone, "accent");
});
