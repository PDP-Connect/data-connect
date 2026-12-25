// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { SyncsView } from "../syncs/syncs-view.tsx";
import { DEMO_SYNCS_MODEL } from "../syncs/syncs-demo.ts";
import { ACTIVITY_STATES, READ_STATES, readPractice, historyPracticeSources, SYNC_DETAIL_STATES, SYNC_STATES, SYNC_DAY_STATES, syncPractice, syncDayPractice } from "./practice.ts";
import { oneSyncPractice } from "../syncs/[runId]/one-sync-model.ts";
import { ActivityView } from "../activity/activity-view.tsx";
import { ReadDayView } from "../activity/day/read-day-view.tsx";
import { groupAppHistory, practiceAppHistory, practiceHistoryApps } from "./history-apps.ts";
import { historyDayCount, personDay, visibleDays } from "./day-cut.ts";
import { guardTechnicalDetails } from "./technical-details-guard.ts";
mock.module(new URL("../syncs/[runId]/actions.ts",import.meta.url).href, { exports: { cancelRunAction: async () => ({ok:true}), submitRunInteractionAction: async () => ({error:null,status:"success"}) } });
mock.module("server-only", { namedExports: {} });
// These tests read every row of a day, so the fold of finished syncs is drawn open here (history-fold.test.mts covers it).
mock.module(new URL("../syncs/finished-syncs-fold.tsx", import.meta.url).href, { namedExports: { FinishedSyncsFold: ({ children }: { children: React.ReactNode }) => children } });
mock.module("next/navigation", { exports: { useRouter: () => ({ refresh() {}, replace() {} }) } });
(globalThis as typeof globalThis & { React: typeof React }).React = React;
const banned = /\b(run|trace|grant|stream|checkpoint|gap|rejected|surface|skipped|abandoned|succeeded|collected|Peek|events|Duration|Details|active|Waiting|PDPP|install|package|connector|manifest|digest|registered|operator|instance|dashboard|modality|credential|seal|coverage|fetched|retryable|outbox|heartbeat|backoff|configuration|revision|client|scope|OAuth|bearer|token|registration|consent|revoke|revoked|issued)\b|\d{2}:\d{2}:\d{2}|\b[a-z]+_[a-z]+_/i;
export function assertPlain(node: React.ReactElement) {
  const document = new JSDOM(renderToStaticMarkup(node)).window.document;
  // "Technical details" is the name of the page section. The shared guard allows it only when the
  // whole trimmed text of its nearest link or folded-section label is exactly "Technical details",
  // the way the shared link and TechnicalDisclosure draw it. Anything else throws here.
  const text = guardTechnicalDetails(document);
  assert.doesNotMatch(text,banned);
  return document;
}
for (const state of SYNC_STATES) test(`sync history practice ${state} uses plain words and truthful counts`, async () => {
  const { loadHistoryRuns } = await import("../syncs/load-history-runs.ts");
  const { DailySyncsView } = await import("../syncs/daily-syncs-view.tsx");
  const model = syncPractice(state, 120);
  assert.equal(model.history.mode, "days");
  const days = visibleDays(model.history.data, historyDayCount());
  const rows = model.history.data.filter((row) => days.includes(row.day));
  const { runs, moreRuns } = await loadHistoryRuns(rows, 120, state);
  const document = assertPlain(
    <DailySyncsView language="en-US"
      current={model.now}
      demo={state}
      moreRuns={moreRuns}
      offset={120}
      rows={rows}
      runs={runs}
      sources={model.sources}
    />
  );
  if (state === "mixed") {
    const summaries = [...document.querySelectorAll('a[data-row="sync-summary"]')];
    assert.equal(summaries.filter(row => row.textContent?.includes("Checked 24 times · Nothing to copy")).length, 1);
    assert.match(document.body.textContent ?? "", /3 could not start/);
    assert.match(document.body.textContent ?? "", /Copied 14 records/);
    assert.equal(document.querySelectorAll('a[data-row="sync"] .rr-g-row__second').length > 0, true);
  }
  if (state === "forty") {
    const connections = Array.from(
      document.querySelectorAll('a:is([data-row="sync"], [data-row="sync-summary"])[href]'),
      (row) => new URL(row.getAttribute("href")!, "https://console.example").searchParams.get("connection_id")
    );
    assert.equal(new Set(connections.filter(Boolean)).size, 40);
  }
});
// The search box's "Failed syncs" opens this list: the good syncs of a day with one failure do not belong in it.
test("only problems keeps the syncs that failed, and no day without one", async () => {
  const { loadHistoryRuns } = await import("../syncs/load-history-runs.ts");
  const { history } = syncPractice("mixed", 120);
  if (history.mode !== "days") throw new Error("mode");
  const all = await loadHistoryRuns(history.data, 120, "mixed");
  const problems = await loadHistoryRuns(history.data, 120, "mixed", 120, true);
  assert.ok(all.runs.some((run) => run.outcome === "finished" && !run.missing?.length));
  assert.ok(problems.runs.some((run) => run.outcome === "failed"));
  assert.equal(problems.runs.some((run) => run.outcome === "finished" && !run.missing?.length), false);
  assert.ok(problems.days.length > 0 && problems.days.length < all.days.length);
  assert.deepEqual(new Set(problems.days.map((day) => day.connection_id)), new Set(problems.runs.map((run) => run.connection_id)));
});
for (const state of SYNC_DAY_STATES) test(`one data source day practice ${state} renders real sync rows`, async () => {
  const { SyncDayView } = await import("../syncs/day/sync-day-view.tsx");
  const history = syncDayPractice(state,120); if (history.mode !== "syncs") return;
  assertPlain(<SyncDayView language="en-US" name="Amazon" day={personDay(Date.now(),120)} offset={120} rows={history.data.slice(0,50)} moreHref={history.data.length > 50 ? "?more=1" : undefined} />);
});

