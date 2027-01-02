// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/performance/useTopLevelRegex: Keep copy assertions beside the states they exercise.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import test, { mock } from "node:test";
import * as navigation from "next/navigation";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { bannedCopyProblems, visibleText } from "../../../sources/add/banned-copy.ts";
import type { ConnectionSetupStatus, SpineEvent } from "../../../lib/ref-client.ts";
import { type FirstSyncFacts, awaitsBrowserLogin, firstSyncOutcome, headingWords, getCopiedKinds, mayOfferRetry, scheduleReadApplies, scheduleSentence } from "./first-sync-outcome.ts";
import { getArrivedSoFar } from "../../../lib/run-progress.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {} }) } });

const bodyModule = import("./first-sync-body.tsx");

function bodyProps(outcome: ReturnType<typeof firstSyncOutcome>) {
  return { connectionId: "conn_1", connectorId: "amazon", name: "Amazon", outcome, resumeAction: () => {} };
}

function status(overrides: Partial<ConnectionSetupStatus> = {}): ConnectionSetupStatus {
  return {
    account_identity: null,
    connection_id: "conn_1",
    connector_id: "amazon",
    created_at: null,
    credential: { captured_at: null, credential_kind: null, present: false, rotated_at: null },
    display_name: null,
    health_state: "healthy",
    import_receipt: null,
    last_error: null,
    object: "connection_setup_status",
    pending: false,
    run: { finished_at: null, records_emitted: null, reported_records_emitted: null, run_id: "run_1", started_at: null, status: "completed" },
    running: false,
    setup_kind: "browser_session",
    setup_material: { captured_at: null, kind: "browser_session", label: "Sign-in", present: false },
    setup_state: "active",
    status: "active",
    terminal_setup_disposition: null,
    updated_at: null,
    ...overrides,
  } as ConnectionSetupStatus;
}

const hourly: NonNullable<FirstSyncFacts["schedule"]> = {
  effective_mode: "automatic",
  enabled: true,
  human_attention_needed: false,
  ineligibility_reason: null,
  interval_seconds: 3600,
  next_due_at: "2026-12-01T14:00:00Z",
};
/** One hour before the hourly schedule's next run: the shared armed-schedule rule needs a next run still ahead. */
const BEFORE_NEXT_RUN = new Date("2026-12-01T13:00:00Z");
const noCounts: FirstSyncFacts = { kinds: null, schedule: undefined, timelineComplete: true };
const withOrders: FirstSyncFacts = { kinds: [{ count: 1204, kind: "orders" }, { count: 0, kind: "returns" }], schedule: hourly };
const expired = { kind: "skip_result", stream: "returns", reason: "session_expired", message: "internal_code: Staged stream state was not committed" };
const retryable = {
  kind: "skip_result",
  stream: "returns",
  reason: "stream_collection_failed",
  recovery_hint: { action: "retry_by_runtime", retryable: true },
};
const failed = status({ setup_state: "first_sync_failed" });
const presentCredential = { captured_at: null, credential_kind: "api_key", present: true, rotated_at: null };

async function markup(outcome: ReturnType<typeof firstSyncOutcome>, name = "Amazon") {
  const { FirstSyncBody } = await bodyModule;
  return renderToStaticMarkup(createElement(FirstSyncBody, { ...bodyProps(outcome), name }));
}

test("ready: labeled counts, scheduled cadence, and records for this connection", async () => {
  const facts = { ...withOrders, streams: [{ name: "orders", display: { label: "Purchases" } }] as NonNullable<FirstSyncFacts["streams"]> };
  const outcome = firstSyncOutcome(status(), "Amazon", facts);
  assert.equal(outcome.kind, "worked");
  assert.deepEqual(outcome.collected, [{ count: 1204, label: "Purchases", stream: "orders" }]);
  assert.deepEqual(outcome.primary, { href: "/explore?connection=conn_1", label: "Open records" });
  assert.equal(outcome.secondary?.label, "Add another data source");
  const html = await markup(outcome);
  assert.match(html, /<h1[^>]*>Amazon records were copied<\/h1>/);
  assert.match(html, /href="\/data-sources\/conn_1\/orders"/);
  assert.match(visibleText(html), /Purchases\s*1,204 records/);
  assert.match(visibleText(html), /DataConnect checks Amazon about every hour\./);
  assert.equal((html.match(/class="[^"]*pdpp-btn\b/g) ?? []).length, 1);
  assert.match(html, /class="rr-g-inline" href="\/data-sources\/add"/);
  assert.doesNotMatch(html, /pdpp-btn--lg/);
});

test("schedule sentence distinguishes hourly, daily, manual, and unknown", () => {
  assert.equal(scheduleSentence("Amazon", hourly), "DataConnect checks Amazon about every hour.");
  assert.equal(scheduleSentence("Amazon", { ...hourly, interval_seconds: 86_400 }), "DataConnect checks Amazon every day.");
  assert.equal(scheduleSentence("Amazon", { ...hourly, interval_seconds: 7200 }), "DataConnect checks Amazon every 2 hours.");
  assert.equal(scheduleSentence("Amazon", { ...hourly, effective_mode: "manual" }), "DataConnect checks Amazon only when you ask.");
  assert.equal(scheduleSentence("Amazon", null), "DataConnect checks Amazon only when you ask.");
  assert.equal(scheduleSentence("Amazon", undefined), null);
  assert.equal(scheduleSentence("Amazon", { ...hourly, ineligibility_reason: "policy" }), null);
});

test("in the desktop app a promised next sync says what it needs, and only a promised one does", () => {
  const needs = /DataConnect checks Amazon about every hour\. It can do that only while your computer is awake and DataConnect is running\. To start it by itself after a restart, turn on “Launch at login” in the DataConnect app, in Settings, under This computer\.$/;
  const here = firstSyncOutcome(status(), "Amazon", { ...withOrders, onThisComputer: true });
  assert.match(String(here.note), needs);
  assert.equal(here.syncsWhileRunning, true);
  for (const other of [
    firstSyncOutcome(status(), "Amazon", withOrders),
    firstSyncOutcome(status(), "Amazon", { ...withOrders, onThisComputer: true, schedule: null }),
    firstSyncOutcome(status(), "Amazon", { ...withOrders, onThisComputer: true, schedule: undefined }),
    firstSyncOutcome(status({ setup_kind: "manual_upload" }), "Amazon", { ...withOrders, onThisComputer: true }),
  ]) {
    assert.doesNotMatch(String(other.note), /Launch at login/);
    assert.equal(other.syncsWhileRunning, undefined);
  }
});

test("a verified import shows what was copied and how to update it", () => {
  const outcome = firstSyncOutcome(status({ setup_kind: "manual_upload" }), "Amazon", withOrders);
  assert.equal(outcome.title, "Import complete.");
  assert.equal(outcome.note, "To add more, import another export. Older and newer exports both work.");
  assert.equal(outcome.primary?.label, "Open records");
});

test("a file sync that found zero records offers to choose a different file", () => {
  const previous = status();
  assert.ok(previous.run);
  const outcome = firstSyncOutcome(status({
    setup_kind: "manual_upload",
    setup_material: { ...previous.setup_material, kind: "manual_upload", present: true },
    status: "draft",
    run: { ...previous.run, records_emitted: 0, status: "succeeded_with_gaps" },
  }), "Archive", { ...noCounts, recordsEmitted: 0, runStatus: "succeeded_with_gaps" });
  assert.equal(outcome.title, "No records were found in this file.");
  assert.deepEqual(outcome.primary, {
    href: "/connect/manual-upload/amazon?connection_id=conn_1",
    label: "Choose a different file",
  });
});

test("a deferred or released first sync still waiting never renders a terminal failure", async () => {
  for (const runStatus of ["deferred", "released"] as const) {
    const current = status();
    assert.ok(current.run);
    assert.ok(current.run.run_id);
    const outcome = firstSyncOutcome(status({
      pending: true, setup_state: "first_sync_failed", run: { ...current.run, status: runStatus },
    }), "Amazon", { ...noCounts, runStatus }, current.run.run_id);
    const html = await markup(outcome);
    assert.match(html, /data-testid="first-sync-running"/);
    assert.doesNotMatch(visibleText(html), /Try again|Nothing was copied|Open records/);
  }
});

test("the requested run never displays the previous run’s records or actions", async () => {
  const html = await markup(firstSyncOutcome(status(), "Amazon", withOrders, "run_next"));
  assert.match(html, /data-testid="first-sync-running"/);
  assert.doesNotMatch(visibleText(html), /records were copied|1,204|Open records|Technical details/);
});

