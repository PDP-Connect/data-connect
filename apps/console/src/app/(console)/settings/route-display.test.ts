// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attentionSentence,
  expiryLine,
  hasCurrentRouteProof,
  routeCheckPassed,
  journalUnreadableWarning,
  listedRoutes,
  proofLine,
  recheckDelay,
  routeAttention,
  routeCardProofLine,
  routeHeadline,
  routeSentence,
  CHECKING_LINE,
  needsActionSentence,
  routePortNote,
  STOPPED_SENTENCE,
  stoppedSentence,
  TEMPORARY_STOPPED_SENTENCE,
  type RouteDisplayInput,
} from "./route-display.ts";
import { diedRoute, projectCatalogFixture, projectRouteFixture } from "./real-gozar-shapes.fixture.ts";

const PERSON = { language: "en-US", zone: 0 } as const;

// Values copied from the secret-free /v1/owner/reachability/state snapshots of
// the packaged native walk (plan050 evidence state-snapshots-run2.jsonl, same
// handle): the server moved the lifecycle to "stale" at validUntil while the
// route view kept status "verified"; after Stop the route was released with
// cleanup confirmed while the lifecycle phase read "unknown".
const staleRoute: RouteDisplayInput = {
  state: "usable", routeState: "verified", cleanup: { state: "none" },
  verification: {
    status: "verified", vantage: "public", observedAt: "2026-11-18T07:08:13.767Z",
    validUntil: { known: true, value: "2026-11-18T07:08:43.767Z" },
  },
};
const releasedRoute: RouteDisplayInput = {
  state: "released", routeState: "released", cleanup: { state: "confirmed" },
  verification: { status: "unverified", vantage: "this-device", observedAt: "2026-11-18T07:11:04.000Z" },
};
const utc = { language: "en-US", zone: "UTC", now: Date.parse("2026-11-18T12:00:00Z") };

test("a check answer the server does not call Verified is not a proof, even with a verified row", () => {
  // The answer of a check that finished after the route was withdrawn: the row it carries is the
  // last one seen, still verified and published, but the server's proof outcome is Unpublished.
  const now = Date.parse("2026-11-18T07:08:20.000Z");
  const checked = { ...staleRoute, published: "https://fixture.app.lhr.life" };
  assert.equal(hasCurrentRouteProof({ ...checked, presentation: { label: "Unpublished", actions: [], reason: null } }, now), false);
  assert.equal(hasCurrentRouteProof({ ...checked, presentation: { label: "Verified", actions: [], reason: null } }, now), true);
  assert.equal(hasCurrentRouteProof(checked, now), true, "a route with no server label falls back to its own proof");
  // What the re-check loop counts as a pass: the server's label, else the row's verified and
  // published state. A check that answered with an old proof window still passed; whether the
  // card shows On is the separate validity question above.
  assert.equal(routeCheckPassed({ ...checked, presentation: { label: "Unpublished", actions: [], reason: null } }), false);
  assert.equal(routeCheckPassed({ ...checked, presentation: { label: "Verified", actions: [], reason: null } }), true);
  const pastWindow = Date.parse("2026-11-18T07:09:00.000Z");
  assert.equal(hasCurrentRouteProof(checked, pastWindow), false);
  assert.equal(routeCheckPassed(checked), true, "an unlabeled verified, published answer passed even after its window");
  assert.equal(routeCheckPassed({ ...checked, published: null }), false);
})

test("the proof line says how long ago it was checked and never shows an expiry notice", () => {
  const line = proofLine(staleRoute, Date.parse("2026-11-18T07:08:43.857Z"), PERSON);
  assert.equal(line, "Works from the internet · checked just now");
  assert.equal(proofLine(staleRoute, Date.parse("2026-11-18T07:13:20Z"), PERSON), "Works from the internet · checked 5 minutes ago");
  assert.doesNotMatch(line, /expired|Check again|\d{4}-\d{2}-\d{2}T/);
  assert.equal(routeHeadline(staleRoute, "stale", false), "Needs you");
});