for (const state of SYNC_DETAIL_STATES) test(`one sync practice ${state} uses plain words and honest missing facts`, async () => {
  const { OneSyncView } = await import("../syncs/[runId]/one-sync-view.tsx");
  const doc = assertPlain(<OneSyncView language="en-US" model={oneSyncPractice(state)} offset={120} practice />);
  if (state === "interrupted") {
    assert.ok(doc.body.textContent?.includes("Stopped when DataConnect closed. What it had copied is kept."));
  }
});

for (const state of ACTIVITY_STATES) test(`activity practice ${state} names apps and counts only data reads`, () => {
  const {history,apps} = practiceAppHistory(state,120); if (history.mode !== "days") return;
  const doc = assertPlain(<ActivityView language="en-US" rows={groupAppHistory(history.data,apps)} changes={history.changes} apps={apps} sources={historyPracticeSources()} offset={120} params={state === "changes" ? {only_access:"true"} : {}} demo={state} />);
  if (state === "mixed") { assert.match(doc.body.textContent ?? "",/ChatGPT read Amazon, Reddit, and 2 more/); }
});
for (const state of READ_STATES) test(`app reading day ${state} describes each stored kind in words`, () => {
  const history = readPractice(state); if (history.mode !== "reads") return;
  const app = practiceHistoryApps("mixed")[0]!;
  assertPlain(<ReadDayView language="en-US" app={app} day={personDay(Date.now(),120)} offset={120} rows={history.data.slice(0,50)} sources={historyPracticeSources()} moreHref={history.data.length > 50 ? "?more=1" : undefined} />);
});

test("an empty first page with more to load does not say the day had nothing", () => {
  const app = practiceHistoryApps("mixed")[0]!;
  const day = personDay(Date.now(),120);
  const text = (nextCursor: string | null) => new JSDOM(renderToStaticMarkup(<ReadDayView language="en-US" app={app} day={day} offset={120} rows={[]} sources={historyPracticeSources()} nextCursor={nextCursor} loadMore={async () => ({ rows: [], next: null })} />)).window.document.body.textContent ?? "";
  assert.doesNotMatch(text("next"), /Nothing that day/);
  assert.match(text(null), /Nothing that day/);
});

