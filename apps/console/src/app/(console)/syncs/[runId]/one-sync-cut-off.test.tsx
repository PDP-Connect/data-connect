// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CUT_OFF_BY_CLOSE, WAITING_FOR_SAVE } from "../../lib/source-status-words.ts";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
mock.module("server-only", { namedExports: {} });
import * as navigation from "next/navigation";
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {} }) } });

const times = (text: string, needle: string) => text.split(needle).length - 1;
const textOf = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const NOW_LINE = `Now: ${CUT_OFF_BY_CLOSE}`;

async function cutOffModel(overrides: Record<string, unknown> = {}) {
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const base = oneSyncPractice("interrupted", Date.now());
  return { ...base, currentSource: { currentState: NOW_LINE, currentAnswer: { action: null, needsYou: false, problem: false, sentence: { slot: null, text: CUT_OFF_BY_CLOSE } } }, ...overrides } as unknown as Parameters<typeof import("./one-sync-view.tsx").OneSyncView>[0]["model"];
}

test("a cut-off sync's page says the cut-off sentence once", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model: await cutOffModel(), offset: 0, practice: true }));
  assert.equal(times(textOf(html), CUT_OFF_BY_CLOSE), 1, textOf(html));
});

test("a cut-off sync's page still shows a different current line", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const model = await cutOffModel({ currentSource: { currentState: "Now: Sync again to copy the rest.", currentAnswer: { action: null } } });
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice: true }));
  assert.match(textOf(html), /Sync again to copy the rest/);
});

test("a cut-off sync does not offer a newer run's retry", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const base = await cutOffModel();
  const model: typeof base = { ...base, currentSource: {
    id: "fixture-source", name: base.name, connector: base.connector,
    lastRunId: "newer-sync", currentState: "Now: Sync again to copy the rest.",
    currentAnswer: { row: 16, tone: "plain", words: "Sync again to copy the rest.", needsYou: false, problem: true,
      sentence: { slot: null, text: "Sync again to copy the rest." }, action: { kind: "sync_now", label: "Try again", filled: true } },
  } };
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice: true }));
  const body = textOf(html);
  assert.equal(times(body, CUT_OFF_BY_CLOSE), 1, body);
  assert.match(body, /Sync again to copy the rest/);
  assert.doesNotMatch(body, /Try again/);
});

test("the page of a cut-off sync does not show a newer run as saving", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const base = await cutOffModel();
  const model: typeof base = { ...base, currentSource: {
    id: "fixture-source", name: base.name, connector: base.connector,
    lastRunId: "newer-sync", currentState: `Now: ${WAITING_FOR_SAVE}`,
    currentAnswer: { row: 11, tone: "plain", words: WAITING_FOR_SAVE, needsYou: false, problem: false,
      sentence: { slot: null, text: WAITING_FOR_SAVE }, action: null },
  } };
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice: true }));
  const body = textOf(html);
  assert.equal(times(body, CUT_OFF_BY_CLOSE), 1, body);
  assert.equal(times(body, WAITING_FOR_SAVE), 0, body);
});

test("the count line is hidden when there is no true count to say", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const none = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model: await cutOffModel({ total: 0, kinds: null }), offset: 0, practice: true }));
  assert.doesNotMatch(textOf(none), /Nothing to copy|Copied/);
  const some = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model: await cutOffModel({ total: 7000, kinds: null }), offset: 0, practice: true }));
  assert.match(textOf(some), /Copied at least 7,000 records\./);
});

test("the day view says the cut-off sentence once, across rows", async () => {
  const { SyncDayRows } = await import("../day/sync-day-view.tsx");
  const entry = (n: number) => ({ id: `run_${n}`, history_id: `h${n}`, connection_id: "conn_1", connector_id: "northwind", outcome: "interrupted", records: 5, at: new Date(Date.now() - n * 60_000).toISOString(), cause: null, missing: [], trigger: "scheduled" });
  const sources = [{ id: "conn_1", name: "Northwind", serviceName: "Northwind", currentState: NOW_LINE, currentAnswer: { action: null } }];
  const html = renderToStaticMarkup(React.createElement(SyncDayRows, { name: "Northwind", day: "2026-12-01", offset: 0, rows: [entry(1), entry(2), entry(3)] as never, sources: sources as never }));
  assert.equal(times(textOf(html), CUT_OFF_BY_CLOSE), 1, textOf(html));
});

test("a syncing page shows the source's stored total beneath Syncing now, but not when only a copy receipt exists", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const base = oneSyncPractice("syncing");
  const source = { id: "fixture-source", connector: "northwind", name: "Northwind" };
  const kind = { copied: 0, count: 12_400, held: 12_400, line: "12,400 records", missing: false };
  const rendered = (storedTotal: number | null) => textOf(renderToStaticMarkup(React.createElement(OneSyncView, {
    language: "en-US", model: { ...base, total: null, kindNames: { messages: "Messages" }, currentSource: {
      ...source, storedTotal, currentKinds: { messages: kind },
    } }, offset: 0, practice: true,
  })));
  const known = rendered(12_400);
  assert.match(known, /Syncing now\.[\s\S]*12,400 records in Northwind\./);
  assert.doesNotMatch(known, /so far/);
  const unknown = rendered(null);
  assert.match(unknown, /Syncing now\./);
  assert.doesNotMatch(unknown, /12,400 records in Northwind/);
});