test("an unverified route is not called working; test data is labelled; no check time is not invented", () => {
  assert.match(proofLine(releasedRoute, Date.parse("2026-11-18T14:12:04Z"), PERSON), /^Not confirmed yet · checked 7 hours ago/);
  assert.match(proofLine(staleRoute, Date.parse("2026-11-18T07:09:00Z"), { synthetic: true, ...PERSON }), /^Test data: Works from the internet/);
  const unknownTime = { ...staleRoute, verification: { ...staleRoute.verification, observedAt: null } };
  assert.match(proofLine(unknownTime, 0, PERSON), /check time unknown/);
});

test("the ended route card omits proof when cleanup is confirmed", () => {
  const now = Date.parse("2026-11-18T07:11:24Z");
  assert.equal(routeCardProofLine(releasedRoute, now, PERSON), null);
  assert.equal(routeCardProofLine(releasedRoute, now, { synthetic: true, ...PERSON }), null);
});

test("the card never rests on Not confirmed yet: an unverified route has no proof line", () => {
  const now = Date.parse("2026-11-18T07:11:24Z");
  const route = { ...releasedRoute, cleanup: { state: "unconfirmed" } };
  assert.equal(routeCardProofLine(route, now, PERSON), null);
  assert.equal(routeCardProofLine(staleRoute, Date.parse("2026-11-18T07:08:20Z"), PERSON), "Works from the internet · checked just now");
});

// The relay library's own words, copied from a fresh install (rehearsal picture 50).
const libraryRemedyText = "Verify the public HTTPS trial. Gozar requires an independent challenge over TLS; the SSH process and known-hosts are fine.";
// A way whose address can stop working within minutes, as the library declares it.
const temporaryWay = "localhost-run";
const liveUnverified = (remedyId?: string, providerId: string | null = null): RouteDisplayInput => ({
  state: "usable", routeState: "verified", cleanup: { state: "none" },
  presentation: { label: "Not confirmed" } as never,
  verification: { status: "unverified", vantage: "public", observedAt: "2026-11-18T07:08:13.767Z" },
  providerId,
  ...(remedyId ? { binding: { remedy: { id: remedyId } } } : {}),
});

const liveTemporary = (remedyId?: string): RouteDisplayInput => ({
  ...liveUnverified(remedyId, temporaryWay),
  addressStability: { known: true, value: "ephemeral" },
});

test("a live address that did not pass its check says Needs you and then what to do", () => {
  const route = liveTemporary("verify-trial");
  const headline = routeHeadline(route, "unknown", false);
  assert.equal(headline, "Needs you");
  assert.equal(needsActionSentence(route, { headline, attention: null, proofRefreshUnsupported: false }), TEMPORARY_STOPPED_SENTENCE);
  assert.equal(needsActionSentence(liveTemporary("reconnect-trial"), { headline, attention: null, proofRefreshUnsupported: false }), TEMPORARY_STOPPED_SENTENCE);
  assert.equal(TEMPORARY_STOPPED_SENTENCE, "This temporary address stopped working. Turn it on again to get a new address. Apps you connected through the old address need the new one.");
});

test("a cause this console has no sentence for reads the plain one, never the library's text", () => {
  for (const id of ["some-future-remedy", libraryRemedyText, undefined]) {
    const route = { ...liveUnverified(id), addressStability: { known: true, value: "stable" } } as const;
    const sentence = stoppedSentence(route);
    assert.equal(sentence, STOPPED_SENTENCE);
    assert.equal(sentence, "This address stopped working. Turn it on again.");
    assert.doesNotMatch(sentence ?? "", /Gozar|TLS|SSH|known-hosts|trial/);
  }
});

