// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// What the Remote access page shows for every status of the relay library's status object and every kind of step.
import assert from "node:assert/strict";
import test from "node:test";
import { CLEANUP_UNCONFIRMED_SENTENCE as CLEANUP_UNCONFIRMED_SENTENCE_FOR_TESTS } from "./route-display.ts";
import { remoteAccessRowNeedsAttention, remoteAccessWords } from "./remote-access-summary.ts";
import { needsYou, onAt, snapshot, step, way } from "./remote-access-snapshots.fixture.ts";
import { stayOnForDisplay, stayOnWords } from "./stay-on-status.ts";
import {
  answerFor,
  pollDelay,
  provenAddress,
  remoteAccessView,
  safeLink,
  stepView,
  valueProblem,
  type ViewInput,
  wayRows,
} from "./remote-access-view.ts";

const dates = { language: "en", zone: 0 };
const input = (over: Partial<ViewInput> = {}): ViewInput => ({ state: { passwordSet: true, route: null, stayOn: null }, ways: null, now: Date.now(), dates, ...over });
const stateOf = (route: ReturnType<typeof snapshot> | null, extra: Partial<NonNullable<ViewInput["state"]>> = {}) => ({ passwordSet: true, route, stayOn: null, ...extra });

test("no answer yet is unknown; no route is Off with the ways in the order the server gave them", () => {
  assert.deepEqual(remoteAccessView(input({ state: null })), { screen: "unknown" });
  const view = remoteAccessView(input({ ways: { ways: [way("a:session", "Alpha"), way("b:attached", "Beta", { need: "tailnet" })], absent: [] } }));
  assert.equal(view.screen, "off");
  if (view.screen !== "off") return;
  assert.deepEqual(view.ways.map((row) => [row.id, row.need, row.heading]), [
    ["a:session", "internet", "Works from the internet"],
    ["b:attached", "tailnet", "Works on your devices"],
  ]);
  assert.equal(view.turnOnLabel, "Turn on");
  assert.equal(view.notice, null);
  assert.equal(view.possiblyLive, false);
});

test("before the server's first startup check succeeds, Off is never shown as safely off", () => {
  // The server says what may be reachable; with no route yet, that answer alone decides.
  const unknown = remoteAccessView(input({ state: stateOf(null, { exposure: "unknown" }) }));
  assert.equal(unknown.screen === "off" && unknown.possiblyLive, true);
  const none = remoteAccessView(input({ state: stateOf(null, { exposure: "none" }) }));
  assert.equal(none.screen === "off" && none.possiblyLive, false);
  // A route the library says is off and exposes nothing is off, whatever an older answer said.
  const off = remoteAccessView(input({ state: stateOf(snapshot({ exposure: "none" }), { exposure: "none" }) }));
  assert.equal(off.screen === "off" && off.possiblyLive, false);
});

test("the page, Settings row and Home say what they are checking after a restart", () => {
  const state = stateOf(null, { exposure: "unknown", stayOn: { state: "checking", routeId: null } });
  const page = remoteAccessView(input({ state }));
  assert.ok(page.screen === "off" && page.possiblyLive, "Turn off remains available during the check");
  assert.equal(page.headline, "Checking what was left on…");
  assert.equal(remoteAccessWords(state), page.headline);
  assert.deepEqual(stayOnWords(stayOnForDisplay(state), dates), {
    headline: page.headline, sentence: null, action: null, newAddress: null, oldAddress: null,
  });
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: state }), false);
});

test("an unknown result and an address coming back are not the startup check", () => {
  const failure = stateOf(null, { exposure: "unknown", stayOn: { state: "cleanup-unconfirmed", routeId: null } });
  const page = remoteAccessView(input({ state: failure }));
  assert.ok(page.screen === "off" && page.possiblyLive && page.headline === "Unknown, possibly live");
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: failure }), true);
  assert.equal(stayOnWords(stayOnForDisplay(failure), dates)?.headline, "Needs you");

  const returning = stateOf(snapshot({ intent: "on", status: "starting" }), {
    exposure: "unknown", stayOn: { state: "returning", since: null, routeId: null },
  });
  assert.equal(remoteAccessView(input({ state: returning })).screen, "starting");
  assert.equal(remoteAccessWords(returning), "Turning on again…");
  assert.equal(stayOnWords(stayOnForDisplay(returning), dates)?.headline, "Turning on again…");

  const checked = stateOf(null, { exposure: "none", stayOn: returning.stayOn });
  assert.notEqual(remoteAccessWords(checked), "Checking what was left on…");
  // A failed check also leaves no route and an unknown exposure: only the server's own "checking" says checking.
  const failed = stateOf(null, { exposure: "unknown", stayOn: returning.stayOn });
  const failedPage = remoteAccessView(input({ state: failed }));
  assert.ok(failedPage.screen === "off" && failedPage.headline === "Unknown, possibly live");
  assert.notEqual(remoteAccessWords(failed), "Checking what was left on…");
});