test("a verified empty result, missing evidence, and a failed result read each have their own action", () => {
  const empty = firstSyncOutcome(status({ setup_state: "first_sync_verified_empty" }), "Amazon", noCounts);
  const unverified = firstSyncOutcome(status({ setup_state: "first_sync_unverified_zero" }), "Amazon", noCounts);
  const unavailable = firstSyncOutcome(status(), "Amazon", { ...withOrders, resultUnavailable: true }, "requested");
  assert.deepEqual([empty, unverified, unavailable].map(({ title, primary }) => [title, primary]), [
    ["Nothing was copied from Amazon.", { action: "retry", label: "Try again" }],
    ["DataConnect couldn’t confirm that any Amazon records were saved.", { action: "retry", label: "Try again" }],
    ["We couldn’t show the Amazon result right now.", { href: "/connect/status/conn_1?run_id=requested", label: "Check again" }],
  ]);
  assert.equal(unavailable.secondary?.label, "Open records");
  assert.equal(firstSyncOutcome(status(), "Amazon", { ...noCounts, resultUnavailable: true, hasRetainedRecords: true }).secondary?.label, "Open records");
  assert.equal(firstSyncOutcome(status(), "Amazon", { ...noCounts, resultUnavailable: true }).secondary, undefined);
});

test("the unverified result heading shows the whole sentence without clipping", async (t) => {
  const outcome = firstSyncOutcome(status({ setup_state: "first_sync_unverified_zero" }), "Amazon", noCounts);
  const css = readFileSync(new URL("../../../../../styles/grammar.css", import.meta.url), "utf8");
  const { window } = new JSDOM(`<style>${css}</style>${await markup(outcome)}`);
  t.after(() => window.close());
  const heading = window.document.querySelector("h1");
  assert.ok(heading);
  assert.equal(heading.textContent, "DataConnect couldn’t confirm that any Amazon records were saved");
  const style = window.getComputedStyle(heading);
  assert.equal(style.display, "block");
  assert.equal(style.overflowWrap, "anywhere");
  assert.notEqual(style.overflow, "hidden");
  assert.equal(style.getPropertyValue("-webkit-line-clamp"), "none");
});

test("zero counts, legacy zero yield and missing counts stay unverified without evidence of gaps", () => {
  for (const setup_state of ["active", "first_sync_zero_yield", "first_sync_unverified_missing_counts", "first_sync_unverified_zero"] as const) {
    for (const kinds of [null, [], [{ count: 0, kind: "orders" }]]) {
      const outcome = firstSyncOutcome(status({ setup_state }), "Amazon", { ...noCounts, kinds });
      assert.equal(outcome.kind, "unverified");
      assert.doesNotMatch(JSON.stringify(outcome), /\/explore\?/);
    }
  }
  const retry = firstSyncOutcome(status({ setup_kind: "static_secret", setup_state: "first_sync_unverified_zero", credential: presentCredential }), "Amazon", noCounts);
  assert.deepEqual(retry.primary, { action: "retry", label: "Try again" });
});

test("an empty export can be replaced for the same connection", () => {
  const outcome = firstSyncOutcome(status({ setup_kind: "manual_upload", setup_state: "first_sync_verified_empty" }), "Amazon", noCounts);
  assert.deepEqual(outcome.primary, { href: "/connect/manual-upload/amazon?connection_id=conn_1", label: "Import another file" });
  assert.match(outcome.note ?? "", /found no records/);
});

test("copying distinguishes an admitted run from a wait with no run or incomplete evidence", async () => {
  const queued = firstSyncOutcome(status({ setup_state: "first_sync_pending", run: null }), "Amazon", noCounts);
  const live = status({ setup_state: "first_sync_running", running: true });
  const running = firstSyncOutcome(live, "Amazon", { ...noCounts, pendingSignIn: null, signedIn: true });
  assert.equal(queued.title, "Getting ready to sync Amazon.");
  assert.equal(queued.note, "You can leave this page. DataConnect will keep syncing.");
  assert.equal(running.title, "Syncing Amazon.");
  assert.equal(running.note, "You can leave this page. DataConnect will keep syncing.");
  assert.equal(firstSyncOutcome(live, "Amazon", { ...noCounts, signedIn: true }).note, null);
  assert.equal(firstSyncOutcome(live, "Amazon", { ...noCounts, runStatus: "starting_surface" }).title, queued.title);
  const text = visibleText(await markup(running));
  assert.match(text, /Go to Data sources/);
  assert.match(text, /Stop sync/);
  assert.doesNotMatch(text, /Step 2 of 2/);
});

test("a newly observed sign-in request takes precedence and preserves the exact run", () => {
  const live = status({ setup_state: "first_sync_running", running: true });
  const browser = firstSyncOutcome(live, "Amazon", { ...noCounts, pendingSignIn: "browser" });
  const credentials = firstSyncOutcome(live, "Amazon", { ...noCounts, pendingSignIn: "credentials" });
  assert.deepEqual([browser.title, browser.primary], ["Finish signing in to Amazon", { href: "/sync-history/run_1/stream", label: "Continue sign-in" }]);
  assert.deepEqual([credentials.title, credentials.primary], ["Enter your Amazon sign-in details", { href: "/sync-history/run_1?return_to=status#sign-in-details", label: "Enter sign-in details" }]);
  assert.equal(browser.note, undefined);
});

test("partial: copied and missing groups are visible and the same-account sign-in is primary", async () => {
  const outcome = firstSyncOutcome(status(), "Amazon", { ...withOrders, gaps: [expired, { kind: "note", reason: "nothing_new", severity: "informational" }] });
  assert.equal(outcome.kind, "partial");
  assert.deepEqual(outcome.primary, { href: "/connect/browser-session/amazon?connection_id=conn_1", label: "Sign in again" });
  assert.equal(outcome.secondary?.label, "Open records");
  assert.equal(outcome.missing?.length, 1);
  const html = await markup(outcome);
  const text = visibleText(html).replace(/\s+/g, " ");
  assert.match(text, /Some Amazon records were copied Copied Orders 1,204 records Still missing Returns Amazon asked for a new sign-in\./);
  assert.match(text, /Sign in again Open records Technical details/);
  assert.doesNotMatch(text, /internal_code|Staged stream|Not copied|What went wrong/);
  assert.match(html, /\/sync-history\/run_1\/technical/);
});

test("all streams gapped with zero records still show the partial result", async () => {
  const facts: FirstSyncFacts = {
    ...noCounts,
    gaps: [expired, { ...expired, stream: "orders" }],
    runStatus: "succeeded_with_gaps",
  };
  const auth = firstSyncOutcome(status(), "Amazon", facts);
  assert.equal(auth.kind, "partial");
  assert.equal(auth.collected?.length, 0);
  assert.equal(auth.missing?.length, 2);
  assert.equal(auth.primary?.label, "Sign in again");
  assert.doesNotMatch(visibleText(await markup(auth)), /records were copied|Open records/);

  const retry = firstSyncOutcome(status(), "Amazon", { ...facts, gaps: [retryable, { ...retryable, stream: "orders" }] });
  assert.equal(retry.kind, "partial");
  assert.deepEqual(retry.primary, { href: "/data-sources/amazon?connection_id=conn_1", label: "View data source" });
});

test("a positive partial result with missing gap details keeps a visible warning", () => {
  for (const facts of [{ ...withOrders, gapsTruncated: true }, { ...withOrders, runStatus: "succeeded_with_gaps" as const }]) {
    const outcome = firstSyncOutcome(status(), "Amazon", facts);
    assert.equal(outcome.kind, "partial");
    assert.equal(outcome.primary?.label, "Open records");
    assert.match(outcome.missing?.[0]?.message ?? "", /Some records may be missing/);
  }
});

