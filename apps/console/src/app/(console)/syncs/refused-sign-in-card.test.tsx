// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { currentSourceWords } from "../history/current-source-words.ts";
import { syncPractice } from "../history/practice.ts";
import type { RefConnectorSummary, RefRequiredAction } from "../lib/ref-client.ts";
import { sourceStatusWords } from "../lib/source-status-words.ts";
import { buildSourcesDemoSummaries } from "../sources/sources-demo-data.ts";
import { SyncHistoryDays } from "./daily-syncs-view.tsx";
import { buildSyncsViewModel } from "./syncs-model.ts";
import { SyncsView } from "./syncs-view.tsx";

Object.assign(globalThis, { React });

const NOW = new Date("2026-12-24T19:20:00.000Z");
const hinted = { code: null, message: "auth_failed: 403 on /api/me", origin: null, retryable: false, recovery_hint: "refresh_credentials" } as const;
const coverageReview = { affects: [], audience: "maintainer", cta: "Coverage gap needs review", kind: "code_fix", satisfied_when: { kind: "none" }, surface: { kind: "maintainer" }, terminal: true, urgency: "soon" } as unknown as RefRequiredAction;
const reconnect = { affects: [], audience: "owner", cta: "Reconnect this account", kind: "reauth", satisfied_when: { kind: "credential_present_and_unrejected" }, surface: { kind: "stored_credential" }, terminal: true, urgency: "now" } as unknown as RefRequiredAction;

/** The row the server returns after a refusal: the runtime keeps the hint out of the gap, so the verdict sees only missing data. */
function refusedRow(name: string, row: Partial<RefConnectorSummary>, error: object = hinted, says = "Latest collection completed with known coverage gaps.", action = coverageReview): RefConnectorSummary {
  const base = buildSourcesDemoSummaries("mixed")[0]!;
  return {
    ...base, collection_report: [], connection_id: "cin_refused", connector_instance_id: "cin_refused", connector_display_name: name, connector_id: name.toLowerCase(), display_name: name.toLowerCase(),
    last_run: {
      ...base.last_run!, connector_error: error, failure_reason: null, run_id: "run_refused", status: "failed", terminal_reason: "connector_reported_failed",
      known_gaps: [{ kind: "run_failed", message: hinted.message, reason: "connector_reported_failed", recovery_hint: { action: "unknown", retryable: false }, severity: "actionable", stream: null }],
    },
    owner_state: { evidence_as_of: "2026-12-24T19:16:20.673Z", owner_of_state: "maintainer", posture: "frozen-since-last-run", resolver: "blocked_maintainer" },
    rendered_verdict: { ...base.rendered_verdict!, channel: "calm", forward_statement: says, pill: { code: "missing_data", label: "Missing data", tone: "amber" }, required_actions: [action] },
    schedule: null, source_work: "needs_owner", ...row,
  } as RefConnectorSummary;
}

function card(row: RefConnectorSummary) {
  const html = renderToStaticMarkup(createElement(SyncsView, { model: buildSyncsViewModel({ connectors: [row], runs: [] }), title: "Technical details" }));
  const panel = new JSDOM(html).window.document.querySelector('[data-source-work="needsOwner"] .rr-fix');
  assert.ok(panel, "the source has a card under Needs you");
  const text = (selector: string) => panel.querySelector(selector)?.textContent?.trim();
  const links = [...panel.querySelectorAll("a")].map((link) => [link.textContent?.trim(), link.getAttribute("href")]);
  return { all: panel.textContent ?? "", links, reason: text(".rr-fix__expl"), title: text(".rr-fix__title") };
}

/** The line of the day the sync failed, as sync history shows it beside the source's present state. */
function historyDay(row: RefConnectorSummary) {
  const practice = syncPractice("mixed", 0);
  if (practice.history.mode !== "days") throw new Error("mode");
  const identity = { connector: row.connector_id, id: row.connection_id, name: row.connector_display_name!, serviceName: row.connector_display_name! };
  const source = { ...identity, ...currentSourceWords(row, identity, [identity], 0, NOW) };
  const day = { ...practice.history.data[0]!, cause: null, connection_id: row.connection_id, could_not_start: 0, currentProblem: true, currentState: source.currentState,
    evidence: { connector_error: row.last_run!.connector_error, error: null, reason: "connector_reported_failed" }, failed: 1, last_outcome: "failed" as const, last_run_id: "run_refused", missing: undefined, ran: 1 };
  return renderToStaticMarkup(createElement(SyncHistoryDays, { expand: true, language: "en-US", offset: 0, rows: [day], sources: [source] }));
}

