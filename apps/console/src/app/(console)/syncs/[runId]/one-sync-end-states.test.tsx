// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
mock.module("server-only", { namedExports: {} });
import * as navigation from "next/navigation";
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {} }) } });

/**
 * The page of one sync, in every end state: one sentence says who started it and how it ended, what it copied has its
 * own heading, what was not copied says why, there is one next step, and the link to the data source is one row at the
 * foot named for where it goes.
 */
type Model = Parameters<typeof import("./one-sync-view.tsx").OneSyncView>[0]["model"];

async function render(overrides: Record<string, unknown>, practice = true) {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const model = { ...oneSyncPractice("failed", Date.now()), viewerIsRunOwner: true, trigger: "scheduled", ...overrides } as unknown as Model;
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice }));
  const { window } = new JSDOM(html);
  const document = window.document;
  const text = (node: Element | null | undefined) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
  const state = document.querySelector('[data-testid="sync-state"]');
  return {
    document,
    text,
    sentence: text(state?.querySelector("p")),
    state: text(state),
    body: text(document.body),
    // The controls a person can press inside the state block: the single next step.
    steps: [...(state?.querySelectorAll("a, button") ?? [])].map(text),
    foot: [...document.querySelectorAll("a")].map(text).filter((label) => label.startsWith("Open ")),
    time: text(document.querySelector(".rr-g-page__intro")),
  };
}

const NEXT_STEP = { currentState: "Now: Northwind still needs setup.", currentAnswer: { action: { kind: "continue_setup", label: "Continue setup" }, words: "Northwind still needs setup.", row: 2, tone: "attention", needsYou: true, problem: true, sentence: { slot: null, text: "Northwind still needs setup." } } };
const KINDS = [{ kind: "orders", count: 3 }];

function assertQuiet(page: { body: string; state: string }, label: string) {
  assert.doesNotMatch(page.body, /You started it|Now:|\bSee\b|Some records didn.t come|What it brought/, label);
}

test("finished: who started it and that it finished, what it copied, and one link to the source", async () => {
  const page = await render({ outcome: "finished", trigger: "scheduled", missing: [], kinds: KINDS, total: 3, currentSource: undefined });
  assert.match(page.sentence, /^DataConnect started this sync on schedule\. It finished\./);
  assert.match(page.time, /^(Today|Yesterday|[A-Z][a-z]{2} \d)/, "the time line starts with a capital");
  assert.match(page.body, /What it copied/);
  assert.deepEqual(page.steps, [], "a finished sync has no next step");
  assert.deepEqual(page.foot, ["Open Northwind"]);
  assertQuiet(page, "finished");
});

test("Sync history is the back link, and the open-source link goes to the scoped account", async () => {
  const source = { id: "work account", connector: "northwind", name: "Northwind - Work" };
  const finished = { outcome: "finished", trigger: "scheduled", missing: [], kinds: KINDS, total: 3, name: source.name, connector: source.connector, connection: source.id };
  const page = await render({ ...finished, currentSource: source }, false);
  const trail = page.document.querySelector('nav[aria-label="Breadcrumb"]');
  assert.ok(trail);
  const back = trail.querySelector("[data-parent] a");
  assert.equal(page.text(back), "Sync history");
  assert.equal(back?.getAttribute("href"), "/sync-history");
  assert.equal(trail.querySelectorAll("a").length, 1);
  const sourceLinks = [...page.document.querySelectorAll("a")].filter(link => page.text(link) === "Open Northwind - Work");
  assert.deepEqual(sourceLinks.map(link => link.getAttribute("href")), ["/data-sources/work%20account"]);

  const noSource = await render({ ...finished, currentSource: undefined }, false);
  assert.equal(noSource.text(noSource.document.querySelector('nav[aria-label="Breadcrumb"] [data-parent] a')), "Sync history");
  assert.deepEqual(noSource.foot, []);
});