test("a stopped temporary address reads the temporary-address sentence by its way, with any remedy id or none", () => {
  const headline = "Needs you";
  for (const id of [undefined, "some-future-remedy"]) {
    const route = liveTemporary(id);
    assert.equal(stoppedSentence(route), TEMPORARY_STOPPED_SENTENCE);
    assert.equal(needsActionSentence(route, { headline, attention: null, proofRefreshUnsupported: false }), TEMPORARY_STOPPED_SENTENCE);
    assert.equal(attentionSentence("lost", route, "Temporary address", utc), TEMPORARY_STOPPED_SENTENCE);
    assert.equal(attentionSentence("recheck-failed", route, "Temporary address", utc), TEMPORARY_STOPPED_SENTENCE);
  }
  // A remedy id alone no longer makes an address temporary: the way decides.
  for (const providerId of ["made-up-lasting-way", null]) {
    assert.equal(stoppedSentence(liveUnverified("verify-trial", providerId)), STOPPED_SENTENCE);
    assert.match(attentionSentence("lost", liveUnverified("reconnect-trial", providerId), "Made-up service", utc), /^Your address stopped working\. Made-up service closed the connection\./);
  }
});

test("the temporary-address sentence also replaces the generic one when a re-check failed or the host lost it", () => {
  const route = liveTemporary("verify-trial");
  assert.equal(attentionSentence("recheck-failed", route, "Tunnel service", utc), TEMPORARY_STOPPED_SENTENCE);
  assert.equal(attentionSentence("lost", route, "Tunnel service", utc), TEMPORARY_STOPPED_SENTENCE);
  assert.match(attentionSentence("recheck-failed", liveUnverified("x"), "Tunnel service", utc), /^We can't confirm the address still works\./);
});

test("when nothing can be done the card does not say Needs you", () => {
  const closed: RouteDisplayInput = { ...liveTemporary("verify-trial"), cleanup: { state: "confirmed" } };
  assert.equal(routeHeadline(closed, "unknown", false), "Off");
  const route = liveUnverified();
  assert.equal(needsActionSentence(route, { headline: "Off", attention: null, proofRefreshUnsupported: false }), null);
  assert.equal(needsActionSentence(route, { headline: "Needs you", attention: "lost", proofRefreshUnsupported: false }), null, "an attention already has its own sentence");
  assert.equal(needsActionSentence(route, { headline: "Needs you", attention: null, proofRefreshUnsupported: true }), null, "so does an unsupported re-check");
});

test("the first check after turning on reads Turning on, with its own line", () => {
  const route: RouteDisplayInput = { state: "starting", routeState: "starting", cleanup: { state: "none" }, verification: { status: "unverified", vantage: "this-device", observedAt: null } };
  assert.equal(routeHeadline(route, "checking", false), "Turning on");
  assert.equal(CHECKING_LINE, "Checking that the address works…");
  assert.equal(routeCardProofLine(route, Date.now(), PERSON), null);
});

test("the first check reads Turning on even though the server calls the route unpublished, and a finished check that failed does not", () => {
  const unpublished = { label: "Unpublished", actions: [], reason: null } as RouteDisplayInput["presentation"];
  const fresh: RouteDisplayInput = {
    state: "usable", routeState: "detected", cleanup: { state: "none" }, presentation: unpublished,
    addressStability: { known: true, value: "stable" },
    verification: { status: "unverified", vantage: "public", observedAt: null },
  };
  for (const phase of ["applying", "detected", "checking"]) assert.equal(routeHeadline(fresh, phase, false), "Turning on", phase);
  // A check that finished and failed is not a resting "Not confirmed yet": it needs the person, with its sentence.
  const failed = { ...fresh, verification: { ...fresh.verification, observedAt: "2026-11-18T07:08:13.767Z" } };
  assert.equal(routeHeadline(failed, "failed", false), "Needs you");
  assert.equal(routeHeadline(failed, "checking", false), "Needs you", "a later re-check of a failed address does not flip back to Turning on");
  assert.equal(needsActionSentence(failed, { headline: "Needs you", attention: null, proofRefreshUnsupported: false }), STOPPED_SENTENCE);
  // An attention or an unsupported re-check still outranks it.
  assert.equal(routeHeadline(fresh, "checking", true), "Needs you");
  assert.equal(routeHeadline(fresh, "checking", false, "lost"), "Needs you");
});

test("the one lifetime is the server's expiry, formatted local; nothing is computed from a label", () => {
  const session = { ...staleRoute, handle: { kind: "session" }, expiresAt: { known: true as const, value: "2026-11-18T15:05:00Z" } };
  assert.equal(expiryLine(session, utc), "Turns off at 3:05\u00a0PM");
  assert.equal(expiryLine({ ...session, expiresAt: { known: true, value: "2026-11-19T15:05:00Z" } }, utc), "Turns off at Nov\u00a019, 3:05\u00a0PM");
  // Unknown expiry: a session says it is temporary and gives no number; a lasting route says nothing.
  const unknown = { ...session, expiresAt: { known: false as const, reason: "not-observed" } };
  assert.equal(expiryLine(unknown, utc), "Temporary address; it may turn off or change");
  assert.equal(expiryLine({ ...unknown, handle: { kind: "external" } }, utc), null);
  assert.doesNotMatch(String(expiryLine(unknown, utc)), /\d/);
});

test("a route that ended at its expiry says when", () => {
  const ended = { ...releasedRoute, expiresAt: { known: true as const, value: "2026-11-18T15:05:00Z" } };
  assert.equal(routeSentence(ended, "Off", { ...utc, now: Date.parse("2026-11-18T16:00:00Z") }), "Your address turned off at 3:05\u00a0PM.");
  assert.equal(routeSentence(ended, "Off", { ...utc, now: Date.parse("2026-11-18T14:00:00Z") }), "Your address no longer works.");
});

test("the re-check delay comes from the window length the server reports, never from a clock comparison", () => {
  // Window 07:08:13.767 to 07:08:43.767 is 30 s: a third is 10 s.
  assert.equal(recheckDelay(staleRoute, "verified"), 20_000);
  const longWindow = { ...staleRoute, verification: { ...staleRoute.verification, observedAt: "2026-11-18T07:00:00Z", validUntil: { known: true as const, value: "2026-11-18T08:00:00Z" } } };
  assert.equal(recheckDelay(longWindow, "verified"), 3_540_000, "the margin is capped at a minute");
  const shortWindow = { ...staleRoute, verification: { ...staleRoute.verification, observedAt: "2026-11-18T07:00:00Z", validUntil: { known: true as const, value: "2026-11-18T07:00:01Z" } } };
  assert.equal(recheckDelay(shortWindow, "verified"), 2_000, "one-second windows cannot spin");
  assert.equal(recheckDelay(staleRoute, "stale"), 2_000, "stale reports also have a minimum positive delay");
  const noWindow = { ...staleRoute, verification: { ...staleRoute.verification, validUntil: { known: false as const, reason: "x" } } };
  assert.equal(recheckDelay(noWindow, "verified"), null);
});

test("a whole-scan failure warns even when no record count is reported", () => {
  assert.equal(journalUnreadableWarning(0, "ok"), null);
  assert.equal(
    journalUnreadableWarning(0, "unavailable"),
    "DataConnect couldn’t check its remote access records. Check your provider before setting up an address."
  );
});

test("an unreadable startup journal warns only when the host reports unreadable records", () => {
  assert.equal(journalUnreadableWarning(), null);
  assert.equal(journalUnreadableWarning(0), null);
  assert.equal(
    journalUnreadableWarning(2),
    "Some remote-access records could not be read after a restart. An earlier address may still work; check your provider."
  );
});

const base = { lifecycleReason: null, recheckFailed: false, acknowledged: false, now: Date.parse("2026-11-18T07:08:30Z"), lifecyclePhase: "verified", recheckUnderWay: false };
test("a lost route, a failed re-check and an unrenewed stale proof need the owner, with one sentence each", () => {
  assert.equal(routeAttention(staleRoute, { ...base, lifecycleReason: "agent-exited" }), "lost");
  assert.equal(routeAttention({ ...staleRoute, state: "lost" }, base), "lost");
  assert.equal(routeAttention(staleRoute, { ...base, recheckFailed: true }), "recheck-failed");
  assert.equal(routeAttention(staleRoute, { ...base, lifecyclePhase: "stale" }), "recheck-failed");
  assert.equal(routeAttention(staleRoute, { ...base, lifecyclePhase: "stale", recheckUnderWay: true }), null, "a re-check under way is not a failure");
  assert.equal(routeAttention(staleRoute, base), null);
  assert.equal(routeAttention(staleRoute, { ...base, lifecycleReason: "agent-exited", acknowledged: true }), null);
  assert.equal(routeHeadline(staleRoute, "verified", false, "lost"), "Needs you");
  assert.match(attentionSentence("lost", staleRoute, "Tunnel service", utc), /^Your address stopped working\. Tunnel service closed the connection\. Turn it on again/);
  assert.match(attentionSentence("recheck-failed", staleRoute, "Tunnel service", utc), /^We can't confirm the address still works\. Turn it on again/);
});

test("a route the host could not confirm closed needs the owner and offers Turn off, not Turning off", () => {
  const unconfirmed: RouteDisplayInput = { ...staleRoute, cleanup: { state: "unconfirmed" } };
  const stopping = { ...base, lifecyclePhase: "stopping" };
  assert.equal(routeHeadline(unconfirmed, "stopping", false), "Turning off", "without the host's report the phase alone reads as under way");
  assert.equal(routeAttention(unconfirmed, { ...stopping, cleanupUnconfirmed: true }), "cleanup-unconfirmed");
  assert.equal(routeHeadline(unconfirmed, "stopping", false, "cleanup-unconfirmed"), "Needs you");
  assert.equal(routeAttention(unconfirmed, stopping), null, "a stop still under way is not attention");
  assert.equal(routeAttention({ ...unconfirmed, cleanup: { state: "confirmed" } }, { ...stopping, cleanupUnconfirmed: true }), null);
  assert.equal(
    routeAttention(unconfirmed, { ...stopping, cleanupUnconfirmed: true, acknowledged: true }),
    "cleanup-unconfirmed",
    "the owner's own Turn off acknowledges the route; an unconfirmed close must still show"
  );
  for (const state of ["released", "usable"]) {
    const route = { ...unconfirmed, state };
    assert.equal(routeAttention(route, { ...base, cleanupUnconfirmed: true, acknowledged: true }), "cleanup-unconfirmed", state);
    assert.equal(
      routeAttention({ ...route, cleanup: { state: "confirmed" } }, { ...base, cleanupUnconfirmed: true, acknowledged: true }),
      null,
      `${state}: a confirmed close needs nothing`
    );
  }
  assert.match(attentionSentence("cleanup-unconfirmed", unconfirmed, "Tunnel service", utc), /^We couldn't confirm your address closed\. It may still work\. Turn it off/);
});

test("an address past its end time with a proof no longer verified needs the owner; a skewed clock alone does not", () => {
  const ended = { ...staleRoute, expiresAt: { known: true as const, value: "2026-11-18T07:08:00Z" } };
  const unverified = { ...ended, verification: { ...ended.verification, status: "unverified" } };
  assert.equal(routeAttention(unverified, base), "expired");
  assert.equal(routeAttention(ended, base), null);
  assert.match(attentionSentence("expired", unverified, "Tunnel service", utc), /^Your address turned off at 7:08\u00a0AM\./);
});

test("a released route with confirmed cleanup reads Off, not unknown", () => {
  assert.equal(routeHeadline(releasedRoute, "unknown", false), "Off");
  assert.equal(routeSentence(releasedRoute, "Off", utc), "Your address no longer works.");
});

test("unconfirmed cleanup on an ended route does not depend on a matching lifecycle", () => {
  for (const routeState of ["released", "inactive", "stopped"]) {
    const route: RouteDisplayInput = {
      ...releasedRoute, routeState, cleanup: { state: "unconfirmed" },
      verification: { ...releasedRoute.verification, status: "verified" },
    };
    const headline = routeHeadline(route, null, false);
    assert.equal(headline, "Needs you");
    assert.equal(routeSentence(route, headline, utc), "We couldn't confirm your address closed. It may still work. Try again to close it.");
    assert.match(routeSentence(route, "Off", utc) ?? "", /couldn't confirm/);
  }
});

test("released without confirmed cleanup keeps the lifecycle meaning; nothing is invented", () => {
  const unconfirmed = { ...releasedRoute, cleanup: { state: "unconfirmed" } };
  assert.equal(routeHeadline(unconfirmed, "stopping", false), "Turning off");
  assert.equal(routeHeadline({ ...staleRoute, state: "usable" }, "verified", false), "On");
  assert.equal(routeHeadline(staleRoute, null, false), "On");
  assert.equal(routeHeadline(staleRoute, "stale", true), "Needs you");
  assert.equal(routeHeadline(staleRoute, "no-such-phase", false), "Needs you");
});

// Real shape: after the tunnel process was killed the host reported the route released and inactive
// with cleanup confirmed, and no stop the owner asked for.
test("a route whose tunnel died shows Needs you with Turn on again, never Off", () => {
  const attention = routeAttention(diedRoute, { ...base, lifecyclePhase: "inactive" });
  assert.equal(attention, "lost");
  assert.equal(routeHeadline(diedRoute, "inactive", false, attention), "Needs you");
  assert.match(attentionSentence("lost", diedRoute, "Temporary address", utc), /stopped working/);
});

test("an owner's confirmed stop is Off, and a route with no stop information is not guessed at", () => {
  const stopped = { ...diedRoute, stopRequested: true };
  assert.equal(routeAttention(stopped, { ...base, lifecyclePhase: "stopped" }), null);
  assert.equal(routeHeadline(stopped, "stopped", false, null), "Off");
  const { stopRequested: _unknown, ...unknown } = diedRoute;
  assert.equal(routeAttention(unknown, { ...base, lifecyclePhase: "inactive" }), null);
});

test("a session that ran out with no owner stop says when it turned off", () => {
  const ranOut = { ...diedRoute, expiresAt: { known: true as const, value: "2026-11-18T07:00:00Z" } };
  assert.equal(routeAttention(ranOut, { ...base, lifecyclePhase: "inactive" }), "expired");
});

test("turning on and off twice lists one Off entry, the latest stop", () => {
  const off = (id: string) => ({ state: "released", cleanup: { state: "confirmed" }, stopRequested: true, handle: { id } });
  const routes = [off("first"), off("second")];
  assert.deepEqual(listedRoutes(routes, ["first", "second"]).map((route) => route.handle.id), ["second"]);
  assert.deepEqual(listedRoutes(routes, ["second", "first"]).map((route) => route.handle.id), ["first"]);
  assert.deepEqual(listedRoutes(routes, []), [], "a reload, which saw no stop, lists none");
  const on = { state: "usable", cleanup: { state: "none" }, handle: { id: "live" } };
  assert.deepEqual(listedRoutes([...routes, on], ["first", "second"]).map((route) => route.handle.id), ["live"], "a live route hides the history");
  const died = { state: "released", cleanup: { state: "confirmed" }, stopRequested: false, handle: { id: "died" } };
  assert.deepEqual(listedRoutes([died, off("first")], ["first"]).map((route) => route.handle.id), ["died", "first"], "an end the owner did not ask for stays");
});

test("settled temporary route history shows one quiet session even without an owner stop", () => {
  const endedRoute = (id: string) => ({ state: "released", cleanup: { state: "confirmed" }, stopRequested: false, handle: { id, kind: "session" }, providerId: "tunnel" });
  const old = endedRoute("old");
  const latest = endedRoute("latest");
  const cleanup = { ...endedRoute("cleanup"), cleanup: { state: "unconfirmed" }, handle: { id: "cleanup", kind: "external" } };
  const routeIds = (routes: readonly typeof old[]) => routes.map((route) => route.handle.id);
  assert.deepEqual(routeIds(listedRoutes([old, latest], [])), ["latest"]);
  assert.deepEqual(routeIds(listedRoutes([old, latest, cleanup], [], (route) => route.handle.id === "old")), ["old", "cleanup"]);
});

test("server presentation controls On even when the raw route and lifecycle say verified", () => {
  const route: RouteDisplayInput = { ...staleRoute, presentation: { label: "Unpublished", actions: [], reason: null } };
  assert.equal(routeHeadline(route, "verified", false), "Needs you");
  assert.match(proofLine(route, Date.now(), PERSON), /Not confirmed yet/);
  assert.equal(routeHeadline({ ...route, presentation: { label: "Verified", actions: [], reason: null } }, "verified", false), "On");
});

test("declared stability controls which stopped-address sentence is shown", () => {
  const selected = (providerId: string, addressStability: unknown) => {
    const { providers: [way] } = projectCatalogFixture({
      schemaVersion: 1, catalogRevision: "catalog-1", observedAt: "2026-12-08T00:00:00.000Z",
      providers: [{
        providerId, addressStability, availability: {},
        configuration: { actions: [], inputRequirements: [], credentials: {}, values: {} },
        facts: [], prerequisites: [],
      }],
    });
    return { ...liveUnverified("unknown-remedy", providerId), addressStability: way?.addressStability };
  };
  const temporary = selected("future-way", { known: true, value: "ephemeral" });
  assert.equal(stoppedSentence(temporary), TEMPORARY_STOPPED_SENTENCE);
  assert.equal(attentionSentence("lost", temporary, "Public address", utc), TEMPORARY_STOPPED_SENTENCE);
  assert.equal(attentionSentence("recheck-failed", temporary, "Public address", utc), TEMPORARY_STOPPED_SENTENCE);
  const lasting = selected(temporaryWay, { known: true, value: "stable" });
  assert.equal(stoppedSentence(lasting), STOPPED_SENTENCE);
  assert.equal(stoppedSentence(selected("future-way", { known: false, reason: "not-observed" })), STOPPED_SENTENCE);
  // Unknown is unknown: no id decides it, so the way gets neither the temporary sentence nor a promise to keep its address.
  assert.equal(stoppedSentence(selected(temporaryWay, { known: false, reason: "not-observed" })), STOPPED_SENTENCE);
});

test("once a way is on, its route says whether the address has a port; without that the route says nothing", () => {
  const note = "Made-up note the way wrote about its port.";
  assert.equal(routePortNote(projectRouteFixture({ portInAddress: true, portNote: note })), note);
  assert.equal(routePortNote(projectRouteFixture({ portInAddress: false, portNote: null })), null);
  assert.equal(routePortNote(projectRouteFixture({ portInAddress: true, portNote: null })), null, "the way wrote no note");
  assert.equal(routePortNote(projectRouteFixture({ portInAddress: true, portNote: "   " })), null, "blank note");
  const undecided = projectRouteFixture({ portInAddress: null, portNote: note });
  assert.deepEqual(undecided.properties, { address: { portInAddress: null, portNote: note } });
  assert.equal(routePortNote(undecided), undefined, "not known");
  // In 0.5.12 both fields are required on the library address; no note is explicit null.
  const noPort = projectRouteFixture({ portInAddress: false });
  assert.deepEqual(noPort.properties, { address: { portInAddress: false, portNote: null } });
  assert.equal(routePortNote(noPort), null);
  const unknown = projectRouteFixture();
  assert.deepEqual(unknown.properties, { address: { portInAddress: null, portNote: null } });
  assert.equal(routePortNote(unknown), undefined, "the way has not determined whether the address has a port");
  const legacy: Omit<typeof unknown, "properties"> & Partial<Pick<typeof unknown, "properties">> = { ...unknown };
  delete legacy.properties;
  assert.equal(routePortNote(legacy), undefined, "no facts on an older server response");
});