test("partial: a retry promise needs a runnable schedule, automatic recovery, and no person", () => {
  const expected = "DataConnect will try again when it next checks Amazon.";
  const result = (facts: Partial<FirstSyncFacts>) => firstSyncOutcome(status(), "Amazon", { ...withOrders, now: BEFORE_NEXT_RUN, gaps: [retryable], ...facts });
  assert.equal(result({}).note, expected);
  assert.equal(result({}).primary?.label, "Open records");
  // The same armed rule as every other page: a next run that has passed, or a page that cannot say what time it is, promises nothing.
  assert.equal(result({ now: new Date("2026-12-01T15:00:00Z") }).note, null);
  assert.equal(result({ now: undefined }).note, null);
  for (const schedule of [null, undefined, { ...hourly, enabled: false }, { ...hourly, next_due_at: null }, { ...hourly, human_attention_needed: true }, { ...hourly, ineligibility_reason: "policy" }]) {
    assert.equal(result({ schedule }).note, null);
  }
  assert.equal(result({ gaps: [retryable, expired] }).note, null);
  assert.equal(result({ gaps: [{ ...retryable, recovery_hint: { retryable: true } }] }).note, null);
  assert.equal(result({ gapsTruncated: true }).note, null);
});

test("partial: a retryable gap with no owner action still opens records first", async () => {
  const outcome = firstSyncOutcome(status(), "Amazon", { ...withOrders, gaps: [retryable], schedule: null });
  const text = visibleText(await markup(outcome)).replace(/\s+/g, " ");
  assert.match(text, /Some Amazon records were copied Copied Orders 1,204 records Still missing Returns/);
  assert.match(text, /Open records/);
  assert.doesNotMatch(text, /Try again|Not copied\./i);
});

test("partial: an unknown cause gets one plain sentence and no guessed repair", async () => {
  const outcome = firstSyncOutcome(status(), "Amazon", { ...withOrders, gaps: [{ ...expired, reason: "odd_code" }] });
  assert.equal(outcome.missing?.[0]?.message, "DataConnect couldn’t copy these records.");
  assert.equal(outcome.primary?.label, "Open records");
  assert.doesNotMatch(await markup(outcome), /odd_code|internal_code|Staged stream/);
});

test("repair matches a saved key, password, and export", () => {
  for (const [setup_kind, credential_kind, label, path] of [
    ["static_secret", "api_key", "Enter the key again", "/connect/static-secret/amazon?connection_id=conn_1"],
    ["static_secret", "username_password", "Sign in again", "/connect/static-secret/amazon?connection_id=conn_1"],
    ["manual_upload", null, "Import another file", "/connect/manual-upload/amazon?connection_id=conn_1"],
  ] as const) {
    const outcome = firstSyncOutcome(status({ setup_kind, credential: { ...presentCredential, credential_kind } }), "Amazon", { ...withOrders, gaps: [expired] });
    assert.deepEqual(outcome.primary, { href: path, label });
  }
});

test("authentication, confirmed copy failure, and unknown setup failure name different stages", () => {
  const auth = firstSyncOutcome(failed, "Amazon", { ...noCounts, failureReason: "auth_failed" });
  const copy = firstSyncOutcome(failed, "Amazon", { ...noCounts, signedIn: true });
  const unknown = firstSyncOutcome(failed, "Amazon", noCounts);
  assert.deepEqual([auth.title, copy.title, unknown.title], ["Amazon didn’t accept the sign-in.", "Nothing was copied from Amazon.", "Nothing was copied from Amazon."]);
  assert.deepEqual(auth.primary, { href: "/connect/browser-session/amazon?connection_id=conn_1", label: "Sign in again" });
  assert.deepEqual(copy.primary, { action: "retry", label: "Try again" });
  assert.equal(copy.note, "DataConnect doesn’t know why it stopped.");
  assert.equal(auth.note, null, "the heading is the cause, so the note does not say it again");
  assert.equal(unknown.note, "DataConnect doesn’t know why it stopped.");
  assert.equal(firstSyncOutcome(failed, "Amazon", { ...noCounts, runStatus: "surface_failed" }).note, "Couldn’t open the sign-in page for Amazon.");
  assert.equal(firstSyncOutcome(failed, "Amazon", { ...noCounts, runStatus: "deferred" }).note, "DataConnect was busy with another sign-in.");
});

test("an unexplained stop with no available retry does not promise another sync", async () => {
  const outcome = firstSyncOutcome(failed, "Amazon", {
    ...noCounts,
    manualStart: { admitted: false, reason: "run_already_active", until: null },
  });
  assert.ok(outcome.primary && "href" in outcome.primary, "the person can go to the data source, not start another sync");
  const shown = visibleText(await markup(outcome));
  assert.match(shown, /DataConnect doesn’t know why it stopped/);
  assert.doesNotMatch(shown, /Trying again syncs once more/);
});

test("the run’s typed reason wins over a stale status reason and over text that disagrees with it", () => {
  const stale = { ...failed, last_error: { reason: "auth_failed" } } as unknown as typeof failed;
  const typed = firstSyncOutcome(stale, "Amazon", { ...noCounts, failureReason: "authentication_error" });
  // A DataConnect access fault is not the person's sign-in: no "sign in again", and the save-fault words.
  assert.doesNotMatch(typed.note ?? "", /sign-in/);
  assert.notDeepEqual(typed.primary, { href: "/connect/browser-session/amazon?connection_id=conn_1", label: "Sign in again" });
  // The same page with the stale reason alone still names the sign-in, so the typed run reason is what changed the words.
  const staleOnly = firstSyncOutcome(stale, "Amazon", noCounts);
  assert.notEqual(typed.note, staleOnly.note);
  // Free text from the connector that names a typed-only code cannot stand in for it.
  const spoof = firstSyncOutcome(failed, "Amazon", { ...noCounts, failureReason: "connector_reported_failed", connectorError: { code: "authentication_error", message: "authentication_error" } });
  // The connector gave a code the table has no words for: the page says what the source status says.
  assert.equal(spoof.note, "The last sync stopped. DataConnect couldn’t tell why.");
  // A connector failure with a message and no code gets the same answer the source status gives it.
  const messageOnly = firstSyncOutcome(failed, "Amazon", { ...noCounts, failureReason: "connector_reported_failed", connectorError: "The export page did not load" });
  assert.equal(messageOnly.note, spoof.note);
});

test("a structured service error survives a generic terminal reason without exposing it", async () => {
  const outlet = firstSyncOutcome(failed, "Amazon", {
    ...noCounts, failureReason: "connector_reported_failed",
    connectorError: { code: "upstream_unavailable", message: "Amazon answered 503" },
  });
  assert.equal(outlet.title, "Nothing was copied from Amazon.");
  assert.equal(outlet.note, "Amazon didn’t respond.");
  const html = await markup(outlet);
  assert.doesNotMatch(html, /upstream_unavailable|Amazon answered 503|<details/);
  assert.match(html, /Technical details/);
});

test("a rejected saved key says key and what to check; a rejected password says password", () => {
  for (const [credential_kind, title, note] of [
    ["api_key", "Amazon didn’t accept the key.", "Check that all of the key was copied and that it has not expired."],
    ["username_password", "Amazon didn’t accept the sign-in.", "Check the username and password."],
  ] as const) {
    const outcome = firstSyncOutcome({ ...failed, setup_kind: "static_secret", credential: { ...presentCredential, credential_kind } }, "Amazon", { ...noCounts, failureReason: "credential_rejected" });
    // The heading names the cause, not the stage ("Nothing was copied"); the note is what to check, said once.
    assert.equal(outcome.title, title);
    assert.equal(outcome.note, note);
  }
});

test("a reported refresh claim on a first key sync gives the existing check-details repair", () => {
  const source = { ...failed, setup_kind: "static_secret" as const, credential: { ...presentCredential, credential_kind: "api_key" } };
  const outcome = firstSyncOutcome(source, "Example source", {
    ...noCounts, failureReason: "connector_reported_failed",
    connectorError: { code: null, message: "Synthetic replacement requested.", retryable: false, recovery_hint: "refresh_credentials" },
  });
  assert.equal(outcome.title, "Example source didn’t accept the key.");
  assert.equal(outcome.primary?.label, "Check and try again");
  assert.doesNotMatch(outcome.title + outcome.note, /Synthetic replacement/);
});


test("a wrong password on the very first add reads as wrong details, not a new sign-in", () => {
  const jellyfin = { ...failed, setup_kind: "static_secret" as const, credential: { ...presentCredential, credential_kind: "username_password" } };
  // Both shapes the failed first sign-in arrives in. Only the connector's own
  // refusal says "didn't accept"; a needs-reauth stop claims no cause.
  for (const [facts, title] of [
    [{ ...noCounts, failureReason: "connector_reported_failed", connectorError: { code: null, message: "jellyfin_auth_failed", retryable: false } }, "Jellyfin didn’t accept the sign-in."],
    [{ ...noCounts, failureReason: "session_expired" }, "Jellyfin couldn’t sign in with the username and password."],
  ] as const) {
    const outcome = firstSyncOutcome(jellyfin, "Jellyfin", facts);
    assert.equal(outcome.title, title);
    assert.equal(outcome.note, "Check the username and password.");
    // Back to the filled form for this connection, not a fresh sign-in.
    assert.deepEqual(outcome.primary, { href: "/connect/static-secret/amazon?connection_id=conn_1", label: "Check and try again" });
    assert.doesNotMatch(`${outcome.title} ${outcome.note}`, /asked for a new sign-in|Sign in again/);
  }
});