test("finished with some kinds not copied: each kind says why, or says DataConnect does not know", async () => {
  const page = await render({ outcome: "finished", trigger: "manual", kinds: KINDS, total: 3, missing: [{ name: "Messages", canRetry: false, reason: null }, { name: "Photos", canRetry: true, reason: "Northwind asked for a new sign-in." }], currentSource: undefined });
  assert.match(page.sentence, /^You started this sync\. It finished\. Some records weren’t copied\./);
  assert.match(page.body, /Not copied/);
  assert.match(page.body, /Messages\s*DataConnect couldn’t tell why\./);
  assert.match(page.body, /Photos\s*Northwind asked for a new sign-in\./);
  assert.doesNotMatch(page.body, /Didn’t come|didn’t come/);
  assertQuiet(page, "finished with gaps");
});

test("zero records with a gap never says that some were copied", async () => {
  const page = await render({ outcome: "finished", trigger: "manual", kinds: [], total: 0, missing: [{ name: "records", canRetry: false }], currentSource: undefined });
  assert.match(page.sentence, /Nothing was copied\./);
  assert.doesNotMatch(page.body, /Some records/);
});

test("stopped by the person: one sentence for who started and stopped it, no second reason, no source setup state", async () => {
  const page = await render({ outcome: "stopped", trigger: "manual", evidence: { reason: "owner_cancelled", error: null, connector_error: null }, kinds: KINDS, total: 3, missing: [{ name: "records", canRetry: false, reason: "Northwind asked DataConnect to try again later." }], retryHref: "/connect/browser-session/northwind", currentSource: NEXT_STEP });
  assert.equal(page.sentence, "You started this sync and stopped it before it finished.");
  assert.match(page.body, /Not copied this timeSome records/, "the row still names what was not copied");
  assert.doesNotMatch(page.body, /try again later|doesn’t know why|couldn’t tell why|because the sync was stopped/, "no second reason under Not copied this time");
  assert.doesNotMatch(page.body, /still needs setup|Continue setup/, "the source's setup state is said on the source's page, not here");
  assert.deepEqual(page.steps, [], "no setup step on a page about one sync");
  assert.deepEqual(page.foot, ["Open Northwind"]);
  assertQuiet(page, "stopped");
  const other = await render({ outcome: "stopped", trigger: "scheduled", evidence: { reason: "owner_cancelled", error: null, connector_error: null }, missing: [], currentSource: undefined });
  assert.equal(other.sentence, "DataConnect started this sync on schedule. You stopped it before it finished.");
});

test("failed with a known reason: the reason is in the one sentence, said once", async () => {
  const page = await render({ outcome: "failed", trigger: "scheduled", evidence: { reason: "session_expired", error: null, connector_error: null }, kinds: null, total: null, missing: [], retryHref: "/connect/browser-session/northwind", currentSource: undefined });
  assert.match(page.sentence, /^DataConnect started this sync on schedule\. It could not finish: .+\.$/);
  const reason = page.sentence.replace(/^.*It could not finish: /, "");
  assert.equal(page.body.split(reason).length - 1, 1, `the reason is said once: ${page.body}`);
  assertQuiet(page, "failed known");
});

// Sweep 1210 row 16: the sentence says why the sync could not finish; the "Not copied this time" row names what was not
// copied and never gives a reason again, least of all "doesn't recognise" and "the last sync" on a page about one sync.
test("failed with the run's own gap: the reason is said once, and the not-copied row says no reason", async () => {
  const page = await render({
    outcome: "failed", trigger: "manual", kinds: [{ kind: "orders", count: 3 }], total: 3, missing: [], retryHref: "/data-sources/northwind", currentSource: undefined,
    evidence: { reason: "connector_reported_failed", error: null, connector_error: { code: "upstream_unavailable", message: "Northwind answered 503" } },
    knownGaps: [{ kind: "run_failed", reason: "connector_reported_failed", message: "Northwind answered 503", severity: "error" }],
  });
  assert.equal(page.sentence, "You started this sync. It could not finish: Northwind was not available.");
  assert.match(page.body, /Not copied this timeSome records/, "the row still names what was not copied");
  assert.doesNotMatch(page.body, /recognis|the last sync|doesn.t know why/i, page.body);
  assert.equal(page.body.split("Northwind was not available").length - 1, 1, "the cause is said once");
});

