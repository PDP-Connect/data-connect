// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { isSignInPageUnexpected, isUnknownStop, resolveSyncCause, retryPendingForRun, UNRECOGNISED_REASON_STOP, unknownSyncStop } from "../lib/sync-cause.ts";

const failed = (connector_error: unknown) => resolveSyncCause({ reason: "connector_reported_failed", connector_error }, "Jellyfin");
const hinted = (action: string) => failed({ code: "some_source_code", message: "x", recovery_hint: { action } });

test("a declared upstream_unblock says the site blocked the sync, and a retry may help", () => {
  const cause = hinted("upstream_unblock");
  assert.equal(cause.sentence, "Jellyfin blocked this sync.");
  assert.equal(cause.known, true);
  assert.equal(cause.stop?.button, true);
  assert.equal(cause.stop?.retryWhenArmed, true);
  // The retry is promised whoever started the run, but only while a schedule is armed on the source's newest run.
  const armed = { retryArmed: true, lastRunId: "run_1" };
  assert.equal(retryPendingForRun(armed, "run_1", "manual", cause.stop), true);
  assert.equal(retryPendingForRun(armed, "run_1", "manual"), false);
  assert.equal(retryPendingForRun({ retryArmed: false, lastRunId: "run_1" }, "run_1", "scheduled", cause.stop), false);
});

test("update_selector and retry_on_connector_upgrade need an update, and offer no retry", () => {
  const changed = hinted("update_selector");
  assert.equal(changed.sentence, "Jellyfin changed its site, and this data source can’t read it yet.");
  const needsUpdate = hinted("retry_on_connector_upgrade");
  assert.equal(needsUpdate.sentence, "This data source needs an update before it can sync again.");
  for (const cause of [changed, needsUpdate]) {
    assert.equal(cause.stop?.needsUpdate, true);
    assert.equal(cause.stop?.button, false);
    assert.equal(cause.stop?.retry, false);
    assert.doesNotMatch(cause.sentence, /recognise/);
  }
});

test("a hint given as a bare string is read the same as one given as { action }", () => {
  assert.equal(failed({ code: "x", recovery_hint: "update_selector" }).sentence, hinted("update_selector").sentence);
});

test("not_retriable and retry_by_runtime have their own words for any code, and offer no step", () => {
  const notRetriable = failed({ code: "some_unlisted_code", recovery_hint: { action: "not_retriable" } });
  assert.equal(notRetriable.sentence, "Jellyfin said this sync can’t succeed by trying again. Nothing for you to do.");
  assert.equal(notRetriable.stop?.retry, false);
  assert.equal(notRetriable.stop?.button, false);
  const byRuntime = failed({ code: "some_unlisted_code", recovery_hint: { action: "retry_by_runtime" } });
  assert.equal(byRuntime.sentence, "Jellyfin asked DataConnect to try again later.");
  // The runtime retry is promised only through the shared "on its own" sentence, which the page says while one is armed.
  assert.equal(byRuntime.stop?.retry, true);
  assert.equal(byRuntime.stop?.button, false);
  for (const cause of [notRetriable, byRuntime]) {
    assert.equal(cause.known, true);
    assert.equal(cause.action, null);
    assert.equal(cause.needsPerson, false);
    assert.equal(cause.unrecognised, undefined);
    assert.doesNotMatch(cause.sentence, /recognise|know why/);
  }
  // Text that would name a sign-in does not override the declared hint.
  const signInText = failed({ code: "auth_failed", recovery_hint: { action: "not_retriable" } });
  assert.equal(signInText.sentence, notRetriable.sentence);
  assert.equal(signInText.action, null);
});

test("the source's own refresh_credentials promises no more than a try, because a block sends it too", () => {
  const cause = failed({ message: "HTTP 403", recovery_hint: "refresh_credentials" });
  assert.equal(cause.sentence, "Jellyfin didn’t let DataConnect in. Signing in again may help.");
  assert.equal(cause.action, "Sign in again");
  assert.equal(cause.needsPerson, true);
});

test("hints inside the gaps array are read as they are on the error", () => {
  const gaps = (action: string) => resolveSyncCause({ connector_error: [{ kind: "run_failed", recovery_hint: { action } }] }, "Jellyfin");
  const signIn = gaps("refresh_credentials");
  assert.equal(signIn.sentence, "Jellyfin asked for a new sign-in.");
  assert.equal(signIn.action, "Sign in again");
  assert.equal(signIn.known, true);
  const step = gaps("manual_action_required");
  assert.equal(step.sentence, "Jellyfin is waiting for you to finish a step.");
  assert.equal(step.needsPerson, true);
  assert.equal(gaps("update_selector").stop?.needsUpdate, true);
  assert.equal(gaps("not_retriable").sentence, "Jellyfin said this sync can’t succeed by trying again. Nothing for you to do.");
});