test("a first key the source refused is wrong details also when the source offers a retry; no connection says what to check", () => {
  const github = { ...failed, setup_kind: "static_secret" as const, credential: { ...presentCredential, credential_kind: "api_key" } };
  const facts = (message: string, retryable: boolean) => ({ ...noCounts, failureReason: "connector_reported_failed", connectorError: { code: null, message, retryable } });
  for (const [message, retryable] of [["github_auth_failed", true], ["github_auth_failed: 401 on /user", false]] as const) {
    const refused = firstSyncOutcome(github, "GitHub", facts(message, retryable));
    assert.equal(refused.title, "GitHub didn’t accept the key.", message);
    assert.equal(refused.note, "Check that all of the key was copied and that it has not expired.", message);
    assert.deepEqual(refused.primary, { href: "/connect/static-secret/amazon?connection_id=conn_1", label: "Check and try again" }, message);
  }
  const offline = firstSyncOutcome(github, "GitHub", facts("HTTP request failed after retry budget was exhausted: fetch failed: getaddrinfo EAI_AGAIN api.github.com", true));
  assert.equal(offline.note, "DataConnect could not reach everything it needed to sync GitHub. Check the internet connection of the computer DataConnect runs on, and any server address you entered for GitHub.");
  assert.equal(offline.primary?.label, "Try again");
});

test("a confirmed stop shows only records storage accepted, and remains distinct from an unrelated cancellation", async () => {
  for (const failureReason of ["owner_cancelled", "owner_cancel_forced"]) {
    const outcome = firstSyncOutcome(failed, "Amazon", { ...withOrders, failureReason });
    assert.equal(outcome.title, "You stopped this sync.");
    assert.equal(outcome.secondary?.label, "Open records");
    // biome-ignore lint/performance/noAwaitInLoops: Check each stop reason against the same rendered contract.
    assert.match(visibleText(await markup(outcome)), /1,204 records/);
  }
  // A cancel DataConnect requested itself is a stop, but not the viewer's.
  const bySystem = firstSyncOutcome(failed, "Amazon", { ...withOrders, failureReason: "system_cancelled" });
  assert.equal(bySystem.title, "This sync was stopped.");
  assert.equal(bySystem.secondary?.label, "Open records");
  const unrelated = firstSyncOutcome(failed, "Amazon", { ...noCounts, runStatus: "cancelled", failureReason: "connector_reported_cancelled" });
  assert.equal(unrelated.title, "Nothing was copied from Amazon.");
  assert.equal(unrelated.secondary, undefined);
});

test("stop asks before stopping and works without a service name", async () => {
  const { StopCopyingQuestion } = await import("./stop-copying.tsx");
  const html = renderToStaticMarkup(createElement(StopCopyingQuestion, { intent: "copy", name: "this data source", onKeepGoing: () => undefined, onStop: () => undefined }));
  assert.match(visibleText(html), /Stop the sync\? DataConnect keeps the records already copied\./);
  assert.match(html, /role="alertdialog"/);
  assert.match(visibleText(html), /Keep going/);
});

test("paused can resume the same connection and disconnected starts fresh", async () => {
  const paused = firstSyncOutcome(status({ setup_state: "paused" }), "Amazon", { ...noCounts, hasRetainedRecords: true });
  const html = await markup(paused);
  assert.match(html, /<form[\s\S]*name="connection_id"[^>]*value="conn_1"[\s\S]*>Resume sync</);
  assert.match(html, /href="\/explore\?connection=conn_1"/);
  const disconnected = firstSyncOutcome(status({ setup_state: "revoked" }), "Amazon", withOrders);
  assert.deepEqual(disconnected.primary, { href: "/data-sources/add/amazon", label: "Set up again" });
  assert.equal(disconnected.secondary?.label, "Open records");
  assert.equal(firstSyncOutcome(status({ setup_state: "revoked" }), "Amazon", noCounts).secondary?.label, "View data source");
});

test("every headline and link renders cleanly without a service name", async () => {
  const variants = [
    [status(), withOrders],
    [status({ setup_kind: "manual_upload" }), withOrders],
    [status(), { ...withOrders, gaps: [expired] }],
    [status({ setup_state: "first_sync_verified_empty" }), noCounts],
    [status(), noCounts],
    [status(), { ...noCounts, resultUnavailable: true }],
    [status({ setup_state: "first_sync_pending" }), noCounts],
    [status({ setup_state: "first_sync_running", running: true }), { ...noCounts, signedIn: true, pendingSignIn: null }],
    [status({ setup_state: "awaiting_browser_login" }), noCounts],
    [status({ setup_state: "awaiting_credential" }), noCounts],
    [failed, noCounts],
    [failed, { ...noCounts, signedIn: true }],
    [failed, { ...noCounts, failureReason: "auth_failed" }],
    [failed, { ...noCounts, runStatus: "surface_failed" }],
    [failed, { ...noCounts, failureReason: "upstream_unavailable" }],
    [failed, { ...withOrders, failureReason: "owner_cancelled" }],
    [status({ setup_state: "paused" }), withOrders],
    [status({ setup_state: "revoked" }), noCounts],
  ] satisfies readonly (readonly [ConnectionSetupStatus, FirstSyncFacts])[];
  for (const [setup, facts] of variants) {
    for (const name of ["", "this data source"]) {
      const outcome = firstSyncOutcome(setup, name, facts);
      // biome-ignore lint/performance/noAwaitInLoops: Render each outcome separately so a failure names its state.
      const html = await markup(outcome, name);
      assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1, outcome.kind);
      assert.doesNotMatch(html, /(?:your|copying|to|for) this data source (?:data|records)|>this data source<|\bundefined\b/i, outcome.kind);
      assert.doesNotMatch(html, /<details/, outcome.kind);
      assert.deepEqual(bannedCopyProblems(html), [], outcome.kind);
      assert.doesNotMatch(visibleText(html), /conn_1|run_1/, outcome.kind);
    }
  }
});

test("the breadcrumb opens the same data source", async () => {
  const html = await markup(firstSyncOutcome(status(), "Amazon", withOrders));
  const nav = html.match(/<nav[\s\S]*?<\/nav>/)?.[0] ?? "";
  assert.match(visibleText(nav), /Data sources\s*\/\s*Amazon/);
  assert.match(nav, /href="\/data-sources\/amazon\?connection_id=conn_1"/);
});

function event(event_type: string, data: SpineEvent["data"], stream_id: SpineEvent["stream_id"] = null): SpineEvent {
  return { event_type, data, stream_id } as SpineEvent;
}

test("copied counts come from accepted batches, never connector emissions", () => {
  const terminal = event("run.completed", { collection_facts: { streams: [{ collected: 300, stream: "orders" }] }, records_accepted: 3 });
  const profile = event("run.batch_ingested", { records_accepted: 1, records_emitted: 90 }, "profile");
  const orders = event("run.batch_ingested", { records_flushed: 2, records_emitted: 200 }, "orders");
  assert.deepEqual(getCopiedKinds([profile, orders, terminal], terminal), [{ count: 1, kind: "profile" }, { count: 2, kind: "orders" }]);
  assert.equal(getCopiedKinds([profile, terminal], terminal), null);
  assert.equal(getCopiedKinds([profile, orders], null), null);
  assert.equal(getCopiedKinds([event("run.batch_ingested", { records_accepted: 3 }), terminal], terminal), null);
  assert.equal(getCopiedKinds([terminal], event("run.failed", { records_emitted: 300 })), null);
});

test("accepted records with known loss show a partial result even without a connector gap", () => {
  const outcome = firstSyncOutcome(status(), "Amazon", {
    ...withOrders,
    recordOutcomes: { permanently_rejected: 2, unaccounted_by_stream: { returns: 3 } },
  });
  assert.equal(outcome.kind, "partial");
  assert.deepEqual(outcome.missing?.map(({ label, message }) => [label, message]), [
    ["Returns", "DataConnect couldn’t copy 3 records."],
    ["Some records", "DataConnect couldn’t save 2 records."],
  ]);
});