test("failed with a gap whose reason no one recognises: no row on a page about one sync says the last sync stopped", async () => {
  const page = await render({
    outcome: "failed", trigger: "manual", kinds: null, total: null, missing: [], retryHref: "/data-sources/northwind", currentSource: undefined,
    evidence: { reason: null, error: null, connector_error: null },
    knownGaps: [{ kind: "run_failed", reason: "connector_reported_failed", severity: "error", connector_error: { code: "some_new_source_code" } }],
  });
  assert.doesNotMatch(page.body, /recognis|the last sync/i, page.body);
});

test("failed with an unknown reason: it says so, and the one step follows", async () => {
  const page = await render({ outcome: "failed", trigger: "manual", evidence: { reason: null, error: null, connector_error: null }, kinds: null, total: null, missing: [], retryHref: "/data-sources/northwind", currentSource: { currentState: "Now: The last sync stopped and DataConnect doesn’t know why. Your records are kept.", currentAnswer: { action: { kind: "link", label: "Try again" }, words: "The last sync stopped.", row: 16, tone: "plain", needsYou: false, problem: true, sentence: { slot: null, text: "The last sync stopped." } } } });
  assert.equal(page.sentence, "You started this sync. It could not finish. DataConnect couldn’t tell why.");
  assert.deepEqual(page.steps, ["Try again"]);
  assertQuiet(page, "failed unknown");
});

test("waiting for the person: who started it, that it waits, and the one step", async () => {
  const page = await render({ outcome: "needs_you", trigger: "manual", kinds: null, total: null, missing: [], currentSource: undefined });
  assert.match(page.sentence, /^You started this sync\. .*(needs you|waiting|Needs you)/i);
  assert.equal(page.steps.length, 1, "one way forward");
  assertQuiet(page, "waiting");
});

test("a person who did not start the sync is not told they did", async () => {
  const page = await render({ outcome: "finished", trigger: "manual", viewerIsRunOwner: false, missing: [], kinds: KINDS, total: 3, currentSource: undefined });
  assert.match(page.sentence, /^This sync was started by hand\. It finished\./);
  assert.doesNotMatch(page.body, /You started/);
});

test("a failed sync keeps the records it saved, as its own line beside the cause", async () => {
  const saved = await render({ outcome: "failed", trigger: "scheduled", evidence: { reason: "session_expired", error: null, connector_error: null }, kinds: null, total: 14, missing: [], retryHref: "/data-sources/northwind", currentSource: undefined });
  assert.match(saved.sentence, /It could not finish: .+\.$/);
  assert.equal(saved.document.body.textContent?.match(/Copied 14 records\./g)?.length, 1, `the saved count is said once: ${saved.body}`);
  assert.doesNotMatch(saved.sentence, /14/, "the count is its own fact, not part of the cause");
  const none = await render({ outcome: "failed", trigger: "scheduled", evidence: { reason: "session_expired", error: null, connector_error: null }, kinds: null, total: 0, missing: [], retryHref: "/data-sources/northwind", currentSource: undefined });
  assert.doesNotMatch(none.body, /Nothing to copy|Copied/, "a failed sync that saved none makes no claim about the source");
});

test("a zero-record failed sync does not imply some records were copied", async () => {
  const page = await render({ outcome: "failed", trigger: "manual", kinds: null, total: 0,
    missing: [{ name: "records", canRetry: false, reason: null }], knownGaps: undefined, currentSource: undefined });
  assert.match(page.body, /Not copied this timeThe records/);
  assert.doesNotMatch(page.body, /Not copied this timeSome records/);
});

test("a failed sync that saved records of a kind needing the person still shows every saved count", async () => {
  const page = await render({
    outcome: "failed", trigger: "scheduled", id: "run-9", evidence: { reason: "session_expired", error: null, connector_error: null },
    kinds: [{ kind: "orders", count: 60 }, { kind: "photos", count: 40 }], total: 100, retryHref: "/data-sources/northwind",
    missing: [{ name: "Photos", stream: "photos", canRetry: true, reason: "Northwind asked for a new sign-in." }],
    currentSource: { lastRunId: "run-9", latestGapClasses: [{ stream: "photos", kind: "needs_person" }] },
  });
  assert.match(page.body, /\b60\b/, `the saved count of the kind that copied is shown: ${page.body}`);
  assert.match(page.body, /\b40\b/, `the saved count of the kind that needs the person is shown: ${page.body}`);
});