test("a manual step hint keeps the sign-in action when the source's code names an ended session", () => {
  for (const code of ["meta_session_required", "jellyfin_session_failed", "session_expired", "service_session_inactive"]) {
    const cause = failed({ code, message: "x", recovery_hint: { action: "manual_action_required" } });
    assert.equal(cause.sentence, "Jellyfin asked for a new sign-in.", code);
    assert.equal(cause.action, "Sign in again", code);
  }
  // Any other code keeps the step's own words.
  assert.equal(hinted("manual_action_required").sentence, "Jellyfin is waiting for you to finish a step.");
});

test("a hint outside the closed vocabulary, and unknown, say nothing", () => {
  assert.equal(failed({ code: "x", recovery_hint: { action: "unknown" } }).unrecognised, true);
  assert.equal(failed({ code: "x", recovery_hint: { action: "made_up" } }).unrecognised, true);
});

test("a sign-in identifier in the message is read when the code is not an identifier", () => {
  const cause = failed({ code: "Auth Failed!", message: "jellyfin_auth_failed" });
  assert.equal(cause.credentialRejected, true);
  assert.equal(cause.action, "Sign in again");
  // Prose that merely contains one is not an identifier.
  const prose = failed({ message: "the previous error was x_auth_failed in the log" });
  assert.equal(prose.credentialRejected, undefined);
  assert.equal(prose.unrecognised, true);
});

test("a source that gave a reason is unrecognised; one that gave nothing is unknown", () => {
  const given = failed({ code: "some_new_source_code" });
  assert.equal(given.sentence, UNRECOGNISED_REASON_STOP);
  assert.equal(given.unrecognised, true);
  assert.equal(given.reasonGiven, "some_new_source_code");
  assert.equal(isUnknownStop(given.stop!), true);
  // A message is never shown as the reason, even when it looks like an identifier.
  assert.equal(failed({ message: "some_message_id" }).reasonGiven, undefined);
  // Fields other than code and message are not the source giving a reason.
  const none = failed({ reason: "x", cause: "y" });
  assert.equal(none.unrecognised, undefined);
  assert.equal(none.sentence, unknownSyncStop());
  assert.equal(failed(undefined).sentence, unknownSyncStop());
});

test("the unrecognised stop promises no retry: the scheduler does not retry a reason the connector reported", () => {
  const { stop } = failed({ code: "some_new_source_code" });
  assert.equal(stop?.connectorTerminal, true);
  assert.equal(stop?.retry, false);
});

test("a refused sign-in is said whatever detail the source puts behind its code", () => {
  for (const message of ["reddit_auth_failed: 401 on /api/v1/me", "example_live_auth_failed: http 401", "whoop_http_401: /v1/profile", "notion_auth_failed"]) {
    const cause = failed({ message, retryable: false });
    assert.equal(cause.sentence, "Jellyfin didn’t accept the sign-in.", message);
    assert.equal(cause.action, "Sign in again", message);
    assert.equal(cause.credentialRejected, true, message);
    assert.equal(cause.reasonGiven, undefined, `${message}: a message is never shown`);
  }
  // Another code in front, or a code further in, is not the source's own answer.
  for (const message of ["example_http_403: auth_failed_later", "note: jellyfin_auth_failed: 401", "jellyfin_http_4010: x"]) {
    assert.equal(failed({ message, retryable: false }).credentialRejected, undefined, message);
  }
});

test("a refused sign-in the source marks retryable keeps the retry and says what to check", () => {
  const cause = failed({ message: "github_auth_failed", retryable: true });
  assert.equal(cause.sentence, "Jellyfin didn’t accept the sign-in this time. If it happens again, check the sign-in details you saved.");
  assert.equal(cause.action, "Try again");
  assert.equal(cause.needsPerson, false);
  // A declared hint still decides alone.
  assert.equal(failed({ message: "github_auth_failed", retryable: true, recovery_hint: { action: "not_retriable" } }).stop?.retry, false);
});