test("an app's recent reading uses the same day rows and stops at five", async () => {
  const { RecentReading } = await import("../apps/[grantId]/recent-reading.tsx");
  const {history,apps} = practiceAppHistory("mixed",120); if (history.mode !== "days") throw Error("wrong mode");
  const rows = groupAppHistory(history.data,apps).filter(row=>row.app.clientIds.includes("practice-app-0"));
  const eight = Array.from({length:8},(_,index)=>({...rows[0]!,day:personDay(Date.now()-index*86400000,120)}));
  const document = assertPlain(<RecentReading language="en-US" rows={eight} sources={historyPracticeSources()} offset={120} />);
  assert.match(document.body.textContent ?? "",/What it has read lately/);
  assert.equal(document.querySelectorAll('a[href^="/activity/day"]').length,5);
});
test("practice sync rows stay inside their stated day just after midnight",()=>{
  const offset=120;const now=Date.parse("2026-11-25T22:02:00.000Z");
  const model=syncPractice("forty",offset,now);
  if(model.history.mode!=="days")throw Error("wrong mode");
  for(const row of model.history.data)assert.equal(personDay(row.last_at!,offset),row.day);
});

test("a bare Technical details label fails the plain-words guard", () => {
  assert.throws(() => assertPlain(<div><h2 id="technical">Technical details</h2></div>), /outside a link or a sentence pointing to it/);
});
test("a Technical details heading ending in a period fails the plain-words guard", () => {
  assert.throws(() => assertPlain(<div><h2>Technical details.</h2></div>), /outside a link or a sentence pointing to it/);
});
test("a bare Technical details sentence fails the plain-words guard", () => {
  assert.throws(() => assertPlain(<div><p>Technical details.</p></div>), /outside a link or a sentence pointing to it/);
});
test("the shared Technical details link passes the plain-words guard", () => {
  assertPlain(<div><a href="/sync-history/run-1/technical">Technical details</a></div>);
});
test("the folded section label passes the plain-words guard", () => {
  assertPlain(<div><summary>Technical details</summary></div>);
});
test("a link with extra words fails the plain-words guard", () => {
  assert.throws(() => assertPlain(<div><a href="/sync-history/run-1/technical">Open Technical details</a></div>), /outside a link or a sentence pointing to it/);
});
test("valid prose split by inline markup fails the plain-words guard", () => {
  assert.throws(() => assertPlain(<div><p>See <strong>Technical details</strong> for the ids.</p></div>), /outside a link or a sentence pointing to it/);
});
test("a sentence pointing to Technical details fails the plain-words guard", () => {
  assert.throws(() => assertPlain(<div><p>See Technical details for the ids.</p></div>), /outside a link or a sentence pointing to it/);
});
test("a link split by inline markup fails the plain-words guard", () => {
  assert.throws(() => assertPlain(<div><a href="/sync-history/run-1/technical"><span>Technical</span> details</a></div>), /split across elements/);
});
test("Technical details split across two blocks fails the plain-words guard", () => {
  assert.throws(() => assertPlain(<div><p>Technical </p><p>details</p></div>), /split across elements/);
});
test("a sentence ending under Technical details passes the plain-words guard", () => {
  const document = assertPlain(<div><p>What it recorded is under Technical details.</p></div>);
  assert.match(document.body.textContent ?? "", /under Technical details\./);
  assert.throws(() => assertPlain(<div><h2>Under Technical details.</h2></div>), /outside a link or a sentence pointing to it/);
});
test("the former exact counters and source facts remain on the technical overview",()=>{
  const document=new JSDOM(renderToStaticMarkup(<SyncsView title="Technical details for data sources" model={DEMO_SYNCS_MODEL} seeded />)).window.document;
  assert.match(document.body.textContent ?? "",/Technical details for data sources/);
  assert.match(document.body.textContent ?? "",/streams on schedule/);
  assert.match(document.body.textContent ?? "",/Streams by source/);
});