test("the source's present line adds what happens next without saying the cause again, and is not dropped for sharing it", async () => {
  const { resolveSyncCause } = await import("../../lib/sync-cause.ts");
  const cause = resolveSyncCause({ reason: "session_expired", error: null, connector_error: null } as never, "Northwind").sentence;
  const tail = "DataConnect can sync it again in 20 minutes.";
  const answer = { action: null, words: `${cause} ${tail}`, row: 16, tone: "plain", needsYou: false, problem: true, sentence: { slot: null, text: `${cause} ${tail}` } };
  const newest = await render({ outcome: "failed", trigger: "scheduled", evidence: { reason: "session_expired", error: null, connector_error: null }, kinds: null, total: null, missing: [], retryHref: null, id: "run-7", currentSource: { lastRunId: "run-7", currentState: `Now: ${cause} ${tail}`, currentAnswer: answer } });
  assert.equal(newest.body.split(cause).length - 1, 1, `the cause is said once: ${newest.body}`);
  assert.match(newest.body, /DataConnect can sync it again in 20 minutes\./, "the new next-step information is not lost");
  // An older run: the source's present line is another fact about the source and is shown whole.
  const older = await render({ outcome: "failed", trigger: "scheduled", evidence: { reason: "session_expired", error: null, connector_error: null }, kinds: null, total: null, missing: [], retryHref: null, id: "run-3", currentSource: { lastRunId: "run-7", currentState: `Now: ${cause} ${tail}`, currentAnswer: answer } });
  assert.match(older.body, new RegExp(`${cause.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ${tail.replace(".", "\\.")}`), "an older run shows the source's present line whole");
});

test("a kind that carries its own recorded cause keeps it on a stopped sync", async () => {
  const page = await render({ outcome: "stopped", trigger: "manual", evidence: { reason: "owner_cancelled", error: null, connector_error: null }, kinds: KINDS, total: 3, missing: [{ name: "Photos", canRetry: true, reason: "Northwind asked for a new sign-in." }, { name: "Messages", canRetry: true, reason: null }], currentSource: undefined });
  assert.match(page.body, /Photos\s*Northwind asked for a new sign-in\./, "the recorded cause is not replaced by the stop");
  assert.match(page.body, /Messages\s*DataConnect couldn’t tell why\./, "with no recorded cause the stop is not invented as one");
});

test("an active sync says who started it, with when, and then that it is syncing", async () => {
  const started = new Date(Date.now() - 3 * 60_000).toISOString();
  const byYou = await render({ outcome: "syncing", trigger: "manual", started, completed: null, kinds: null, total: null, missing: [] });
  assert.match(byYou.sentence, /^You started this sync .*ago\. Syncing now\.$/);
  const onSchedule = await render({ outcome: "syncing", trigger: "scheduled", started, completed: null, kinds: null, total: null, missing: [] });
  assert.match(onSchedule.sentence, /^DataConnect started this sync on schedule .*ago\. Syncing now\.$/);
  const byHand = await render({ outcome: "syncing", trigger: "manual", viewerIsRunOwner: false, started, completed: null, kinds: null, total: null, missing: [] });
  assert.match(byHand.sentence, /^This sync was started by hand .*ago\. Syncing now\.$/);
  const unknown = await render({ outcome: "syncing", trigger: null, started, completed: null, kinds: null, total: null, missing: [] });
  assert.match(unknown.sentence, /^Syncing now\. Started .*ago\.$/, "with no starter the old sentence stands");
});

test("a sync that never started says who asked for it and that DataConnect could not start it, once", async () => {
  const unstarted = { outcome: "could_not_start", kinds: null, total: null, missing: [] };
  // No cause DataConnect can word: the one sentence, then that DataConnect does not know why.
  for (const [trigger, owner, said] of [
    ["manual", true, "You asked for this sync, but DataConnect could not start it."],
    ["manual", false, "This sync was asked for by hand, but DataConnect could not start it."],
    ["scheduled", true, "This sync was scheduled, but DataConnect could not start it."],
    ["retry", true, "DataConnect tried this sync again after a failure, but could not start it."],
  ] as const) {
    const page = await render({ ...unstarted, trigger, viewerIsRunOwner: owner, evidence: { reason: null, error: null, connector_error: null } });
    assert.equal(page.sentence, `${said} DataConnect couldn’t tell why.`);
    assert.doesNotMatch(page.sentence, /\bstarted this sync|this sync.*this sync/i);
  }
  const bare = await render({ ...unstarted, trigger: null, evidence: { reason: null, error: null, connector_error: null } });
  assert.equal(bare.sentence, "DataConnect could not start this sync. DataConnect couldn’t tell why.");
});

