// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { syncDaySentence } from "../syncs/daily-syncs-view.tsx";
import { SyncDayRows } from "../syncs/day/sync-day-view.tsx";
import { HistoryRuns } from "../syncs/history-runs.tsx";
import type { HistorySource } from "../history/source-names.ts";
import { buildSourcesDemoSummaries } from "../sources/sources-demo-data.ts";
import type { RefConnectorSummary, SyncDay, SyncEntry } from "./ref-client.ts";
import { sourceAnswer, sourceStatusWords } from "./source-status-words.ts";
import { updateMayFixLastSync } from "./source-update-offer.ts";
import { resolveSyncCause, startedByHandWords } from "./sync-cause.ts";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const ON_ITS_OWN = "DataConnect will try again on its own.";
const NOW = { now: new Date("2026-06-13T00:00:00Z") };

type RunStatus = "failed" | "cancelled" | "abandoned";
interface Ended {
  code: string;
  status: RunStatus;
  trigger?: string;
  accepted?: number;
  armed?: boolean;
  connectorError?: unknown;
  /** Which automatic try the newest run was (the server's `saving_resume_tries`): 0 for a run no try started. */
  tries?: number;
  /** How long a save may stall before a sync stops, in effect on the server (ms). */
  limitMs?: number;
  /** The server's `saving_chain_spent`: the newest run ended a chain of saving stops. */
  chainSpent?: boolean;
}

function endedSource({ code, status, trigger, accepted, armed = true, connectorError, tries, limitMs, chainSpent }: Ended): RefConnectorSummary {
  const base = buildSourcesDemoSummaries("mixed")[0]!;
  return {
    ...base,
    display_name: "Northwind",
    connector_display_name: "Northwind",
    last_run: {
      ...base.last_run!,
      failure_reason: status === "failed" ? code : null,
      terminal_reason: code,
      status,
      ...(accepted === undefined ? {} : { records_accepted: accepted }),
      ...(trigger === undefined ? {} : { trigger_kind: trigger }),
      ...(connectorError === undefined ? {} : { connector_error: connectorError }),
    },
    owner_state: { ...base.owner_state!, resolver: "system_degraded" as const },
    schedule: { ...base.schedule!, enabled: armed },
    ...(tries === undefined ? {} : { saving_resume_tries: tries }),
    ...(limitMs === undefined ? {} : { saving_stalled_after_ms: limitMs }),
    ...(chainSpent === undefined ? {} : { saving_chain_spent: chainSpent }),
  } as RefConnectorSummary;
}
// Pages read as the run's owner unless a test says otherwise; the default with no viewer context is neutral (own test below).
const page = (input: Ended, options: { viewerIsRunOwner?: boolean } = {}) => sourceAnswer(endedSource(input), { ...NOW, viewerIsRunOwner: true, ...options });

// The words the design lead ruled on 2026-12-03 (sync-failure-words-1203.md), verbatim.
const CLOSED = "DataConnect closed while this sync was running.";
const SAVE_FAULT = "This sync stopped because of a fault in DataConnect, not in Northwind.";
const START_FAULT = "This sync could not start because of a fault in DataConnect, not in Northwind.";
const DOESNT_KNOW_WHY = "The last sync stopped and DataConnect doesn’t know why. Your records are kept.";
const WAS_STOPPED = "This sync was stopped.";
const YOU_STOPPED = "You stopped this sync.";
const VERSION = "Northwind can't sync with this version of DataConnect.";
const FAULTY = "Northwind's connector has a fault that stops it syncing.";

interface Entry {
  codes: string[];
  status: RunStatus;
  head: string;
  kept: boolean;
  list: string;
  failure: boolean;
}
const RETRYING: Entry[] = [
  { codes: ["controller_terminated_before_run_finished"], status: "abandoned", head: CLOSED, kept: true, list: "Interrupted: DataConnect closed.", failure: false },
  { codes: ["ingest_envelope_contract_violation", "ingest_response_invalid"], status: "failed", head: SAVE_FAULT, kept: true, list: "Stopped: a fault in DataConnect.", failure: true },
  { codes: ["scheduler_dispatch_wedged", "store_unreadable"], status: "failed", head: START_FAULT, kept: false, list: "Did not start: a fault in DataConnect.", failure: true },
  { codes: ["connector_reported_failed"], status: "failed", head: DOESNT_KNOW_WHY, kept: false, list: DOESNT_KNOW_WHY, failure: true },
  { codes: ["connector_reported_cancelled"], status: "cancelled", head: DOESNT_KNOW_WHY, kept: false, list: DOESNT_KNOW_WHY, failure: true },
];