test("a connection that failed before any service answered says to check the connection", () => {
  const words = "DataConnect could not reach everything it needed to sync Jellyfin. Check the internet connection of the computer DataConnect runs on, and any server address you entered for Jellyfin.";
  for (const message of [
    "HTTP request failed after retry budget was exhausted: fetch failed: getaddrinfo ENOTFOUND api.example.test",
    "HTTP request failed after retry budget was exhausted: fetch failed: getaddrinfo EAI_AGAIN api.example.test [endpoint /me]",
    "fetch failed",
    "fetch failed [endpoint /v1/me]",
    "connect ETIMEDOUT 192.0.2.1:443",
    "fetch failed: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)",
    "page.goto: net::ERR_INTERNET_DISCONNECTED at https://example.test/",
    "page.goto: net::ERR_NAME_NOT_RESOLVED at https://example.test/",
    "page.goto: net::ERR_NETWORK_CHANGED at https://example.test/",
    "page.goto: net::ERR_CONNECTION_CLOSED at https://example.test/",
  ]) for (const retryable of [true, false]) {
    const cause = failed({ message, retryable });
    assert.equal(cause.sentence, words, message);
    assert.equal(cause.action, "Try again", message);
    assert.equal(cause.needsPerson, false, message);
  }
  // A page that was slow, or a part the source itself could not get, is not the connection.
  for (const message of ["page.waitForSelector: Timeout 30000ms exceeded", "batch detail fetch failed (http 500)", "ics_fetch_failed"]) {
    assert.equal(failed({ message }).unrecognised, true, message);
  }
});

test("a USAA sign-in page without its first field is known in both ways Playwright writes a selector", () => {
  const message = (field: string) =>
    `page.waitForSelector: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator(${field}) to be visible\n`;
  // Playwright 1.65 puts the selector in quotes.
  assert.equal(isSignInPageUnexpected("usaa_session_failed", message(`'input[name="memberId"]'`)), true);
  assert.equal(isSignInPageUnexpected("usaa_session_failed", message(`input[name="memberId"]`)), true);
  assert.equal(isSignInPageUnexpected("usaa_session_failed", message(`'input[name="password"]'`)), false);
});

test("a maintenance page that never showed sign-in calls for a later try", () => {
  const message = `page.waitForSelector: Timeout 30000ms exceeded.
waiting for locator(input[name="memberId"]) to be visible
The service is down for scheduled maintenance.`;
  const cause = resolveSyncCause({
    reason: "sign_in_page_unexpected",
    connector_error: { code: "usaa_session_failed", message, recovery_hint: "refresh_credentials" },
  }, "The service");
  assert.equal(cause.unavailable, true);
  assert.equal(cause.needsPerson, false);
  assert.equal(cause.action, "Try again");
  assert.equal(isSignInPageUnexpected("usaa_session_failed", message), false);
});

test("a gap that needs a new sign-in wins over another stream's outage", () => {
  const cause = resolveSyncCause({ connector_error: [
    { stream: "photos", reason: "upstream_unavailable" },
    { stream: "messages", reason: "auth_failed", recovery_hint: { action: "refresh_credentials" } },
  ] }, "The service");
  assert.equal(cause.needsPerson, true);
  assert.equal(cause.action, "Sign in again");
});

test("a prefixed sign-in refusal means the same thing in a single gap and a gap list", () => {
  const gap = { stream: "messages", reason: "example_auth_failed" };
  const outage = { stream: "photos", reason: "upstream_unavailable" };
  const alone = resolveSyncCause({ connector_error: [gap] }, "The service");
  assert.equal(alone.needsPerson, true);
  assert.equal(alone.action, "Sign in again");
  assert.equal(alone.credentialRejected, true);
  assert.deepEqual(alone, resolveSyncCause({ connector_error: [outage, gap] }, "The service"));
});

test("an explicit sign-in refusal wins over incidental maintenance text", () => {
  for (const error of [
    {
      code: "auth_failed",
      message: "Sign-in rejected after the maintenance page cleared.",
      recovery_hint: { action: "refresh_credentials" },
    },
    { message: "example_auth_failed: Sign-in rejected after the maintenance page cleared." },
  ]) {
    const cause = resolveSyncCause({ connector_error: error }, "The service");
    assert.equal(cause.credentialRejected, true);
    assert.equal(cause.action, "Sign in again");
  }
});


test("a typed storage-full error names the disk and offers only a user retry", () => {
  for (const reason of ["ENOSPC", "SQLITE_FULL", "ingest_storage_full"]) {
    const cause = resolveSyncCause({ reason }, "Example");
    assert.match(cause.sentence, /no free disk space.*Free some space, then try again/);
    assert.equal(cause.stop?.retry, false);
    assert.equal(cause.stop?.button, true);
  }
  const textOnly = resolveSyncCause({ reason: "ingest_retries_exhausted", error: "ENOSPC" }, "Example");
  assert.doesNotMatch(textOnly.sentence, /no free space/);
});