test("an approval names who can read the traffic, with the way's own name; no other step does", () => {
  const disclosures = {
    address: { canChange: true, conditions: [], ports: null, scope: "public", stability: "ephemeral" as const },
    cost: { kind: "free" as const, summary: "Free" },
    reach: "internet" as const,
    tlsEndsAt: "unknown" as const,
    transport: "https" as const,
    readers: { provider: true, others: ["The relay operator"], metadata: ["The network"] },
  } as unknown as NonNullable<Parameters<typeof step>[0]["disclosures"]>;
  const route = { ...needsYou({ kind: "approve", reason: "first-time", disclosures }), way: { id: "maple:session", kind: "session", lifetime: "session", provider: "maple", words: { name: "Maple", reader: "Maple" } } } as unknown as ReturnType<typeof snapshot>;
  const view = remoteAccessView(input({ state: stateOf(route) }));
  assert.ok(view.screen === "needs-you" && view.step);
  if (view.screen !== "needs-you" || !view.step) return;
  assert.deepEqual(view.step.facts.at(-1), {
    label: "Who can read your traffic",
    value: "Maple; The relay operator. Connection details can be seen by: The network",
  });
  const unknown = stepView(step({ kind: "approve", reason: "first-time", disclosures: { ...disclosures, readers: { provider: null, others: [], metadata: [] } } }));
  assert.deepEqual(unknown.facts.at(-1), { label: "Who can read your traffic", value: "Not known" });
  const value = stepView(step({ kind: "value", disclosures }));
  assert.equal(value.facts.some((fact) => fact.label === "Who can read your traffic"), false, "only an approval shows who can read");
});

test("a way's row says who can read in the library's words for a person, and shows the name and description the library gives", () => {
  const disclosures = {
    address: { canChange: false, conditions: [], ports: null, scope: "the owner-managed origin", stability: "stable" as const },
    cost: { kind: "free" as const, summary: "Free here." },
    reach: "internet" as const,
    tlsEndsAt: "unknown" as const,
    transport: "https" as const,
    readers: { provider: null, others: ["the owner-managed proxy"], metadata: [] },
  } as unknown as NonNullable<ReturnType<typeof way>["disclosures"]>;
  const own = way("own-address:session", "Your own address", {
    disclosures,
    words: { name: "Your own address", description: "Needs a web address you already use.", needs: null, reader: "The server behind your address" },
  });
  const [row] = wayRows({ ways: [own], absent: [] }, undefined);
  assert.equal(row!.readers, "the owner-managed proxy. The server behind your address may also be able to read it.");
  assert.equal(row!.description?.includes(row!.name), false, "the name is said once");
  const older = way("own-address:session", "Your own address", { disclosures, words: { name: "Your own address", description: null, needs: null, reader: null } });
  assert.equal(wayRows({ ways: [older], absent: [] }, undefined)[0]!.readers,
    "the owner-managed proxy. The service that carries your address may also be able to read it.", "a library without reader words");
});

test("an off route that carries an error says it in the owner's words and offers Turn on again", () => {
  const view = remoteAccessView(input({ state: stateOf(snapshot({ intent: "on", error: { code: "provider_unavailable", message: "library words with host_runtime codes" } })) }));
  assert.equal(view.screen === "off" && view.notice, "Couldn't reach the service. It may be busy or down. Try again.");
  assert.equal(view.screen === "off" && view.turnOnLabel, "Turn on again");
});

test("a password that is not set puts the password step before any way", () => {
  const view = remoteAccessView(input({ state: stateOf(null, { passwordSet: false }) }));
  assert.equal(view.screen === "off" && view.passwordMissing, true);
});

test("an assistant on the internet is offered only internet ways, and is told when every address may change", () => {
  const ways = { ways: [way("a:session", "Alpha"), way("b:attached", "Beta", { need: "tailnet" })], absent: [] };
  const view = remoteAccessView(input({ ways, assistant: { name: "ChatGPT", reach: "internet" } }));
  assert.ok(view.screen === "off");
  if (view.screen !== "off") return;
  assert.deepEqual(view.ways.map((row) => row.id), ["a:session"]);
  assert.equal(view.ways[0]!.note, "You then have to add the new address to ChatGPT.");
  assert.equal(view.guidance, "ChatGPT needs an address that stays the same.");
  const stable = remoteAccessView(input({ ways: { ways: [way("a:session", "Alpha", { addressMayChange: false })], absent: [] }, assistant: { name: "ChatGPT", reach: "internet" } }));
  assert.ok(stable.screen === "off" && stable.guidance === null && stable.ways[0]!.note === null);
});