test("a scheduled sync that stops for these codes keeps its records and says it will try again on its own", () => {
  for (const entry of RETRYING)
    for (const code of entry.codes) {
      const some = page({ code, status: entry.status, trigger: "scheduled", accepted: 1200 });
      const kept = ""; // No count is said: the page never prints a figure that is not this sync's own total.
      assert.equal(some.words, `${entry.head}${kept} ${ON_ITS_OWN}`, code);
      assert.equal(some.action, null, code);
      assert.equal(some.problem, entry.failure, code);
      assert.equal(page({ code, status: entry.status, trigger: "scheduled", accepted: 0 }).words, `${entry.head} ${ON_ITS_OWN}`, code);
      assert.match(page({ code, status: entry.status, trigger: "scheduled", accepted: 1 }).words, /^(?!.*Copied)/, code);
    }
});

test("without an armed retry the page says nothing of retrying and offers Sync again, never Try again", () => {
  for (const entry of RETRYING)
    for (const code of entry.codes) {
      const byPerson = page({ code, status: entry.status, trigger: "manual", accepted: 1200 });
      assert.equal(byPerson.words, `${entry.head}`, code);
      assert.equal(byPerson.action?.kind, "sync_now", code);
      assert.equal(byPerson.action?.label, "Sync again", code);
      const none = page({ code, status: entry.status, trigger: "manual", accepted: 0 });
      assert.equal(none.action?.label, "Sync again", code);
      const unarmed = page({ code, status: entry.status, trigger: "scheduled", accepted: 0, armed: false });
      assert.equal(unarmed.words, entry.head, code);
      assert.equal(unarmed.action?.label, "Sync again", code);
      for (const answer of [byPerson, none, unarmed, page({ code, status: entry.status, trigger: "scheduled", accepted: 3 })]) {
        assert.doesNotMatch(answer.words, /try again at the next check/i, code);
        assert.notEqual(answer.action?.label, "Try again", code);
        assert.doesNotMatch(answer.words, new RegExp(code), "the code never reaches the person");
      }
    }
});

test("an interruption and the person's Stop are not drawn as problems", () => {
  assert.equal(page({ code: "controller_terminated_before_run_finished", status: "abandoned", trigger: "scheduled" }).problem, false);
  assert.equal(page({ code: "owner_cancelled", status: "cancelled", trigger: "manual" }).problem, false);
  assert.equal(page({ code: "owner_cancel_forced", status: "cancelled", trigger: "manual" }).problem, false);
});

test("the connector's own error stays in Technical details, not the headline", () => {
  const secret = "the upstream said: boom-7731";
  for (const [code, status] of [["connector_reported_failed", "failed"], ["connector_reported_cancelled", "cancelled"]] as const) {
    const answer = page({ code, status, trigger: "scheduled", accepted: 5, connectorError: { message: secret } });
    const headline = code === "connector_reported_failed"
      ? "The last sync couldn’t finish. Your records are kept. DataConnect ran into a problem while copying from Northwind. What it recorded is under Technical details."
      : DOESNT_KNOW_WHY;
    assert.equal(answer.words, code === "connector_reported_failed" ? headline : `${headline} ${ON_ITS_OWN}`, code);
    if (code === "connector_reported_failed") assert.equal(answer.action?.label, "Try again");
    assert.doesNotMatch(answer.words, /boom|upstream/, code);
  }
  for (const message of [undefined, "The session needs renewing."]) {
    const signIn = page({ code: "connector_reported_failed", status: "failed", trigger: "manual", connectorError: { code: "session_expired", message } });
    assert.match(signIn.words, /sign-in/);
    assert.equal(signIn.action?.label, "Sign in again");
  }
});

test("a run with no recorded trigger promises no retry, and keeps Sync again", () => {
  for (const [code, status] of [["ingest_response_invalid", "failed"], ["controller_terminated_before_run_finished", "abandoned"]] as const) {
    const answer = page({ code, status, accepted: 7 });
    assert.doesNotMatch(answer.words, new RegExp(ON_ITS_OWN), code);
    assert.doesNotMatch(answer.words, /try again/i, code);
    assert.equal(answer.action?.label, "Sync again", code);
  }
});

