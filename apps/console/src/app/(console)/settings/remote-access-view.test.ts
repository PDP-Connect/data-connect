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
  lastingAddressMissing,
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

test("before the server’s first startup check succeeds, Off is never shown as safely off", () => {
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

test("a first turn-on is the library’s confirmation; a setup approval shows what it will do", () => {
  const disclosures = { readers: { provider: true, others: [], metadata: [] } } as unknown as NonNullable<Parameters<typeof step>[0]["disclosures"]>;
  const words = { title: "Turn on a temporary address?", body: "DataConnect will get a public web address.", help: null, support: "Sends to the local app" };
  const facts = [{ id: "cost", label: "Cost", value: "Free", known: true }] as unknown as Parameters<typeof step>[0]["facts"];
  const route = needsYou({ kind: "approve", reason: "first-time", disclosures, words, facts });
  const view = remoteAccessView(input({ state: stateOf(route) }));
  assert.ok(view.screen === "needs-you" && view.step);
  if (view.screen !== "needs-you" || !view.step) return;
  assert.equal(view.headline, null, "the confirmation is headed by its own question");
  assert.equal(view.step.confirm, true);
  assert.equal(view.step.title, words.title);
  assert.equal(view.step.body, words.body);
  assert.equal(view.step.support, words.support);
  assert.deepEqual(view.step.facts, [], "a confirmation shows no facts");
  const changed = stepView(step({ kind: "approve", reason: "changed", disclosures, words, facts }));
  assert.equal(changed.confirm, false, "an approval asked again because the way changed shows what changed");
  assert.deepEqual(changed.facts, [], "its raw facts are not drawn beside the plain sentences");
  assert.equal(changed.support, words.support, "the technical text stays under Copy details for support");
  assert.equal(stepView(step({ kind: "approve", reason: "first-time", facts })).changes, null, "only a changed approval lists what changed");
  const setup = stepView(step({ kind: "approve", reason: "first-time", facts }));
  assert.equal(setup.confirm, false);
  assert.deepEqual(setup.facts, [{ label: "Cost", value: "Free" }]);
});

test("a way’s row says the library’s four sentences in order, and keeps its technical text for support", () => {
  const own = way("own-address:durable", "Your own address", {
    words: {
      name: "Your own address",
      address: "You get an address that stays the same.",
      cost: "It costs what your web host charges.",
      needs: "Your web server must already be set up.",
      readers: "Your web server can read it.",
      confirm: null,
      support: "Publishes through the owner-managed proxy",
    },
  });
  const [row] = wayRows({ ways: [own], absent: [] }, undefined);
  assert.equal(row!.name, "Your own address");
  assert.deepEqual(row!.sentences, [
    "You get an address that stays the same.",
    "It costs what your web host charges.",
    "Your web server must already be set up.",
    "Your web server can read it.",
  ]);
  assert.equal(row!.support, "Publishes through the owner-managed proxy");
  const bare = way("lan:session", "This network", { words: { name: "This network", address: null, cost: null, needs: null, readers: null, confirm: null, support: null } as never });
  assert.deepEqual(wayRows({ ways: [bare], absent: [] }, undefined)[0]!.sentences, [], "a missing sentence is left out");
});

test("an off route that carries an error says it in the owner’s words and offers Turn on again", () => {
  const view = remoteAccessView(input({ state: stateOf(snapshot({ intent: "on", error: { code: "provider_unavailable", message: "library words with host_runtime codes" } })) }));
  assert.equal(view.screen === "off" && view.notice, "Couldn’t reach the service. It may be busy or down. Try again.");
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

test("starting shows the library’s progress words", () => {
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
  assert.ok(view.screen === "on" && view.changed === "Apps that use the old address can’t reach this server. Give them the new one:");
});

test("down shows the library’s words and whether it is retrying", () => {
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
    // A setup approval's own prose says how the connection is made: it is kept for the folded details, never the body.
    assert.equal(view.step.body, kind === "approve" ? null : "B");
    assert.equal(view.step.help, kind === "approve" ? null : "H");
    assert.deepEqual(view.step.technicalNotes, kind === "approve" ? ["B", "H"] : [], `${kind}: the library's prose is folded for an approval only`);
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

test("a changed approval states cost, readers and address in the way's own plain words, and lists no local address", () => {
  const disclosures = (over: Record<string, unknown>) =>
    ({
      reach: "internet",
      transport: "https",
      tlsEndsAt: "provider",
      readers: { provider: true, others: [], metadata: [] },
      cost: { kind: "free", summary: "Free" },
      address: { canChange: false, stability: "stable", scope: "account", conditions: [], ports: null },
      ...over,
    }) as unknown as NonNullable<Parameters<typeof step>[0]["disclosures"]>;
  const view = (over: Record<string, unknown>) => stepView(step({ kind: "approve", reason: "changed", disclosures: disclosures(over), target: "127.0.0.1:37807" }));
  assert.deepEqual(view({}).changes, ["It now costs nothing.", "Who can read what passes through: the service that gives you the address.", "Its address stays the same."]);
  assert.deepEqual(view({ cost: { kind: "paid", summary: "$8 a month.", amount: 8, currency: "USD", period: "month" } }).changes?.[0], "It now costs $8 a month.");
  assert.equal(view({ cost: { kind: "unknown", summary: "?" } }).changes?.[0], "What it costs is not known.");
  assert.equal(view({ readers: { provider: false, others: [], metadata: [] } }).changes?.[1], "Who can read what passes through: no one else.");
  assert.equal(view({ readers: { provider: true, others: ["people on this network", "your host"], metadata: [] } }).changes?.[1], "Who can read what passes through: the service that gives you the address, people on this network, and your host.");
  assert.equal(view({ readers: { provider: null, others: [], metadata: [] } }).changes?.[1], "Who can read what passes through: not known.");
  assert.equal(view({}).target, null, "the local address is not listed");
  assert.deepEqual([view({}).facts, view({}).reach, view({}).checkedFrom], [[], null, null]);
  const bare = stepView(step({ kind: "approve", reason: "changed", target: "127.0.0.1:37807" }));
  assert.deepEqual(bare.changes, ["The way this address is set up has changed. What it costs and who can read it have not."]);
});

test("for an assistant on the internet, the way that keeps its address, is free and is not read by its service comes first", () => {
  const facts = (provider: boolean | null, cost: "free" | "paid" | "unknown") =>
    ({ cost: { kind: cost, summary: "" }, readers: { provider, others: [], metadata: [] } }) as unknown as NonNullable<ReturnType<typeof way>["disclosures"]>;
  const good = way("good:attached", "Good", { addressMayChange: false, disclosures: facts(false, "free") });
  const rows = (ways: ReturnType<typeof way>[]) =>
    wayRows({ ways, absent: [] }, { name: "Claude", reach: "internet" }).map((row) => [row.id, row.recommended]);

  const worse = [
    way("changes:session", "Changes", { addressMayChange: true, disclosures: facts(false, "free") }),
    way("read:attached", "Read", { addressMayChange: false, disclosures: facts(true, "free") }),
    way("not-known:attached", "Reader not known", { addressMayChange: false, disclosures: facts(null, "free") }),
    way("paid:attached", "Paid", { addressMayChange: false, disclosures: facts(false, "paid") }),
    way("price:attached", "Price not known", { addressMayChange: false, disclosures: facts(false, "unknown") }),
    way("silent:attached", "States nothing", { addressMayChange: false, disclosures: null }),
  ];
  assert.deepEqual(rows([...worse, good]), [["good:attached", true], ...worse.map((other) => [other.id, false])]);
  assert.deepEqual(rows(worse), worse.map((other) => [other.id, false]), "none is recommended when none states all three");
  assert.deepEqual(rows([good, way("good-too:attached", "Good too", { addressMayChange: false, disclosures: facts(false, "free") })]), [["good:attached", true], ["good-too:attached", false]]);
  // The settings page has no assistant to choose for: the server's order, and nothing recommended.
  assert.deepEqual(wayRows({ ways: [...worse, good], absent: [] }, undefined).map((row) => [row.id, row.recommended]), [...worse, good].map((other) => [other.id, false]));
});

test("a new person is told how to get an address that stays exactly while Tailscale is not ready here and no listed way keeps its address", () => {
  const free = { cost: { kind: "free", summary: "" }, readers: { provider: false, others: [], metadata: [] } } as unknown as NonNullable<ReturnType<typeof way>["disclosures"]>;
  const temporary = way("localhost-run:session", "Temporary address");
  const funnel = way("tailscale-funnel:durable", "Tailscale", { addressMayChange: false, disclosures: free });
  // As the library answered on a clean Mac, and again with Tailscale installed but not signed in.
  const notReady = { way: "tailscale-funnel:durable", provider: "tailscale-funnel", need: "internet" as const, missing: ["account", "ready route"] };
  const claude = { name: "Claude", reach: "internet" as const };
  assert.equal(lastingAddressMissing({ ways: [temporary], absent: [notReady] }, claude), true);
  assert.equal(lastingAddressMissing({ ways: [temporary], absent: [notReady] }, undefined), true, "the settings page says it too");
  assert.equal(lastingAddressMissing({ ways: [temporary, funnel], absent: [] }, claude), false, "Tailscale is ready");
  assert.equal(lastingAddressMissing({ ways: [temporary], absent: [{ ...notReady, missing: ["account"] }] }, claude), false, "installing is not what is missing");
  assert.equal(lastingAddressMissing({ ways: [temporary], absent: [] }, claude), false);
  assert.equal(lastingAddressMissing({ ways: [temporary], absent: [notReady] }, { name: "Claude Code" }), false, "it needs no address");
  assert.equal(lastingAddressMissing(null, claude), false);
});