test("a refused key or sign-in: the technical card says why and links the step, in the words of the source row and the history day", () => {
  const key = { credential_kind: "personal_access_token", source_binding_kind: "static_secret" };
  for (const [name, row, error, reason, step] of [
    ["YNAB", key, hinted, "YNAB didn’t accept the key.", "Enter the key again"],
    // The refusal connectors sent before the hint existed.
    ["YNAB", key, { ...hinted, message: "ynab_auth_failed", recovery_hint: undefined }, "YNAB didn’t accept the key.", "Enter the key again"],
    ["ChatGPT", { credential_kind: null, source_binding_kind: "account" }, hinted, "ChatGPT didn’t let DataConnect in. Signing in again may help.", "Sign in again"],
  ] as const) {
    const source = refusedRow(name, row, error);
    const shown = card(source);
    assert.equal(shown.title, `${name} — What’s wrong?`);
    assert.equal(shown.reason, reason);
    assert.deepEqual(shown.links, [[step, "/data-sources/cin_refused"]]);
    assert.doesNotMatch(shown.all, /coverage|No action needed/i);

    const words = sourceStatusWords(source, { now: NOW });
    assert.equal(words.words, reason);
    assert.equal(words.action?.label, step);
    const day = historyDay(source);
    assert.equal(day.split(reason.replace(/\.$/, "")).length, 2, `the history day says it once: ${day}`);
    assert.match(day, new RegExp(`Open ${name} to ${step.toLowerCase()}<`));
  }
});

test("a step the server names itself stays for a sign-in; a saved key still says the key", () => {
  const says = "Reconnect this account before further collection.";
  const signIn = card(refusedRow("Reddit", { credential_kind: null, source_binding_kind: "account" }, hinted, says, reconnect));
  assert.deepEqual([signIn.reason, signIn.links], [says, [["Reconnect this account", "/data-sources/cin_refused"]]]);
  const key = card(refusedRow("YNAB", { credential_kind: "personal_access_token", source_binding_kind: "static_secret" }, hinted, says, reconnect));
  assert.deepEqual([key.reason, key.links], ["YNAB didn’t accept the key.", [["Enter the key again", "/data-sources/cin_refused"]]]);
});

test("waiting for a new sign-in keeps the source and the repair step in sync history", () => {
  const row = refusedRow("Amazon", {
    credential_kind: null,
    source_binding_kind: "account",
    schedule: { enabled: true, hold: { crashes: 0, reason: "sign_in_repair", start: "person" } } as RefConnectorSummary["schedule"],
  }, { ...hinted, code: "session_expired", message: "The sync stopped.", recovery_hint: undefined });
  assert.match(historyDay(row), /Open Amazon to sign in again</);
});

test("a server that waits for the person without naming a step still shows the latest sync's sign-in step", () => {
  const waiting = { evidence_as_of: "2026-12-24T19:16:20.673Z", owner_of_state: "owner", posture: "frozen-since-last-run", resolver: "needs_owner" } as unknown as RefConnectorSummary["owner_state"];
  const row = (code: string) => {
    const source = refusedRow("Amazon", { credential_kind: null, source_binding_kind: "account", owner_state: waiting },
      { ...hinted, code, message: "The sync stopped.", recovery_hint: undefined });
    return { ...source, rendered_verdict: { ...source.rendered_verdict!, required_actions: [] } };
  };
  assert.equal(sourceStatusWords(row("session_expired"), { now: NOW }).words, "Amazon asked for a new sign-in.");
  assert.match(historyDay(row("session_expired")), /Open Amazon to sign in again</);
  // A stop with no known cause keeps the plain answer.
  assert.equal(sourceStatusWords(row("scene_sync_stopped"), { now: NOW }).action?.label, "Try again");
});
