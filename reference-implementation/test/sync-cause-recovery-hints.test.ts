// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { isUnknownStop, resolveSyncCause, retryPendingForRun, UNRECOGNISED_REASON_STOP, unknownSyncStop } from "../lib/sync-cause.ts";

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
  assert.equal(changed.sentence, "Jellyfin changed its site, and this data source can't read it yet.");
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
  assert.equal(notRetriable.sentence, "Jellyfin said this sync can't succeed by trying again. Nothing for you to do.");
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
  assert.equal(gaps("not_retriable").sentence, "Jellyfin said this sync can't succeed by trying again. Nothing for you to do.");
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
  assert.equal(none.sentence, unknownSyncStop("Jellyfin"));
  assert.equal(failed(undefined).sentence, unknownSyncStop("Jellyfin"));
});

test("the unrecognised stop promises no retry: the scheduler does not retry a reason the connector reported", () => {
  const { stop } = failed({ code: "some_new_source_code" });
  assert.equal(stop?.connectorTerminal, true);
  assert.equal(stop?.retry, false);
});