test("starting shows the library's progress words", () => {
  const view = remoteAccessView(input({ state: stateOf(snapshot({ intent: "on", status: "starting", progress: { stage: "opening", words: "Opening the address" } })) }));
  assert.deepEqual(view, { screen: "starting", headline: "Turning on", words: "Opening the address" });
});

test("on shows the address, where it works from and when it was checked", () => {
  const now = Date.parse("2026-12-09T12:00:00.000Z");
  const route = onAt("https://maple.example.test", { verifiedAt: "2026-12-09T11:58:00.000Z" }, now);
  const view = remoteAccessView(input({ state: stateOf(route), now }));
  assert.ok(view.screen === "on");
  if (view.screen !== "on") return;
  assert.equal(view.address, "https://maple.example.test");
  assert.equal(view.where, "Works from the internet");
  assert.match(view.checked ?? "", /^checked .*ago$/u);
  const tailnet = remoteAccessView(input({ state: stateOf(onAt("https://x.ts.net", { reach: "tailnet", check: { vantage: "tailnet", streaming: false } })) }));
  assert.ok(tailnet.screen === "on" && tailnet.where === "Works on your devices");
  const lan = remoteAccessView(input({ state: stateOf(onAt("https://x.local", { reach: "lan", check: { vantage: "lan", streaming: false } })) }));
  assert.ok(lan.screen === "on" && lan.where === "Works on this network");
  const here = remoteAccessView(input({ state: stateOf(onAt("https://x.example.test", { check: { vantage: "this-device", streaming: false } })) }));
  assert.ok(here.screen === "on" && here.where === "Checked from this computer, not from the internet");
});

test("an expired or unreadable proof never supplies a copyable address", () => {
  const now = Date.parse("2026-12-09T12:00:00.000Z");
  const address = "https://maple.example.test";
  for (const validUntil of [new Date(now - 1).toISOString(), new Date(now).toISOString(), "not a date"]) {
    const route = onAt(address, { validUntil }, now);
    assert.equal(provenAddress({ route }, now), null);
    const view = remoteAccessView(input({ state: stateOf(route), now }));
    assert.notEqual(view.screen, "on");
    assert.equal(JSON.stringify(view).includes(address), false);
  }
  const valid = onAt(address, { validUntil: new Date(now + 1).toISOString() }, now);
  assert.equal(remoteAccessView(input({ state: stateOf(valid), now })).screen, "on");
});

test("an address that changed since apps were given one says so, from the stay-on status", () => {
  const stayOn = { state: "on", address: "https://new.example.test", changedFrom: "https://old.example.test", routeId: null } as const;
  const view = remoteAccessView(input({ state: stateOf(onAt("https://new.example.test"), { stayOn }) }));
  assert.ok(view.screen === "on" && view.changed === "Apps that use the old address can't reach this server. Give them the new one:");
});

test("down shows the library's words and whether it is retrying", () => {
  const route = snapshot({ intent: "on", status: "down", down: { since: null, cause: "network", retrying: false, words: "The network dropped." } });
  assert.deepEqual(remoteAccessView(input({ state: stateOf(route) })), { screen: "down", headline: "Down", words: "The network dropped.", retrying: false });
});

test("stopping and an unconfirmed cleanup both keep Turn off and use the cleanup sentence", () => {
  const stopping = remoteAccessView(input({ state: stateOf(snapshot({ status: "stopping" })) }));
  assert.deepEqual(stopping, { screen: "closing", headline: "Turning off", words: "Turning off", detail: null });
  const stuck = snapshot({ status: "cleanup-unconfirmed", cleanup: { state: "unconfirmed", next: { words: "Checking again.", retrying: true } } });
  const view = remoteAccessView(input({ state: stateOf(stuck) }));
  assert.deepEqual(view, { screen: "closing", headline: "Needs you", words: CLEANUP_UNCONFIRMED_SENTENCE_FOR_TESTS, detail: "Checking again." });
  // An earlier route's removal that the provider withdrew, with the status already off, reads the same.
  const off = remoteAccessView(input({ state: stateOf(snapshot({ cleanup: { state: "unconfirmed", next: null } })) }));
  assert.ok(off.screen === "closing" && off.words === CLEANUP_UNCONFIRMED_SENTENCE_FOR_TESTS);
});

const KINDS = ["approve", "value", "secret", "choice", "open", "wait"] as const;