test("copying names the service and a paused bookmark names the account", () => {
  const account = status({ display_name: "Work purchases" });
  const running = firstSyncOutcome({ ...account, running: true }, "Amazon", { ...noCounts, signedIn: true });
  const paused = firstSyncOutcome({ ...account, setup_state: "paused" }, "Amazon", noCounts);
  assert.equal(running.title, "Syncing Amazon.");
  assert.equal(paused.title, "Work purchases is paused.");
  assert.equal(paused.note, "Nothing syncs until you resume it. Your records are kept.");
  assert.deepEqual(paused.primary, { action: "resume", label: "Resume sync" });
  const disconnected = firstSyncOutcome({ ...account, setup_state: "revoked" }, "Amazon", noCounts);
  assert.equal(disconnected.title, "Work purchases was disconnected.");
  assert.equal(disconnected.note, "Nothing syncs until you set it up again. Your records are kept.");
});

test("an instance still in setup has no schedule to read, so its page can say what is happening instead of failing", () => {
  assert.equal(scheduleReadApplies(status({ status: "draft" })), false);
  assert.equal(scheduleReadApplies(status({ status: "active" })), true);
  const inSetup = status({ pending: false, running: true, setup_state: "first_sync_running", status: "draft" });
  const outcome = firstSyncOutcome(inSetup, "Amazon", { kinds: null, schedule: undefined });
  assert.equal(outcome.kind, "running");
});

test("a connection waiting on its browser sign-in is told apart from one that is copying", () => {
  assert.equal(awaitsBrowserLogin("awaiting_browser_login"), true);
  assert.equal(awaitsBrowserLogin("first_sync_running"), false);
  assert.equal(awaitsBrowserLogin(undefined), false);
});

test("a browser sign-in only shows a step while the person must act", async () => {
  const needSignIn = firstSyncOutcome(status({ setup_state: "awaiting_browser_login" }), "Amazon", noCounts);
  assert.match(await markup(needSignIn), /Step 1 of 2: Sign in/);

  const running = status({ running: true, setup_state: "first_sync_running" });
  const copying = firstSyncOutcome(running, "Amazon", { ...noCounts, signedIn: true });
  assert.match(await markup(copying), /Syncing Amazon</, "a heading carries no full stop");
  assert.doesNotMatch(await markup(copying), /Syncing Amazon\./);
  assert.doesNotMatch(await markup(copying), /Step [12] of 2/);

  const copyingWithKey = firstSyncOutcome({ ...running, setup_kind: "static_secret" }, "Amazon", noCounts);
  assert.doesNotMatch(await markup(copyingWithKey), /Step [12] of 2/);
});

