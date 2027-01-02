// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// When a source may start by itself, read from its stored runs. The scheduler and the page both ask this one function,
// so these cases are the product's rule; the tests beside the scheduler, boot and the page prove they use it.

import assert from "node:assert/strict";
import test from "node:test";
import { CRASH_WAITS_MS, type SourceCredential, type SourceRun, sourceHold } from "../lib/source-hold.ts";

const MIN = 60_000;
const NOW = Date.parse("2026-12-24T18:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * MIN).toISOString();

let nextRun = 0;
function run(over: Partial<SourceRun> = {}): SourceRun {
  nextRun += 1;
  return {
    askedPerson: false,
    askedUnanswered: false,
    completedAt: ago(1),
    connectorError: null,
    continuation: null,
    endedBy: null,
    failureReason: null,
    knownGaps: [],
    recoveryOnly: false,
    runId: `run_${nextRun}`,
    startedAt: ago(2),
    status: "succeeded",
    terminalReason: null,
    ...over,
  };
}
const good = run();
const failed = run({ status: "failed", terminalReason: "connector_reported_failed" });
const CUT = { status: "abandoned", terminalReason: "controller_terminated_before_run_finished" } as const;
const crash = (minutes = 1) => run({ ...CUT, completedAt: ago(minutes), endedBy: "crash" });
const closed = run({ ...CUT, endedBy: "close" });
const cutBeforeTheUpdate = run(CUT);
const asked = run({
  knownGaps: [{ kind: "interaction_required", reason: "interaction_timeout" }],
  status: "failed",
  terminalReason: "connector_reported_failed",
});
const cutWhileAsking = run({ ...CUT, endedBy: "close", terminalReason: "controller_terminated_while_awaiting_owner_interaction" });
const refused = (startedMinutesAgo = 2) =>
  run({
    connectorError: { code: "credential_rejected", message: "no" },
    startedAt: ago(startedMinutesAgo),
    status: "failed",
    terminalReason: "connector_reported_failed",
  });
const KEY: SourceCredential = { kind: "api_key", usable: true };
const LOGIN: SourceCredential = { kind: "username_password", usable: true };

const hold = (runs: SourceRun[], credential: SourceCredential | null = null) => sourceHold(runs, credential, NOW);
/** What the source waits for: "start", "start marked", "time" or the reason it waits for the person. */
function waits(runs: SourceRun[], credential: SourceCredential | null = null): string {
  const found = hold(runs, credential);
  if (found.start === "now") {
    return found.marked ? "start marked" : "start";
  }
  return found.start === "later" ? "time" : found.reason;
}

test("a source with no runs, or whose runs end in the ordinary way, is not held", () => {
  assert.equal(waits([]), "start");
  assert.equal(waits([good]), "start");
  assert.equal(waits([failed, failed, failed, failed]), "start", "the schedule's back-off handles failures");
});

test("a source whose sync crashes DataConnect waits 5 minutes, then 30, then for the person", () => {
  assert.deepEqual(CRASH_WAITS_MS, [5 * MIN, 30 * MIN]);
  const first = crash(4);
  assert.deepEqual(hold([first, good]), {
    at: NOW + MIN,
    crashes: 1,
    marked: true,
    reason: "crashed",
    runId: first.runId,
    start: "later",
  });
  assert.equal(waits([crash(5), good]), "start marked");
  assert.equal(waits([crash(29), crash(60), good]), "time");
  assert.equal(waits([crash(30), crash(60), good]), "start marked");
  const third = crash(9000);
  assert.deepEqual(hold([third, crash(9100), crash(9200)]), {
    crashes: 3,
    reason: "crashed",
    runId: third.runId,
    start: "person",
  });
});

test("only a run that ends another way clears the crashes", () => {
  assert.equal(waits([good, crash(), crash(), crash()]), "start");
  assert.equal(waits([failed, crash(), crash()]), "start");
  for (const between of [closed, cutBeforeTheUpdate, run({ status: "skipped" }), run({ completedAt: null, status: "running" }), run({ status: "cancelled", terminalReason: "owner_cancelled" })]) {
    assert.equal(waits([crash(), between, crash(), between, crash(), good]), "crashed", `${between.status} is passed over`);
  }
});

test("closing DataConnect during a sync, however often, is not a crash", () => {
  assert.equal(waits([closed, closed, closed, closed, closed, good]), "start");
  assert.equal(waits([cutBeforeTheUpdate, cutBeforeTheUpdate, cutBeforeTheUpdate]), "start", "runs cut before the update");
});

test("a clock reset clears a future crash delay but cannot answer a question", () => {
  assert.equal(waits([crash(-120), good]), "start");
  assert.equal(waits([crash(-120), crash(-150), crash(-180), good]), "start");
  const question = run({ ...asked, completedAt: ago(-120) });
  assert.equal(waits([question, good]), "asked");
  assert.equal(waits([good, question]), "start");
  assert.equal(waits([{ ...question, savedSinceRun: true }], LOGIN), "start");
  assert.equal(waits([{ ...refused(), completedAt: ago(-60) }, refused()], KEY), "key_refused");
  assert.equal(waits([{ ...good, completedAt: ago(-60) }, crash(1)]), "start");
  assert.equal(waits([run({ ...cutWhileAsking, completedAt: ago(-120) })]), "asked_cut");
  assert.equal(waits([crash(-120), crash(1), good]), "time", "what ended since still counts");
});

test("a source that asked and got no answer waits for the person, also when a restart cut it", () => {
  assert.equal(waits([asked, good]), "asked");
  assert.equal(waits([run({ askedPerson: true, askedUnanswered: true, status: "failed" }), good]), "asked");
  assert.equal(waits([run({ status: "failed", terminalReason: "assistance_timed_out" })]), "asked");
  assert.equal(waits([cutWhileAsking, good]), "asked_cut");
  assert.equal(waits([closed, run({ status: "skipped" }), asked]), "asked", "what came after ended nothing");
  assert.equal(waits([run({ askedPerson: true }), good]), "start", "an answered question holds nothing");
  assert.equal(waits([good, asked]), "start", "a finished sync ends the wait");
  assert.equal(waits([run({ askedPerson: true, askedUnanswered: true })]), "start", "it got everything without the answer");
});

test("a connector that ends its own sync as cancelled is judged like any other run", () => {
  assert.equal(waits([run({ ...asked, status: "cancelled", terminalReason: "connector_reported_cancelled" })]), "asked");
});

test("a rejected sign-in survives a failed or interrupted manual try until the owner signs in", () => {
  const refusal = run({ connectorError: { code: "account_login_failed" }, status: "failed" });
  for (const attempt of [failed, crash(10)]) {
    assert.deepEqual(hold([attempt, refusal], LOGIN),
      { crashes: 0, reason: "sign_in_repair", runId: refusal.runId, start: "person" });
  }
  assert.equal(waits([good, refusal], LOGIN), "start");
  assert.equal(waits([{ ...refusal, savedSinceRun: true }], LOGIN), "start");
  assert.equal(waits([run({ failureReason: "authentication_error", status: "failed" })]), "start");
  assert.equal(waits([run({ connectorError: { code: "http_403" }, status: "failed" })]), "start");
});

test("a sync that signed in and saved some of its streams ends the wait for a sign-in", () => {
  const refusal = run({ connectorError: { code: "account_login_failed" }, status: "failed" });
  const oneStreamFailed = (commitStatus: string | null) =>
    run({ commitStatus, connectorError: { code: "stream_collection_failed" }, status: "failed" });
  for (const before of [refusal, asked]) {
    assert.equal(waits([oneStreamFailed("partially_committed"), before], LOGIN), "start");
    assert.equal(waits([oneStreamFailed("committed"), before], LOGIN), "start");
    assert.notEqual(waits([oneStreamFailed("not_committed"), before], LOGIN), "start", "nothing was saved");
    assert.notEqual(waits([oneStreamFailed(null), before], LOGIN), "start", "a run stored before this was kept");
    assert.notEqual(waits([{ ...failed, commitStatus: "committed" }, before], LOGIN), "start", "another failure");
  }
  const askedAgain = { ...oneStreamFailed("partially_committed"), askedPerson: true, askedUnanswered: true };
  assert.equal(waits([askedAgain, good], LOGIN), "asked", "its own open question still counts");
});

test("a sign-in repair holds from a typed gap, never from text", () => {
  const repair = (action: string, over: Partial<SourceRun> = {}) =>
    run({ knownGaps: [{ recovery_hint: { action } }], status: "failed", ...over });
  assert.equal(waits([repair("manual_action_required")]), "sign_in_repair");
  assert.equal(waits([repair("refresh_credentials")], LOGIN), "sign_in_repair");
  assert.equal(waits([repair("refresh_credentials", { savedSinceRun: true })], LOGIN), "start", "a sign-in saved since repairs it");
  assert.equal(waits([repair("unknown")]), "start");
  assert.equal(waits([repair("manual_action_required", { status: "succeeded" })]), "start");
  const text = run({
    connectorError: { code: "http_403", message: "403 forbidden: session_required" },
    failureReason: "upstream said 403 forbidden",
    status: "failed",
  });
  assert.equal(waits([text, text, text]), "start");
});

test("a saved key that is refused twice in a row waits for a new key, which starts it again", () => {
  assert.equal(waits([refused(), good], KEY), "start", "once may be chance");
  assert.equal(waits([refused(5), refused(50)], KEY), "key_refused");
  assert.equal(waits([refused(5), good, refused(50)], KEY), "start");
  assert.equal(waits([refused(5), refused(50)].map((row) => ({ ...row, savedSinceRun: true })), KEY), "start", "a new key");
  assert.equal(waits([refused(5), { ...refused(50), savedSinceRun: true }], KEY), "start", "only one run used this key");
  assert.equal(waits([refused(5), closed, refused(50)], KEY), "key_refused");
});

test("a sign-in source that a service turns away twice is not held: it may be a block or a rate limit", () => {
  const hint = run({ connectorError: { message: "blocked", recovery_hint: "refresh_credentials" }, status: "failed" });
  assert.equal(waits([hint, hint, hint], LOGIN), "start");
  assert.equal(waits([hint, hint, hint]), "start", "nothing saved");
  assert.equal(waits([hint, hint], KEY), "key_refused");
});

test("a source without the key it needs waits for it, whatever its runs say", () => {
  const missing: SourceCredential = { kind: null, usable: false };
  assert.deepEqual(hold([good], missing), { crashes: 0, reason: "key_missing", runId: null, start: "person" });
  assert.equal(waits([], { ...KEY, usable: false }), "key_missing");
});

const noDisplay = (over: Partial<SourceRun> = {}) => run({ failureReason: "private_display_unavailable", status: "failed", ...over });
const holdHere = (runs: SourceRun[], displayMissing: boolean) => sourceHold(runs, null, NOW, displayMissing ? "missing" : "needed");

test("a background sync refused for want of a private display waits for the person until there is one", () => {
  const refusedRun = noDisplay();
  const waiting = { crashes: 0, reason: "display_missing", runId: refusedRun.runId, start: "person" };
  assert.deepEqual(holdHere([refusedRun], true), waiting);
  assert.deepEqual(holdHere([good, refusedRun], true), waiting, "a sync the person started does not bring a display");
  assert.deepEqual(holdHere([crash(), refusedRun], true), waiting, "no try that would be refused again");
  assert.equal(holdHere([refusedRun], false).start, "now", "Xvfb was installed");
  assert.equal(holdHere([good, failed], true).start, "now", "a source that was never refused needs no display");
  const fromTheEvent = noDisplay({ failureReason: null, terminalReason: "private_display_unavailable" });
  assert.equal(holdHere([fromTheEvent], true).start, "person");
});

test("a display program that is installed but does not start ends the tries after two, until a sync succeeds", () => {
  assert.equal(holdHere([noDisplay(), good], false).start, "now");
  const twice = [noDisplay(), noDisplay()];
  assert.equal(waits(twice), "display_missing");
  assert.equal(waits([good, ...twice]), "start");
});

test("a source whose connector opens no browser any more waits for no display, however often it was refused", () => {
  const twice = [noDisplay(), noDisplay()];
  assert.deepEqual(sourceHold(twice, null, NOW, "not_needed"), { marked: false, start: "now" });
  assert.equal((sourceHold([asked, ...twice], null, NOW, "not_needed") as { reason?: string }).reason, "asked");
});

test("a source that waits for the person for another reason keeps that reason", () => {
  assert.equal((holdHere([asked, noDisplay()], true) as { reason?: string }).reason, "asked");
});


test("a full disk does not hold a source: once there is space, its next scheduled sync goes on", () => {
  const full = run({ status: "failed", failureReason: "ingest_storage_full" });
  assert.equal(waits([full, good]), "start");
  assert.equal(waits([full, full, good]), "start");
});