test("a sync that never started puts the starter alone before a cause that already says it could not start", async () => {
  const unstarted = { outcome: "could_not_start", kinds: null, total: null, missing: [], evidence: { reason: "launch_failed", error: null, connector_error: null } };
  for (const [trigger, owner, asked] of [["manual", true, "You asked for this sync."], ["manual", false, "This sync was asked for by hand."], ["scheduled", true, "DataConnect scheduled this sync."], ["retry", true, "DataConnect tried this sync again after a failure."]] as const) {
    const page = await render({ ...unstarted, trigger, viewerIsRunOwner: owner });
    assert.equal(page.sentence, `${asked} DataConnect could not start this sync.`);
    assert.equal(page.sentence.match(/could not start/g)?.length, 1, "could not start is said once");
  }
  assert.equal((await render({ ...unstarted, trigger: null })).sentence, "DataConnect could not start this sync.");
  const browser = await render({ ...unstarted, trigger: "scheduled", evidence: { reason: "surface_start_failed", error: null, connector_error: null } });
  assert.equal(browser.sentence, "DataConnect scheduled this sync. DataConnect could not start its browser.");
});

test("a sync that never started and has a cause that does not say so keeps both sentences", async () => {
  const page = await render({ outcome: "could_not_start", trigger: "manual", kinds: null, total: null, missing: [], evidence: { reason: "upstream_unavailable", error: null, connector_error: null } });
  assert.match(page.sentence, /^You asked for this sync, but DataConnect could not start it\. .+\.$/);
  assert.equal(page.sentence.match(/could not start/g)?.length, 1);
});

test("a finished sync with rejected records joins the starter to how it ended, then says how many were not saved", async () => {
  const finished = { outcome: "finished", kinds: KINDS, total: 3, missing: [], permanentlyRejected: 3 };
  assert.equal((await render({ ...finished, trigger: "manual" })).sentence, "You started this sync and it finished. DataConnect couldn’t save 3 records.");
  assert.equal((await render({ ...finished, trigger: "scheduled" })).sentence, "DataConnect started this sync on schedule and it finished. DataConnect couldn’t save 3 records.");
  assert.equal((await render({ ...finished, trigger: "manual", viewerIsRunOwner: false })).sentence, "This sync was started by hand and it finished. DataConnect couldn’t save 3 records.");
  assert.equal((await render({ ...finished, trigger: "retry" })).sentence, "DataConnect started this sync again after a failure and it finished. DataConnect couldn’t save 3 records.");
  assert.equal((await render({ ...finished, trigger: null })).sentence, "This sync finished. DataConnect couldn’t save 3 records.");
  assert.equal((await render({ ...finished, trigger: "manual", permanentlyRejected: 0 })).sentence.startsWith("You started this sync. It finished."), true, "a known zero changes nothing");
});

test("a stopped sync keeps a cause recorded before the stop and invents none for a kind without one", async () => {
  const setAside = { kind: "detail_gap", reason: "quarantined", stream: "messages", recovery_hint: { action: "not_retriable", retryable: false } };
  const page = await render({
    outcome: "stopped", trigger: "manual", evidence: { reason: "owner_cancelled", error: null, connector_error: null }, kinds: KINDS, total: 3,
    kindNames: { messages: "Messages", photos: "Photos" }, knownGaps: [setAside], missing: [{ name: "Messages", stream: "messages", canRetry: false }, { name: "Photos", stream: "photos", canRetry: true }],
  });
  assert.match(page.body, /set it aside/, "the gap the run recorded before the stop keeps its own words");
  assert.match(page.body, /Photos\s*DataConnect couldn’t tell why\./);
  assert.doesNotMatch(page.body, /because the sync was stopped/);
});