test("with no app connected, a sync that brought records leads to Connect an app and keeps records quiet", async () => {
  const none = firstSyncOutcome(status(), "Amazon", { ...withOrders, apps: "none" });
  assert.deepEqual(none.primary, { href: "/connect-an-app", label: "Connect an app" });
  assert.deepEqual([none.secondary?.label, none.tertiary?.label], ["Open records", "Add another data source"]);
  const html = await markup(none);
  assert.equal((html.match(/pdpp-btn(?! pdpp-btn--ghost)"/g) ?? []).length, 1);
  // An unknown answer, or a connected app, keeps today's actions.
  for (const apps of [[{ name: "Claude", kinds: ["orders"] }], "elsewhere", null, undefined] as const) {
    const kept = firstSyncOutcome(status(), "Amazon", { ...withOrders, apps });
    assert.deepEqual([kept.primary, kept.secondary?.label, kept.tertiary], [{ href: "/explore?connection=conn_1", label: "Open records" }, "Add another data source", undefined]);
  }
  // No records: no app is relevant yet.
  assert.notDeepEqual(firstSyncOutcome(status({ setup_state: "first_sync_verified_empty" }), "Amazon", { ...noCounts, apps: "none" }).primary, { href: "/connect-an-app", label: "Connect an app" });
});

test("a failure after some records leads with what was copied; one before any says nothing was", () => {
  const some = firstSyncOutcome(failed, "Amazon", { ...withOrders, failureReason: "session_expired" });
  assert.equal(some.title, "Some Amazon records were copied.");
  assert.equal(some.note, "Amazon asked for a new sign-in.");
  const none = firstSyncOutcome(failed, "Amazon", { ...noCounts, failureReason: "session_expired" });
  assert.equal(none.title, "Nothing was copied from Amazon.");
  // A batch reached storage but its total is unproven: do not claim either.
  const unproven = firstSyncOutcome(failed, "Amazon", { ...noCounts, copyingStarted: true });
  assert.equal(unproven.title, "Couldn’t sync Amazon.");
});

test("an unproven first sync says what is known, and its button uses the list row word Try again", () => {
  const zero = firstSyncOutcome(status({ setup_state: "first_sync_unverified_zero" }), "Amazon", noCounts);
  const noCount = firstSyncOutcome(status({ setup_state: "first_sync_unverified_missing_counts" }), "Amazon", noCounts);
  assert.deepEqual([zero.title, noCount.title], ["DataConnect couldn’t confirm that any Amazon records were saved.", "DataConnect couldn’t confirm that any Amazon records were saved."]);
  for (const outcome of [zero, noCount]) {
    // The button is the offer; no sentence tells the person what trying again would do.
    assert.doesNotMatch(outcome.note ?? "", /Trying again|syncs once more/);
    assert.deepEqual(outcome.primary, { action: "retry", label: "Try again" });
    assert.equal(outcome.technical?.label, "Technical details");
  }
});

test("while a sync runs the page offers no filled action and shows what has arrived so far", async () => {
  const live = status({ running: true, setup_state: "first_sync_running", run: { finished_at: null, records_emitted: null, reported_records_emitted: null, run_id: "run_1", started_at: "2026-12-01T10:00:00.000Z", status: "active" } });
  const running = firstSyncOutcome(live, "Amazon", { ...noCounts, signedIn: true, pendingSignIn: null, arrivedSoFar: [{ count: 3, kind: "orders" }] });
  assert.equal(running.primary, null);
  assert.equal(running.collectedLabel, "So far");
  assert.equal(running.collected?.[0]?.count, 3);
  assert.equal(running.progress?.startedAt, "2026-12-01T10:00:00.000Z");
  const html = await markup(running);
  assert.doesNotMatch(html, /pdpp-btn"/);
  assert.match(visibleText(html).replace(/\s+/g, " "), /So far Orders 3 records/);
  assert.match(visibleText(html), /Running for /);
  assert.match(visibleText(html), /You can leave this page/);
  const queued = firstSyncOutcome(status({ setup_state: "first_sync_pending", pending: true }), "Amazon", { ...noCounts, pendingSignIn: null });
  assert.equal(queued.primary, null);
  assert.equal(queued.note, "You can leave this page. DataConnect will keep syncing.");
});

test("a long sync with a browser sign-in does not go back to getting ready when its first events are no longer read", () => {
  const live = status({ setup_kind: "browser_session", running: true, setup_state: "first_sync_running", run: { finished_at: null, records_emitted: null, reported_records_emitted: null, run_id: "run_1", started_at: "2026-12-01T10:00:00.000Z", status: "active" } });
  const title = (facts: Partial<FirstSyncFacts>) => firstSyncOutcome(live, "Amazon", { ...noCounts, timelineComplete: false, ...facts }).title;
  const copying = firstSyncOutcome(live, "Amazon", { ...noCounts, signedIn: true }).title;
  assert.equal(title({ onlyNewestEvents: true }), copying);
  assert.notEqual(title({}), copying, "a timeline that could not be read does not prove the sign-in");
  assert.notEqual(title({ onlyNewestEvents: true, pendingSignIn: "browser" }), copying, "an open question still comes first");
});

test("while a sync goes on, the page says what arrived can be asked about, with a question in the source's own words", async () => {
  const live = status({ running: true, setup_state: "first_sync_running" });
  const streams = [{ name: "profile", display: { label: "Your Uber profile" } }, { name: "trips", display: { label: "Your Uber trips" } }] as FirstSyncFacts["streams"];
  const facts = { ...noCounts, signedIn: true, pendingSignIn: null, streams, arrivedSoFar: [{ count: 1, kind: "profile" }, { count: 12, kind: "trips" }] };
  const text = async (more: Partial<FirstSyncFacts>) => visibleText(await markup(firstSyncOutcome(live, "Uber", { ...facts, ...more }))).replace(/\s+/g, " ");
  const claude = { name: "Claude", kinds: ["profile", "trips"] };
  const withApp = await text({ apps: [claude] });
  assert.match(withApp, /You can ask Claude about these records now\. The rest will follow\./);
  assert.match(withApp, /Try asking What’s new in my Uber trips\?/);
  assert.doesNotMatch(withApp, /Connect an app/);

  const withoutApp = await text({ apps: "none" });
  assert.match(withoutApp, /No app can read these records yet\. Connect one to ask about them while the rest arrives\./);
  assert.doesNotMatch(withoutApp, /Try asking/);
  assert.equal(firstSyncOutcome(live, "Uber", { ...facts, apps: "none" }).secondary?.label, "Connect an app");

  // An app that reads other data sources only cannot answer about this one; an unread app list says nothing.
  assert.match(await text({ apps: "elsewhere" }), /No app can read these records yet/);
  assert.doesNotMatch(await text({ apps: null }), /ask/i);

  // Nothing arrived yet, or a kind its connector gives no words for: no promise and no made-up question.
  assert.doesNotMatch(await text({ apps: [claude], arrivedSoFar: null }), /ask/i);
  assert.doesNotMatch(await text({ apps: [claude], streams: [] }), /Try asking/);

  // An app nobody checked only says its name: the page does not repeat it as a fact.
  assert.match(await text({ apps: [{ ...claude, name: null }] }), /You can ask the app you connected about these records now/);

  // The app may read one kind; more records arrived in another. The question is about the one it can answer.
  assert.match(await text({ apps: [{ name: "Claude", kinds: ["profile"] }] }), /Try asking What’s new in my Uber profile\?/);
  // It may read none of what has arrived: nothing is promised.
  assert.doesNotMatch(await text({ apps: [{ name: "Claude", kinds: ["receipts"] }] }), /ask/i);

  // Two apps: any of them can answer the question, or there is none.
  const two = await text({ apps: [claude, { name: "Codex", kinds: ["profile"] }] });
  assert.match(two, /You can ask your apps about these records now/);
  assert.match(two, /Try asking What’s new in my Uber profile\?/);
  assert.doesNotMatch(await text({ apps: [{ name: "Claude", kinds: ["trips"] }, { name: "Codex", kinds: ["profile"] }] }), /Try asking/);
});

test("what a source notes about its own collection is never offered as something to ask about", async () => {
  const live = status({ running: true, setup_state: "first_sync_running" });
  const kinds = ["coverage_diagnostics", "file_list"];
  const streams = [
    { name: "coverage_diagnostics", display: { label: "Your coverage records" } },
    { name: "file_list", coverage_policy: "inventory_only", display: { label: "Your file list" } },
  ] as FirstSyncFacts["streams"];
  const facts = { ...noCounts, signedIn: true, pendingSignIn: null, streams, arrivedSoFar: kinds.map((kind) => ({ count: 9, kind })) };
  for (const apps of [[{ name: "Claude", kinds }], "none"] as const) {
    assert.equal(firstSyncOutcome(live, "Codex", { ...facts, apps }).askNow, undefined);
  }
});

test("a connector's numbers show how far the sync is; without them the page is as before", async () => {
  const live = status({ running: true, setup_state: "first_sync_running" });
  const facts = { ...noCounts, signedIn: true, pendingSignIn: null };
  const html = await markup(firstSyncOutcome(live, "Amazon", { ...facts, runProgress: { count: 240, total: 1300, minutesLeft: 18 } }));
  assert.match(visibleText(html), /240 of 1,300, about 18 minutes left\./);
  assert.match(html, /aria-valuenow="18"[^>]*role="progressbar"/);
  const without = await markup(firstSyncOutcome(live, "Amazon", facts));
  assert.doesNotMatch(without, /progressbar/);
  assert.equal(without, await markup(firstSyncOutcome(live, "Amazon", { ...facts, runProgress: null })));
  // A run that waits for its sign-in window has not begun to copy.
  assert.equal(firstSyncOutcome(live, "Amazon", { ...facts, runStatus: "starting_surface", runProgress: { count: 1, total: 2, minutesLeft: null } }).progress?.done, null);
});

test("on the person's own computer the page says what leaving needs, for a sync and for an import", () => {
  const live = status({ running: true, setup_state: "first_sync_running" });
  const facts = { ...noCounts, pendingSignIn: null, onThisComputer: true };
  const words = "You can leave this page. Keep your computer awake and DataConnect running.";
  assert.equal(firstSyncOutcome(live, "Amazon", facts).note, words);
  assert.equal(firstSyncOutcome({ ...live, setup_kind: "manual_upload" }, "Amazon", facts).note, words);
  assert.equal(firstSyncOutcome(status(), "Amazon", facts, "run_newer").note, words);
});

test("a finished sync names what the connector says it never copies, apart from what is still missing", async () => {
  const streams = [{ name: "orders", display: { label: "Purchases", detail: "What you bought. Gift receipts are not included." } }] as NonNullable<FirstSyncFacts["streams"]>;
  const worked = await markup(firstSyncOutcome(status(), "Amazon", { ...withOrders, streams }));
  assert.match(visibleText(worked).replace(/\s+/g, " "), /Not included Purchases Gift receipts are not included\./);
  assert.doesNotMatch(worked, /Still missing/);
  const partial = visibleText(await markup(firstSyncOutcome(status(), "Amazon", { ...withOrders, streams, gaps: [retryable] }))).replace(/\s+/g, " ");
  assert.match(partial, /Still missing .*Not included Purchases Gift receipts/);
  assert.doesNotMatch(await markup(firstSyncOutcome(status(), "Amazon", withOrders)), /Not included/);
});

test("an unreadable result says the sync may still have worked", () => {
  const outcome = firstSyncOutcome(status(), "Amazon", { ...noCounts, resultUnavailable: true });
  assert.equal(outcome.title, "We couldn’t show the Amazon result right now.");
  assert.equal(outcome.note, "Your data source may still have synced.");
  assert.deepEqual(outcome.primary, { href: "/connect/status/conn_1", label: "Check again" });
  assert.equal(outcome.secondary, undefined);
});

test("arrived-so-far counts need a complete timeline and a storage count on every batch", () => {
  const batch = (stream_id: string | null, records_accepted: unknown) => ({ event_type: "run.batch_ingested", stream_id, data: { records_accepted } }) as never;
  assert.deepEqual(getArrivedSoFar([batch("orders", 2), batch("orders", 1), batch("returns", 0)], true), [{ count: 3, kind: "orders" }]);
  assert.equal(getArrivedSoFar([batch("orders", 2)], false), null);
  assert.equal(getArrivedSoFar([batch(null, 2)], true), null);
  assert.equal(getArrivedSoFar([], true), null);
});

test("a stop says what was copied before it, from the stored count only", () => {
  const stop = (facts: Partial<FirstSyncFacts>) => firstSyncOutcome(failed, "Amazon", { ...withOrders, failureReason: "owner_cancelled", ...facts });
  assert.equal(stop({}).note, "Copied at least 1,204 records.");
  assert.equal(stop({ kinds: [{ count: 1, kind: "orders" }] }).note, "Copied at least 1 record.");
  const none = stop({ kinds: null, signedIn: true });
  assert.equal(none.title, "You stopped this sync.");
  assert.equal(none.note, "No records were confirmed before the sync stopped.");
});

test("a cut-off timeline cannot show that nothing was copied", () => {
  const known = firstSyncOutcome(failed, "Amazon", { ...noCounts, timelineComplete: true });
  const cutOff = firstSyncOutcome(failed, "Amazon", { ...noCounts, timelineComplete: false });
  const unread = firstSyncOutcome(failed, "Amazon", { kinds: null, schedule: undefined });
  assert.equal(known.title, "Nothing was copied from Amazon.");
  assert.equal(cutOff.title, "Couldn’t sync Amazon.");
  assert.equal(unread.title, "Couldn’t sync Amazon.");
});

test("a failure while saving, or records that are there, cannot show that nothing was copied", () => {
  const complete = { ...noCounts, timelineComplete: true };
  assert.equal(firstSyncOutcome(failed, "Amazon", { ...complete, failureReason: "ingest_storage_full" }).title, "Couldn’t sync Amazon.");
  assert.equal(firstSyncOutcome(failed, "Amazon", { ...complete, hasRetainedRecords: true }).title, "Couldn’t sync Amazon.");
});

test("only a verified empty result says nothing was copied; an unproven zero says none were confirmed", () => {
  for (const setup_state of ["first_sync_unverified_zero", "first_sync_zero_yield", "first_sync_unverified_missing_counts"] as const) {
    assert.equal(firstSyncOutcome(status({ setup_state }), "Amazon", noCounts).title, "DataConnect couldn’t confirm that any Amazon records were saved.");
  }
  assert.equal(firstSyncOutcome(status({ setup_state: "first_sync_verified_empty" }), "Amazon", noCounts).title, "Nothing was copied from Amazon.");
});

test("a first sync cut off by DataConnect closing says so, and names a step only when the page offers it", () => {
  const cut = { ...noCounts, failureReason: "orphaned_started_run" };
  const offered = firstSyncOutcome(failed, "Amazon", cut);
  assert.equal(offered.kind, "failed");
  if (offered.kind === "failed") {
    assert.equal(offered.note, "Sync again to copy the rest.");
    assert.doesNotMatch(offered.note ?? "", /doesn’t know why/);
  }
  const manual = firstSyncOutcome({ ...failed, setup_kind: "manual_upload" }, "Amazon", cut);
  if (manual.kind === "failed") { assert.equal(manual.note, "Import the file again to copy the rest."); }
  const noStep = firstSyncOutcome({ ...failed, setup_kind: "local_device" } as unknown as ConnectionSetupStatus, "Amazon", cut);
  if (noStep.kind === "failed") { assert.equal(noStep.note, "Stopped when DataConnect closed. What it had copied is kept."); }
  // With no cause recorded the sentence stays.
  const unknown = firstSyncOutcome(failed, "Amazon", noCounts);
  if (unknown.kind === "failed") { assert.match(unknown.note ?? "", /doesn’t know why/); }
});

test("a file import says importing, not syncing, and its headings carry no full stop", async () => {
  const live = status({ setup_kind: "manual_upload", setup_state: "first_sync_running", running: true });
  const running = firstSyncOutcome(live, "WhatsApp (chat export)", { ...noCounts, pendingSignIn: null, signedIn: true });
  assert.equal(running.title, "Importing WhatsApp (chat export).");
  assert.equal(running.note, "You can leave this page. DataConnect will keep importing.");
  assert.equal(running.progress?.label, "Importing");
  const queued = firstSyncOutcome(status({ setup_kind: "manual_upload", setup_state: "first_sync_pending", run: null }), "WhatsApp (chat export)", noCounts);
  assert.equal(queued.title, "Getting ready to import WhatsApp (chat export).");
  const text = visibleText(await markup(running));
  assert.match(text, /Importing WhatsApp \(chat export\)(?!\.)/);
  assert.doesNotMatch(text, /Syncing/);
  const done = firstSyncOutcome(status({ setup_kind: "manual_upload" }), "WhatsApp (chat export)", withOrders);
  assert.equal(headingWords(done.title), "Import complete");
  assert.doesNotMatch(visibleText(await markup(done)), /Import complete\./);
  assert.equal(headingWords("Wait..."), "Wait...");
});

test("a first sync that stops on a hinted reason keeps the shared sentence, and the retry unless the server refused a manual start", () => {
  const hinted = (action: string, facts: Partial<FirstSyncFacts> = {}) => firstSyncOutcome(failed, "Amazon", { ...noCounts, failureReason: "connector_reported_failed", connectorError: { code: "some_source_code", message: "x", recovery_hint: { action } } as never, ...facts });
  const ordinary = firstSyncOutcome(failed, "Amazon", noCounts).primary;
  assert.deepEqual(ordinary, { action: "retry", label: "Try again" });
  // A block lifts by waiting and a retry may help: the page's own next step stays beside the sentence.
  const blocked = hinted("upstream_unblock");
  assert.equal(blocked.note, "Amazon blocked this sync.");
  assert.deepEqual(blocked.primary, ordinary);
  // A stop with no button of its own keeps the retry (the server admits a start unless it said otherwise) and links its
  // preferred recovery on the source's page, one step away.
  const noButton: ReadonlyArray<[string, string]> = [
    ["update_selector", "Amazon changed its site, and this data source can’t read it yet."],
    ["retry_on_connector_upgrade", "This data source needs an update before it can sync again."],
    ["not_retriable", "Amazon said this sync can’t succeed by trying again. Nothing for you to do."],
    ["retry_by_runtime", "Amazon asked DataConnect to try again later."],
  ];
  for (const [action, note] of noButton) {
    for (const manualStart of [undefined, { admitted: true as const }]) {
      const outcome = hinted(action, { manualStart });
      assert.equal(outcome.note, note, action);
      assert.deepEqual(outcome.primary, ordinary, `${action}: the retry stays`);
      assert.equal(outcome.secondary?.label, "View data source", `${action}: the preferred recovery is one link away`);
    }
    // The server refused: no retry anywhere, and the person goes to the source's page, for every stop.
    const refused = hinted(action, { manualStart: { admitted: false, reason: "provider_pressure_cooldown", until: null } });
    assert.equal(refused.note, `${note} DataConnect can’t start a sync yet.`, action);
    assert.equal("action" in refused.primary!, false, `${action}: no retry action`);
    assert.equal(refused.primary!.label, "View data source", action);
    // No answer is not an admission: no retry, no promise of one, and the page says it cannot tell yet.
    const unknown = hinted(action, { manualStart: null });
    assert.equal(unknown.note, `${note} DataConnect can’t tell yet whether a sync can start.`, `${action}: unknown`);
    assert.equal("action" in unknown.primary!, false, `${action}: unknown offers no retry`);
    assert.equal(unknown.primary!.label, "View data source", action);
  }
  assert.equal("action" in hinted("upstream_unblock", { manualStart: { admitted: false, reason: "run_already_active", until: null } }).primary!, false, "a blocked stop’s retry also follows the answer");
});

test("a first sync says the retry is coming only while the shared schedule rule says so: armed, unarmed and unavailable", () => {
  const stopped = (facts: Partial<FirstSyncFacts>) => firstSyncOutcome(failed, "Amazon", { ...noCounts, failureReason: "connector_reported_failed", connectorError: { code: "some_source_code", message: "x", recovery_hint: { action: "upstream_unblock" } } as never, ...facts });
  const promise = "Amazon blocked this sync. DataConnect will try again on its own.";
  // Armed: an enabled automatic schedule with a next run still ahead of the time the facts were read.
  assert.equal(stopped({ schedule: hourly, now: BEFORE_NEXT_RUN }).note, promise);
  // Unarmed: no schedule, a paused or ineligible one, one that needs the person, or a next run that has passed.
  for (const schedule of [null, { ...hourly, enabled: false }, { ...hourly, human_attention_needed: true }, { ...hourly, ineligibility_reason: "policy" }, { ...hourly, next_due_at: null }]) {
    assert.equal(stopped({ schedule, now: BEFORE_NEXT_RUN }).note, "Amazon blocked this sync.", JSON.stringify(schedule));
  }
  assert.equal(stopped({ schedule: hourly, now: new Date("2026-12-01T15:00:00Z") }).note, "Amazon blocked this sync.");
  // Unavailable: the schedule read failed (undefined), or the page cannot say when it read: no promise either way.
  assert.equal(stopped({ schedule: undefined, now: BEFORE_NEXT_RUN }).note, "Amazon blocked this sync.");
  assert.equal(stopped({ schedule: hourly }).note, "Amazon blocked this sync.");
  // A stop the scheduler resumes whoever started the run (a busy stop) promises it while the schedule is armed ...
  const busy = (facts: Partial<FirstSyncFacts>) => firstSyncOutcome(failed, "Amazon", { ...noCounts, failureReason: "ingest_endpoint_saturated", ...facts });
  assert.match(busy({ schedule: hourly, now: BEFORE_NEXT_RUN }).note ?? "", /DataConnect will try again on its own\./);
  assert.doesNotMatch(busy({ schedule: null, now: BEFORE_NEXT_RUN }).note ?? "", /on its own/);
  // ... but what started the run is unknown to this page, so a stop that only a scheduled run retries (a save fault) promises nothing.
  const fault = firstSyncOutcome(failed, "Amazon", { ...noCounts, failureReason: "ingest_response_invalid", schedule: hourly, now: BEFORE_NEXT_RUN });
  assert.doesNotMatch(fault.note ?? "", /on its own/);
  // A stop that is never retried (the source said no) promises nothing even with the schedule armed.
  const never = firstSyncOutcome(failed, "Amazon", { ...noCounts, failureReason: "connector_reported_failed", connectorError: { code: "x", message: "x", recovery_hint: { action: "not_retriable" } } as never, schedule: hourly, now: BEFORE_NEXT_RUN });
  assert.doesNotMatch(never.note ?? "", /on its own/);
});


// The server's refusal removes every first-sync control that starts an ordinary manual sync, whichever outcome offers it.
test("the server’s refusal removes the retry from a stopped, a verified-empty, an unverified-empty and an unexplained failed first sync", () => {
  const refused = { admitted: false as const, reason: "provider_pressure_cooldown", until: "2026-12-01T13:30:00Z" };
  const startsASync = (outcome: ReturnType<typeof firstSyncOutcome>) => "action" in (outcome.primary ?? {}) && (outcome.primary as { action?: string }).action === "retry";
  const labels = ["stopped by the person", "verified empty", "unverified zero", "failed with no known cause"];
  const outcomeWith = (label: string, manualStart: FirstSyncFacts["manualStart"]) => {
    const facts: FirstSyncFacts = { ...noCounts, ...(manualStart === undefined ? {} : { manualStart }) };
    switch (label) {
      case "stopped by the person": return firstSyncOutcome(failed, "Amazon", { ...facts, failureReason: "owner_cancelled" });
      case "verified empty": return firstSyncOutcome(status({ setup_state: "first_sync_verified_empty" }), "Amazon", facts);
      case "unverified zero": return firstSyncOutcome(status({ setup_state: "first_sync_unverified_zero" }), "Amazon", facts);
      default: return firstSyncOutcome(failed, "Amazon", facts);
    }
  };
  for (const label of labels) {
    assert.equal(startsASync(outcomeWith(label, refused)), false, `${label}: refused, no retry`);
    assert.equal(startsASync(outcomeWith(label, { admitted: true })), true, `${label}: admitted, the retry stays`);
    assert.equal(startsASync(outcomeWith(label, undefined)), true, `${label}: nothing asked (sample data) withholds nothing`);
    // The server could not say (the read failed, or it left the check for later): nothing promises a start.
    assert.equal(startsASync(outcomeWith(label, null)), false, `${label}: no answer, no retry`);
    assert.match(outcomeWith(label, null).note ?? "", /DataConnect can’t tell yet whether a sync can start\./, `${label}: unknown says so`);
    // The current refusal's own words and time, from the server's answer, not an older stop's explanation.
    const timed = { admitted: false as const, reason: "provider_pressure_cooldown", until: "2026-12-01T13:30:00Z" };
    const facts: FirstSyncFacts = { ...noCounts, manualStart: timed, now: new Date("2026-12-01T13:10:00Z") };
    const said = (label === "stopped by the person" ? firstSyncOutcome(failed, "Amazon", { ...facts, failureReason: "owner_cancelled" })
      : label === "verified empty" ? firstSyncOutcome(status({ setup_state: "first_sync_verified_empty" }), "Amazon", facts)
      : label === "unverified zero" ? firstSyncOutcome(status({ setup_state: "first_sync_unverified_zero" }), "Amazon", facts)
      : firstSyncOutcome(failed, "Amazon", facts)).note ?? "";
    assert.match(said, /DataConnect can sync it again in 20 minutes\./, `${label}: the refusal’s own time`);
  }
});

test("a cooldown’s time on a failed first sync is said in the person’s own language and zone", () => {
  const manualStart = { admitted: false as const, reason: "provider_pressure_cooldown", until: "2026-12-01T13:30:00Z" };
  const german = firstSyncOutcome(failed, "Amazon", { ...noCounts, manualStart, now: new Date("2026-12-01T13:10:00Z"), language: "de-DE", zone: "Europe/Berlin" });
  assert.match(german.note ?? "", /DataConnect can sync it again in 20 Minuten\./);
});

test("a draft that has its credential asks the server before it offers Try again, and an install that no longer verifies shows its reason instead", () => {
  const draft = status({ setup_kind: "static_secret", credential: presentCredential, setup_state: "first_sync_failed", status: "draft" });
  assert.equal(mayOfferRetry(draft), true, "a draft’s retry is a manual start the server may refuse");
  assert.equal(mayOfferRetry({ ...draft, running: true }), false, "nothing to retry while it copies");
  assert.equal(mayOfferRetry({ ...draft, status: "paused" }), false);
  assert.equal(mayOfferRetry({ ...draft, status: "active" }), true);
  const refused = firstSyncOutcome(draft, "Amazon", { ...noCounts, manualStart: { admitted: false, reason: "connector_install_invalid", until: null } });
  assert.equal("action" in (refused.primary ?? {}) && (refused.primary as { action?: string }).action === "retry", false, "no Try again");
  assert.match(refused.note ?? "", /Amazon needs a repair\./);
  const asked = firstSyncOutcome(draft, "Amazon", { ...noCounts, manualStart: { admitted: true } });
  assert.deepEqual(asked.primary, { action: "retry", label: "Try again" });
});

test("a repair the stop needs stays the one button, and an install that must be fixed first is said after it", () => {
  const rejected = { ...failed, setup_kind: "static_secret" as const, credential: { ...presentCredential, credential_kind: "api_key" } };
  const withRefusal = (reason: string) => firstSyncOutcome(rejected, "Amazon", { ...noCounts, failureReason: "credential_rejected", manualStart: { admitted: false, reason, until: null } });
  const invalid = withRefusal("connector_install_invalid");
  assert.equal((invalid.primary as { label?: string }).label, "Check and try again", "the key repair stays the one button");
  assert.match(String((invalid.primary as { href?: string }).href), /static-secret/, "the repair opens the key form");
  assert.match(`${invalid.title} ${invalid.note}`, /didn’t accept (that|the) key/, "the cause stays on the page");
  assert.match(invalid.note ?? "", /Amazon needs a repair\./);
  assert.equal("action" in (invalid.primary ?? {}), false, "no sync is offered");
  // A cooldown is not an install problem: the repair does not start a sync, and its note stays as it was.
  const cooling = withRefusal("provider_pressure_cooldown");
  assert.doesNotMatch(cooling.note ?? "", /needs a repair/);
  assert.equal(cooling.note, firstSyncOutcome(rejected, "Amazon", { ...noCounts, failureReason: "credential_rejected", manualStart: { admitted: true } }).note);
});

test("an install the server will not run says so on a failed first sync, in the current words, with no retry", () => {
  const facts = (reason: string): FirstSyncFacts => ({ ...noCounts, manualStart: { admitted: false, reason, until: null } });
  const invalid = firstSyncOutcome(failed, "Amazon", facts("connector_install_invalid"));
  assert.match(invalid.note ?? "", /Amazon needs a repair\./);
  assert.equal("action" in (invalid.primary ?? {}) && (invalid.primary as { action?: string }).action === "retry", false, "no retry");
  const missing = firstSyncOutcome(failed, "Amazon", facts("connector_not_installed"));
  assert.match(missing.note ?? "", /Amazon needs a repair\./);
});

test("a slow-down on the last try hides no retry once the server admits a manual start, and only the refusal or no answer hides it", () => {
  const slowed = (manualStart: FirstSyncFacts["manualStart"]) => firstSyncOutcome(failed, "Amazon", {
    ...noCounts,
    failureReason: "connector_reported_failed",
    connectorError: { code: "rate_limited", message: "x", retryable: true } as never,
    ...(manualStart === undefined ? {} : { manualStart }),
  });
  assert.deepEqual(slowed({ admitted: true }).primary, { action: "retry", label: "Try again" });
  assert.deepEqual(slowed(undefined).primary, { action: "retry", label: "Try again" });
  assert.notDeepEqual(slowed({ admitted: false, reason: "run_already_active", until: null }).primary, { action: "retry", label: "Try again" });
  assert.notDeepEqual(slowed(null).primary, { action: "retry", label: "Try again" }, "no answer is not an admission");
});

test("a refused saved sign-in names what to put in again, by what the source saved", () => {
  const manualStart = { admitted: false as const, reason: "credential_rejected", until: null };
  for (const [credential_kind, words] of [["api_key", "until you enter the key again."], ["username_password", "until you enter your sign-in details again."]] as const) {
    const source = { ...failed, credential: { captured_at: null, credential_kind, present: true, rotated_at: null } };
    assert.ok(firstSyncOutcome(source, "Amazon", { ...noCounts, manualStart }).note?.includes(words), credential_kind);
  }
});