test("every kind of step reaches the page with its own words and nothing else it must not show", () => {
  const facts = [{ id: "f", label: "Command", value: "helper --serve", group: "g", affectsConsent: true, source: "s", asOf: null, known: true as const }];
  for (const kind of KINDS) {
    const view = remoteAccessView(input({ state: stateOf(needsYou({ kind, words: { title: "T", body: "B", help: "H", field: "F" }, facts, options: [{ value: "v", label: "L" }], format: "domain", link: "https://example.test/x", target: "127.0.0.1:1", reach: "internet", check: { vantage: "public" } })) }));
    assert.ok(view.screen === "needs-you" && view.step, kind);
    if (view.screen !== "needs-you" || !view.step) continue;
    assert.equal(view.step.kind, kind);
    assert.equal(view.step.title, "T");
    assert.equal(view.step.body, "B");
    const operational = [view.step.facts.length, view.step.target, view.step.reach, view.step.checkedFrom];
    if (kind === "approve") assert.deepEqual(operational, [1, "127.0.0.1:1", "The internet", "The internet"], "an approval shows what it covers");
    else assert.deepEqual(operational, [0, null, null, null], `${kind} shows no operational value`);
    assert.equal(view.step.options.length, kind === "choice" ? 1 : 0);
    assert.equal(view.step.format, kind === "value" ? "domain" : null);
    assert.equal(view.step.field, "F");
  }
});

test("an approval lists every fact with its label; an unknown one says so", () => {
  const view = stepView(step({ kind: "approve", facts: [
    { id: "a", label: "Cost", value: "Free", group: "g", affectsConsent: true, source: "s", asOf: null, known: true },
    { id: "b", label: "Paid", value: false, group: "g", affectsConsent: true, source: "s", asOf: null, known: true },
    { id: "c", label: "Reader", value: null, group: "g", affectsConsent: true, source: "s", asOf: null, known: false, reason: "not observed" },
  ] }));
  assert.deepEqual(view.facts, [{ label: "Cost", value: "Free" }, { label: "Paid", value: "No" }, { label: "Reader", value: "Not known" }]);
});

test("a blocked secret step says the store was unavailable; a step with no snapshot step has no card", () => {
  assert.match(stepView(step({ kind: "secret", blocked: "secret-store-unavailable" })).blockedNote ?? "", /password store/u);
  assert.equal(stepView(step({ kind: "value" })).blockedNote, null);
  const view = remoteAccessView(input({ state: stateOf(snapshot({ intent: "on", status: "needs-you" })) }));
  assert.ok(view.screen === "needs-you" && view.step === null);
});

test("links are https only; values are checked by their format; answers echo the step", () => {
  assert.equal(safeLink("https://example.test/a"), "https://example.test/a");
  const withLogin = new URL("https://example.test/");
  withLogin.username = "u";
  withLogin.password = "x";
  for (const bad of ["http://example.test", "javascript:alert(1)", withLogin.href, "", undefined]) assert.equal(safeLink(bad), null);
  assert.equal(valueProblem("domain", "my.example.test"), null);
  assert.notEqual(valueProblem("domain", "not a domain"), null);
  assert.equal(valueProblem("https-origin", "https://my.example.test"), null);
  assert.notEqual(valueProblem("https-origin", "http://my.example.test"), null);
  assert.notEqual(valueProblem("https-origin", "https://my.example.test/path"), null);
  assert.equal(valueProblem("text", "anything"), null);
  assert.equal(valueProblem("domain", ""), null);
  assert.deepEqual(answerFor({ id: "s", revision: "r", generation: 4 }, { approve: true }), { stepId: "s", stepRevision: "r", generation: 4, approve: true });
});

test("the poll is fast while the route moves or waits, slow otherwise; the proven address is only one that is on", () => {
  assert.equal(pollDelay(null), 5000);
  for (const status of ["starting", "needs-you", "stopping"] as const) assert.equal(pollDelay(snapshot({ status })), 2000);
  for (const status of ["off", "on", "down", "cleanup-unconfirmed"] as const) assert.equal(pollDelay(snapshot({ status })), 5000);
  assert.equal(provenAddress({ route: onAt("https://a.example.test") })?.url, "https://a.example.test");
  assert.equal(provenAddress({ route: snapshot({ status: "down" }) }), null);
  assert.equal(provenAddress({ route: null }), null);
  assert.equal(provenAddress(null), null);
});

test("no code, state name or library message reaches the words of any status", () => {
  const cause = snapshot({ intent: "on", status: "off", error: { code: "requirements_unsatisfied", message: "requirements_unsatisfied: raw text" } });
  const view = JSON.stringify(remoteAccessView(input({ state: stateOf(cause) })));
  assert.doesNotMatch(view, /requirements_unsatisfied|raw text/u);
});