// A busy stop is the exception: the scheduler resumes it whoever started it (see busy-sync-words.test.tsx).
test("a stored count that is not a non-negative safe integer says nothing about what was copied", () => {
  for (const accepted of [-3, 2.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const answer = page({ code: "ingest_response_invalid", status: "failed", trigger: "manual", accepted });
    assert.doesNotMatch(answer.words, /Copied/, String(accepted));
    assert.equal(answer.action?.label, "Sync again", String(accepted));
  }
});

test("Stop: the run's owner reads 'You stopped this sync.' with what was kept, and Sync again, never Try again", () => {
  for (const code of ["owner_cancelled", "owner_cancel_forced"]) {
    const some = page({ code, status: "cancelled", trigger: "manual", accepted: 1200 });
    assert.equal(some.words, `${YOU_STOPPED}`, code);
    assert.equal(some.action?.label, "Sync again", code);
    assert.equal(some.action?.kind, "sync_now", code);
    const none = page({ code, status: "cancelled", trigger: "manual", accepted: 0 });
    assert.equal(none.words, YOU_STOPPED, code);
    assert.equal(none.action?.label, "Sync again", code);
    // A scheduled sync the person stopped is not retried by this sentence either: no RETRY, the button stays.
    const scheduled = page({ code, status: "cancelled", trigger: "scheduled", accepted: 0 });
    assert.equal(scheduled.words, YOU_STOPPED, code);
    assert.equal(scheduled.action?.label, "Sync again", code);
    for (const answer of [some, none, scheduled]) {
      assert.doesNotMatch(answer.words, /try again|owner_cancel/i, code);
      assert.notEqual(answer.action?.label, "Try again", code);
    }
  }
});

test("a cancel DataConnect requested never reads 'You stopped this sync.', for the run's owner or anyone else", () => {
  for (const viewerIsRunOwner of [true, false]) {
    const some = page({ code: "system_cancelled", status: "cancelled", trigger: "manual", accepted: 1200 }, { viewerIsRunOwner });
    assert.equal(some.words, `${WAS_STOPPED} Copied at least 1,200 records.`);
    assert.equal(some.action?.label, "Sync again to copy the rest.");
    const none = page({ code: "system_cancelled", status: "cancelled", trigger: "scheduled", accepted: 0 }, { viewerIsRunOwner });
    assert.equal(none.words, WAS_STOPPED);
    assert.equal(none.action?.label, "Sync again");
    for (const answer of [some, none]) {
      assert.doesNotMatch(answer.words, /you stopped|try again|system_cancelled/i);
      assert.notEqual(answer.action?.label, "Try again");
    }
  }
  assert.equal(resolveSyncCause({ reason: "system_cancelled" }, "Northwind").sentence, WAS_STOPPED);
  assert.equal(resolveSyncCause({ reason: "owner_cancelled" }, "Northwind", { viewerIsRunOwner: true }).sentence, YOU_STOPPED);
  assert.equal(resolveSyncCause({ reason: "owner_cancelled" }, "Northwind").sentence, WAS_STOPPED, "no viewer context reads neutral");
});

test("Stop: anyone but the run's owner reads 'This sync was stopped.', with the same kept words and button", () => {
  for (const code of ["owner_cancelled", "owner_cancel_forced"]) {
    const other = page({ code, status: "cancelled", trigger: "manual", accepted: 1200 }, { viewerIsRunOwner: false });
    assert.equal(other.words, `${WAS_STOPPED}`, code);
    assert.equal(other.action?.label, "Sync again", code);
    assert.doesNotMatch(other.words, /you stopped/i, code);
    assert.equal(page({ code, status: "cancelled", trigger: "manual", accepted: 0 }, { viewerIsRunOwner: false }).words, WAS_STOPPED, code);
  }
  const cause = (viewerIsRunOwner: boolean) => resolveSyncCause({ reason: "owner_cancelled" }, "Northwind", { viewerIsRunOwner }).sentence;
  assert.equal(cause(true), YOU_STOPPED);
  assert.equal(cause(false), WAS_STOPPED);
});

test("a sync the person stopped is not a failure on a source that is otherwise fine", () => {
  const base = buildSourcesDemoSummaries("mixed")[0]!;
  const healthy = {
    ...base,
    last_run: { ...base.last_run!, status: "cancelled", terminal_reason: "owner_cancelled", failure_reason: null },
    owner_state: { ...base.owner_state!, resolver: "healthy" as const },
  } as RefConnectorSummary;
  const answer = sourceStatusWords(healthy, { ...NOW, viewerIsRunOwner: true });
  assert.match(answer.words, /^You stopped this sync\./);
  assert.equal(answer.action?.label.startsWith("Sync again"), true);
});

const entry = (code: string, outcome: SyncEntry["outcome"], trigger: string): SyncEntry => ({
  at: "2026-06-12T08:00:00Z",
  started_at: "2026-06-12T08:00:00Z",
  completed_at: "2026-06-12T08:01:00Z",
  connection_id: "cin_words",
  connector_id: "gmail",
  cause: code,
  evidence: { connector_error: null, error: null, reason: code },
  history_id: `run-${trigger}`,
  id: NEWEST_RUN,
  outcome,
  records: 12,
  trigger,
});
const NEWEST_RUN = "run-newest";
const historySource = (retryArmed: boolean): HistorySource => ({ connector: "gmail", id: "cin_words", lastRunId: NEWEST_RUN, name: "Northwind", retryArmed, viewerIsRunOwner: true });
const listHtml = (row: SyncEntry, retryArmed = true) =>
  renderToStaticMarkup(createElement(HistoryRuns, { language: "en-US", offset: 0, rows: [row], sources: [historySource(retryArmed)] }));

const dayRow = (code: string): SyncDay => ({
  cause: code,
  connection_id: "cin_words",
  connector_id: "gmail",
  could_not_start: 0,
  day: "2026-06-12",
  evidence: { connector_error: null, error: null, reason: code },
  failed: 1,
  finished: 0,
  interrupted: 0,
  last_at: "2026-06-12T08:01:00Z",
  last_outcome: "failed",
  last_trigger: "scheduled",
  manual: 0,
  ran: 1,
  records: 0,
  stopped: 0,
});
const listFor = (row: SyncEntry, source: HistorySource) =>
  renderToStaticMarkup(createElement(HistoryRuns, { language: "en-US", offset: 0, rows: [row], sources: [source] }));
const LIST_LINES: Array<[string, SyncEntry["outcome"], string]> = [
  ["controller_terminated_before_run_finished", "interrupted", "Interrupted: DataConnect closed."],
  ["ingest_envelope_contract_violation", "failed", "Stopped: a fault in DataConnect."],
  ["ingest_response_invalid", "failed", "Stopped: a fault in DataConnect."],
  ["scheduler_dispatch_wedged", "failed", "Did not start: a fault in DataConnect."],
  ["store_unreadable", "failed", "Did not start: a fault in DataConnect."],
  ["connector_reported_failed", "failed", DOESNT_KNOW_WHY],
  ["owner_cancelled", "stopped", "Stopped by you."],
  ["owner_cancel_forced", "stopped", "Stopped by you."],
  // DataConnect cancelled the run itself: the viewer did not stop it, whoever they are.
  ["system_cancelled", "stopped", "Stopped."],
];

test("the recent-syncs list gives each worded code its one line, never the code", () => {
  for (const [code, outcome, line] of LIST_LINES) {
    for (const trigger of ["scheduled", "manual"]) {
      const html = listHtml(entry(code, outcome, trigger));
      assert.ok(html.includes(line), `${code}: ${line}`);
      assert.doesNotMatch(html, new RegExp(code), `${code} must not show`);
      assert.doesNotMatch(html, /Try again|You stopped/, code);
    }
  }
});

test("the day line and the day's sync rows say the same things", () => {
  const day = (code: string, outcome: SyncDay["last_outcome"]): SyncDay => ({
    cause: code,
    connection_id: "cin_words",
    connector_id: "gmail",
    could_not_start: 0,
    day: "2026-06-12",
    evidence: { connector_error: null, error: null, reason: code },
    failed: outcome === "failed" ? 1 : 0,
    finished: 0,
    interrupted: outcome === "interrupted" ? 1 : 0,
    last_at: "2026-06-12T08:01:00Z",
    last_outcome: outcome,
    last_trigger: "scheduled",
    manual: 0,
    ran: 1,
    records: 0,
    stopped: outcome === "stopped" ? 1 : 0,
  });
  assert.equal(syncDaySentence(day("controller_terminated_before_run_finished", "interrupted"), "Northwind"), "Interrupted: DataConnect closed.");
  assert.equal(syncDaySentence(day("ingest_response_invalid", "failed"), "Northwind"), "Stopped: a fault in DataConnect.");
  assert.equal(syncDaySentence(day("store_unreadable", "failed"), "Northwind"), "Did not start: a fault in DataConnect.");
  assert.equal(syncDaySentence(day("owner_cancelled", "stopped"), "Northwind", [], false, true), "Stopped by you.");
  assert.equal(syncDaySentence(day("owner_cancelled", "stopped"), "Northwind"), "Stopped.", "no viewer context reads neutral");
  assert.equal(syncDaySentence(day("owner_cancelled", "stopped"), "Northwind", [], false, false), "Stopped.");
  assert.equal(syncDaySentence(day("system_cancelled", "stopped"), "Northwind"), "Stopped.");
  const rows = (code: string, outcome: SyncEntry["outcome"]) =>
    renderToStaticMarkup(
      createElement(SyncDayRows, { day: "2026-06-12", name: "Northwind", offset: 0, rows: [entry(code, outcome, "scheduled")], sources: [historySource(true)] })
    );
  const fault = rows("ingest_response_invalid", "failed");
  assert.match(fault, /Stopped/);
  assert.ok(fault.includes(`${SAVE_FAULT} ${ON_ITS_OWN}`));
  assert.doesNotMatch(fault, /ingest_response_invalid/);
  const stopped = rows("owner_cancelled", "stopped");
  assert.ok(stopped.includes(YOU_STOPPED));
  assert.doesNotMatch(stopped, /try again/i);
  const other = renderToStaticMarkup(
    createElement(SyncDayRows, { day: "2026-06-12", name: "Northwind", offset: 0, rows: [entry("owner_cancelled", "stopped", "manual")], sources: [{ ...historySource(true), viewerIsRunOwner: false }] })
  );
  assert.ok(other.includes(WAS_STOPPED));
  assert.doesNotMatch(other, /you stopped/i);
});

test("each entry is reachable from the stored code alone", () => {
  for (const code of [
    "controller_terminated_before_run_finished",
    "ingest_envelope_contract_violation",
    "ingest_response_invalid",
    "scheduler_dispatch_wedged",
    "store_unreadable",
    "connector_reported_failed",
    "connector_reported_cancelled",
    "owner_cancelled",
    "owner_cancel_forced",
  ]) {
    const cause = resolveSyncCause({ reason: code }, "Northwind");
    assert.equal(cause.known, true, code);
    assert.ok(cause.stop, code);
    assert.equal(cause.needsPerson, false, code);
  }
});

test("the list says 'Stopped.' for anyone but the run's owner", () => {
  const html = listFor(entry("owner_cancelled", "stopped", "manual"), { ...historySource(true), viewerIsRunOwner: false });
  assert.match(html, />Stopped\.</);
  assert.doesNotMatch(html, /Stopped by you/);
});

// Code 11. The server writes a typed side: a version or capability DataConnect lacks, or a faulty declaration.
const FAULTY_CODE = "connector_declaration_faulty";
const VERSION_CODE = "protocol_capability_unsupported";

test("a connector that needs a newer DataConnect says so, with no retry sentence and no button", () => {
  for (const [trigger, armed] of [["scheduled", true], ["manual", false], ["scheduled", false]] as const) {
    const answer = page({ code: VERSION_CODE, status: "failed", trigger, accepted: 40, armed });
    assert.equal(answer.words, VERSION);
    assert.equal(answer.action, null);
    assert.equal(answer.problem, true);
    assert.doesNotMatch(answer.words, /try again|copied|protocol|capab/i);
  }
});

test("a connector with a faulty declaration says the connector has a fault, with no retry sentence and no button", () => {
  for (const [trigger, armed] of [["scheduled", true], ["manual", false]] as const) {
    const answer = page({ code: FAULTY_CODE, status: "failed", trigger, accepted: 40, armed });
    assert.equal(answer.words, FAULTY);
    assert.equal(answer.action, null);
    assert.doesNotMatch(answer.words, /try again|copied|declaration|manifest/i);
  }
});

test("the side comes from the typed reason, never from the message text; an unknown or missing side reads as the version sentence", () => {
  // The refusal's message names rules such as coverage_stores. It does not choose the words.
  const faultyText = { error: "Connector manifest coverage_stores requires protocol_capabilities RUN_COVERAGE_V1", reason: VERSION_CODE };
  assert.equal(resolveSyncCause(faultyText, "Northwind").sentence, VERSION);
  assert.equal(resolveSyncCause({ error: "Connector manifest protocol_version must be one of 0.1.0, 0.2.0", reason: FAULTY_CODE }, "Northwind").sentence, FAULTY);
  // A run recorded before the side was written carries only the version code.
  assert.equal(resolveSyncCause({ reason: VERSION_CODE }, "Northwind").sentence, VERSION);
  const missing = page({ code: VERSION_CODE, status: "failed", trigger: "manual" });
  assert.equal(missing.words, VERSION);
});

test("a grant reason the server may still name reads as the unknown-stop sentence, never as the raw code", () => {
  // The scheduler no longer writes these four (#1057), but a server refusal that names one can still be recorded.
  for (const code of ["grant_consumed", "grant_expired", "grant_invalid", "grant_revoked"]) {
    const cause = resolveSyncCause({ reason: code }, "Northwind");
    assert.equal(cause.known, false, code);
    assert.doesNotMatch(cause.sentence, /grant/i, code);
    const shown = page({ code, status: "failed", trigger: "manual" });
    assert.doesNotMatch(shown.words, /grant/i, code);
  }
});

test("authentication_error and permission_error are DataConnect's only as the typed reason, never from a connector's own text", () => {
  for (const code of ["authentication_error", "permission_error"]) {
    // The source's own reply names the code. That is a sign-in problem at the source, not a fault in DataConnect.
    const fromSource = resolveSyncCause({ reason: "connector_reported_failed", error: `upstream said ${code}`, connector_error: { code, message: `${code}: token refused` } }, "Northwind");
    assert.doesNotMatch(fromSource.sentence, /fault in DataConnect/, code);
    // The runtime's own record of it, as the typed reason, is.
    assert.match(resolveSyncCause({ reason: code }, "Northwind").sentence, /fault in DataConnect, not in Northwind/, code);
  }
});

test("both sides give the same list line, and the connector's message never reaches it", () => {
  for (const code of [VERSION_CODE, FAULTY_CODE]) {
    const row = { ...entry(code, "failed", "scheduled"), evidence: { connector_error: null, error: "Connector manifest secret-rule-5521", reason: code } };
    const html = listFor(row, historySource(true));
    assert.ok(html.includes("Can&#x27;t sync here.") || html.includes("Can't sync here."), code);
    assert.doesNotMatch(html, /secret-rule-5521|Try again|try again/, code);
    assert.equal(syncDaySentence(dayRow(code), "Northwind"), "Can't sync here.", code);
  }
});

test("a connector refusal offers an update only through the shared update read", () => {
  assert.equal(updateMayFixLastSync(endedSource({ code: VERSION_CODE, status: "failed" })), true);
  assert.equal(updateMayFixLastSync(endedSource({ code: FAULTY_CODE, status: "failed" })), true);
  for (const code of ["ingest_response_invalid", "owner_cancelled", "scheduler_dispatch_wedged"])
    assert.equal(updateMayFixLastSync(endedSource({ code, status: code === "owner_cancelled" ? "cancelled" : "failed" })), false, code);
});

// Codes 1 and 10: DataConnect's own access was refused, or a check inside DataConnect disagreed. The scheduler does not
// retry either by itself, so the sentence promises nothing and "Sync again" stays.
test("a refused access promises a retry only for a scheduled sync with a schedule armed; a disagreeing check promises none", () => {
  for (const [trigger, armed, retries] of [["scheduled", true, true], ["manual", true, false], ["scheduled", false, false]] as const) {
    const some = page({ code: "authentication_error", status: "failed", trigger, accepted: 1200, armed });
    const none = page({ code: "authentication_error", status: "failed", trigger, accepted: 0, armed });
    assert.equal(some.words, `${SAVE_FAULT}${retries ? ` ${ON_ITS_OWN}` : ""}`, `${trigger} armed=${armed}`);
    assert.equal(none.words, `${SAVE_FAULT}${retries ? ` ${ON_ITS_OWN}` : ""}`, `${trigger} armed=${armed}`);
    assert.equal(some.action?.label, retries ? undefined : "Sync again", `${trigger} armed=${armed}`);
    assert.doesNotMatch(some.words + none.words, /authentication/i);
  }
  for (const [trigger, armed] of [["scheduled", true], ["manual", true], ["scheduled", false]] as const) {
    const some = page({ code: "permission_error", status: "failed", trigger, accepted: 1200, armed });
    const none = page({ code: "permission_error", status: "failed", trigger, accepted: 0, armed });
    assert.equal(some.words, `${SAVE_FAULT}`);
    assert.equal(some.action?.label, "Sync again");
    assert.equal(none.words, SAVE_FAULT);
    assert.equal(none.action?.label, "Sync again");
    assert.doesNotMatch(some.words + none.words, /try again|on its own|permission/i);
  }
  for (const code of ["authentication_error", "permission_error"]) {
    const html = listHtml(entry(code, "failed", "scheduled"));
    assert.ok(html.includes("Stopped: a fault in DataConnect."), code);
    assert.doesNotMatch(html, new RegExp(code), code);
  }
});

test("with no viewer context the words are neutral: nobody is told they stopped or started a sync", () => {
  const neutral = sourceAnswer(endedSource({ code: "owner_cancelled", status: "cancelled", trigger: "manual", accepted: 5 }), NOW);
  assert.equal(neutral.words, `${WAS_STOPPED}`);
  const html = renderToStaticMarkup(createElement(HistoryRuns, { language: "en-US", offset: 0, rows: [entry("owner_cancelled", "stopped", "manual")], sources: [{ connector: "gmail", id: "cin_words", lastRunId: NEWEST_RUN, name: "Northwind", retryArmed: false }] }));
  assert.doesNotMatch(html, /by you|you stopped|you started/i);
  assert.equal(startedByHandWords(undefined), "Started by hand");
  assert.equal(startedByHandWords(false), "Started by hand");
  assert.equal(startedByHandWords(true), "You started it");
  assert.equal(resolveSyncCause({ reason: "owner_cancelled" }, "Northwind").sentence, WAS_STOPPED);
});

test("an owner session sees \"You stopped\" for an owner_cancelled run; a session without viewer context sees the neutral words", () => {
  const stopped = endedSource({ code: "owner_cancelled", status: "cancelled", trigger: "manual", accepted: 7 });
  // `listConnectorSummaries` marks a row it read for the owner's session (lib/ref-client.ts, lib/viewer-owns-run.ts).
  const readByOwner = { ...stopped, viewer_is_run_owner: true } as RefConnectorSummary;
  assert.equal(sourceAnswer(readByOwner, NOW).words, `${YOU_STOPPED} Copied at least 7 records.`);
  assert.equal(sourceAnswer(stopped, NOW).words, `${WAS_STOPPED} Copied at least 7 records.`);
  // An explicit option still wins, as when an admin reads a member's source.
  assert.equal(sourceAnswer(readByOwner, { ...NOW, viewerIsRunOwner: false }).words, `${WAS_STOPPED} Copied at least 7 records.`);
});

// A recognized typed reason decides alone. The text a connector wrote can name any code or sign-in state; it must neither
// win over the typed reason nor become one.
const SPOOF_TEXT = (code: string) => ({ error: `upstream said ${code} session_expired invalid password`, connector_error: { code, message: `${code}: session_expired`, cause: { code } } });
test("typed-only codes: a connector's text naming one never changes the result, and the typed reason wins over sign-in text", () => {
  const TYPED_ONLY = ["authentication_error", "permission_error", "owner_cancelled", "owner_cancel_forced", "system_cancelled"];
  for (const code of TYPED_ONLY) {
    // A connector that failed on its own, whose text names the code: not that code's words.
    const typed = resolveSyncCause({ reason: code }, "Northwind", { viewerIsRunOwner: true });
    const spoofed = resolveSyncCause({ reason: "connector_reported_failed", ...SPOOF_TEXT(code) }, "Northwind", { viewerIsRunOwner: true });
    const noReason = resolveSyncCause({ ...SPOOF_TEXT(code) }, "Northwind", { viewerIsRunOwner: true });
    if (typed.stop) {
      // The code has its own entry here: text naming it must not reach that entry.
      assert.notEqual(spoofed.stop, typed.stop, `${code} text must not spoof the typed words`);
      assert.notEqual(noReason.stop, typed.stop, `${code} in text alone is not the typed reason`);
    }
    assert.doesNotMatch(spoofed.sentence + noReason.sentence, /fault in DataConnect|was stopped|You stopped/, code);
  }
  // The typed reason wins over stale or spoofed sign-in text.
  for (const code of ["owner_cancelled", "owner_cancel_forced"]) {
    const stopped = resolveSyncCause({ reason: code, error: "session_expired: sign-in no longer active", connector_error: { message: "invalid password" } }, "Northwind", { viewerIsRunOwner: true });
    assert.equal(stopped.sentence, YOU_STOPPED, code);
    assert.equal(stopped.action, null, `${code} must not say Sign in again`);
  }
  const refusal = resolveSyncCause({ reason: "authentication_error", error: "session_expired", connector_error: { code: "permission_error", message: "invalid password" } }, "Northwind");
  assert.match(refusal.sentence, /fault in DataConnect, not in Northwind/);
  assert.notEqual(refusal.action, "Sign in again");
});

test("a cancelled run with a stale sign-in message says it was cancelled, not Sign in again", () => {
  const cancelled = endedSource({ code: "owner_cancelled", status: "cancelled", trigger: "manual", accepted: 0 });
  const withStale = { ...cancelled, last_run: { ...cancelled.last_run!, connector_error: { code: "session_expired", message: "session_expired: sign in again" } } } as RefConnectorSummary;
  const answer = sourceAnswer(withStale, { ...NOW, viewerIsRunOwner: true });
  assert.equal(answer.words, YOU_STOPPED);
  assert.notEqual(answer.action?.label, "Sign in again");
});

test("a schedule the back-off has blocked promises no retry, so the page offers Sync again", () => {
  const source = endedSource({ code: "ingest_response_invalid", status: "failed", trigger: "scheduled", accepted: 3 });
  const blocked = {
    ...source,
    schedule: {
      ...source.schedule!,
      scheduler_backoff: { backoff_applied: true, consecutive_failures: 5, effective_interval_ms: 86_400_000, next_run_at: "2026-06-14T08:00:00Z", reason_class: "terminal:ingest_response_invalid", recommended_health_state: "blocked" as const },
    },
  } as RefConnectorSummary;
  const answer = sourceAnswer(blocked, NOW);
  assert.equal(answer.words, `${SAVE_FAULT}`);
  assert.equal(answer.action?.label, "Sync again");
});

test("the runtime's two catch-all failure reasons have words as typed reasons, and a connector's text cannot claim them", () => {
  const relay = resolveSyncCause({ reason: "interaction_handler_invalid_response" }, "Northwind");
  assert.equal(relay.known, true);
  assert.match(relay.sentence, /fault in DataConnect, not in Northwind/);
  const generic = resolveSyncCause({ reason: "runtime_error" }, "Northwind");
  assert.equal(generic.known, true);
  assert.match(generic.sentence, /doesn’t know why/);
  for (const code of ["interaction_handler_invalid_response", "runtime_error"]) {
    const spoof = resolveSyncCause({ error: `upstream said ${code}`, connector_error: { code, message: code } }, "Northwind");
    assert.equal(spoof.known, false, `${code} in a connector's text is not DataConnect's`);
  }
});

// The words the design lead ruled on 2026-12-04, verbatim; the 20 minutes are the hold limit and the longest busy wait.
const STALLED = "This sync stopped because DataConnect could not save for 20 minutes. That is a fault in DataConnect, not in Northwind.";
const SAVE_FAILED = "This sync stopped because DataConnect could not save what it copied, after several tries. That is a fault in DataConnect, not in Northwind.";
const SPENT = "DataConnect tried again 3 times and still could not save.";

test("a sync that stopped because DataConnect could not save says it is DataConnect's fault and will try again, for a sync the person started too", () => {
  for (const [code, words] of [["ingest_storage_stalled", STALLED], ["ingest_retries_exhausted", SAVE_FAILED]] as const) {
    for (const trigger of ["scheduled", "manual"]) {
      for (const tries of [0, 1, 2]) {
        const answer = page({ code, status: "failed", trigger, accepted: 0, tries });
        assert.equal(answer.words, `${words} ${ON_ITS_OWN}`, `${code} ${trigger} after ${tries} automatic try(ies)`);
        assert.equal(answer.action?.label, "Sync again", "the button stays beside the promise");
        assert.equal(answer.problem, false, "a try is coming, so it is not yet a fault");
        assert.equal(answer.needsYou, false, "and Home does not count it as waiting on the person");
        assert.doesNotMatch(answer.words, /storage|stalled|busy|ingest_/i, "the code and the word storage never reach the person");
      }
    }
  }
});

test("a sync stopped for the first time, with no count sent, reads as a retry coming", () => {
  const answer = page({ code: "ingest_storage_stalled", status: "failed", trigger: "manual", accepted: 0 });
  assert.equal(answer.words, `${STALLED} ${ON_ITS_OWN}`);
});

test("after the last automatic try fails the page says so, promises nothing, and the row is a fault for Home", () => {
  for (const code of ["ingest_storage_stalled", "ingest_retries_exhausted"]) {
    for (const trigger of ["scheduled", "manual"]) {
      const answer = page({ code, status: "failed", trigger, accepted: 0, tries: 3 });
      assert.equal(answer.words, `${code === "ingest_storage_stalled" ? STALLED : SAVE_FAILED} ${SPENT}`);
      assert.doesNotMatch(answer.words, /try again on its own/);
      assert.equal(answer.action?.label, "Sync again");
      assert.equal(answer.problem, true, "a fault");
      assert.equal(answer.needsYou, true, "Home counts it: the last try failed and the next step is the person's");
    }
  }
});

test("a person's Sync again after the chain is spent starts a fresh chain: its stop carries no ordinal and promises tries again", () => {
  assert.match(page({ code: "ingest_storage_stalled", status: "failed", trigger: "manual", accepted: 0, tries: 0 }).words, /try again on its own/);
  assert.doesNotMatch(page({ code: "ingest_storage_stalled", status: "failed", trigger: "manual", accepted: 0, tries: 0 }).words, /tried again 3 times/);
});

test("a restart that cut short the last automatic try says saving stopped and the tries are spent, not that DataConnect closed", () => {
  for (const cut of [{ code: "controller_terminated_before_run_finished", status: "abandoned" }, { code: "orphaned_started_run", status: "failed" }] as const) {
    for (const trigger of ["scheduled", "manual"]) {
      const answer = page({ ...cut, trigger, accepted: 0, tries: 3, chainSpent: true });
      assert.equal(answer.words, `${SAVE_FAILED} ${SPENT}`);
      assert.doesNotMatch(answer.words, /closed while this sync was running|try again on its own/);
      assert.equal(answer.action?.label, "Sync again");
      assert.equal(answer.problem, true, "a fault for Home");
      assert.equal(answer.needsYou, true, "and the next step is the person's");
    }
  }
});

test("a restart that cut short an earlier automatic try is still a plain interruption: another try is coming", () => {
  const answer = page({ code: "controller_terminated_before_run_finished", status: "abandoned", trigger: "scheduled", accepted: 0, tries: 2, chainSpent: false });
  assert.equal(answer.words, `${CLOSED} ${ON_ITS_OWN}`);
});

test("the number of minutes is the limit in effect on the server, 20 at the default", () => {
  const said = (limitMs?: number) => page({ code: "ingest_storage_stalled", status: "failed", trigger: "manual", accepted: 0, tries: 0, ...(limitMs === undefined ? {} : { limitMs }) }).words;
  assert.match(said(1_200_000), /could not save for 20 minutes\./);
  assert.match(said(), /could not save for 20 minutes\./, "a server that sends no limit gets the default");
  assert.match(said(600_000), /could not save for 10 minutes\./);
  assert.match(said(60_000), /could not save for 1 minute\./);
  assert.match(said(90_000), /could not save for 90 seconds\./);
});

test("with no schedule armed nothing is resumed, so no retry is promised and the stop is a fault", () => {
  const answer = page({ code: "ingest_storage_stalled", status: "failed", trigger: "manual", accepted: 0, armed: false, tries: 0 });
  assert.equal(answer.words, STALLED);
  assert.equal(answer.action?.label, "Sync again");
  assert.equal(answer.problem, true);
  assert.equal(answer.needsYou, true);
});
