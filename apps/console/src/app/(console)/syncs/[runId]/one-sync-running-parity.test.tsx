// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { sourceAnswer, WAITING_FOR_SAVE } from "../../lib/source-status-words.ts";
import { SourceStateSentenceText } from "../../sources/[connector]/source-state-sentence.tsx";
import { buildSourcesDemoSummaries } from "../../sources/sources-demo-data.ts";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
mock.module("server-only", { namedExports: {} });
import * as navigation from "next/navigation";
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {} }) } });

// Risk: the source page and the sync page tell one running sync in different words, or in different colours, or in the accent colour for a state that needs nothing from the person.
// Oracle: the markup of both pages for one stored run, read at the same instant, in the same language and zone.
const STARTED = "2026-06-12T23:57:00Z";
const NOW = new Date("2026-06-13T00:00:00Z");

function runningSource(waiting: boolean) {
  const base = buildSourcesDemoSummaries("mixed")[0]!;
  return {
    ...base,
    last_run: { ...base.last_run!, failure_reason: null, finished_at: null, started_at: STARTED, status: "in_progress",
      ...(waiting ? { waiting_for_save: { since: "2026-06-12T23:58:00Z" } } : {}) },
  };
}

async function bothPages(waiting: boolean) {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const source = runningSource(waiting);
  const options = { language: "en-US", now: NOW, zone: 0 };
  const answer = sourceAnswer(source, options);
  const base = oneSyncPractice("syncing", NOW.getTime())!;
  const model = { ...base, started: STARTED, currentSource: { currentAnswer: answer } } as unknown as Parameters<typeof OneSyncView>[0]["model"];
  const syncPage = new JSDOM(renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, now: NOW.getTime(), offset: 0, practice: true }))).window.document;
  const sourcePage = new JSDOM(renderToStaticMarkup(React.createElement(SourceStateSentenceText, {
    connectionId: "practice-source-4", sentence: answer.sentence, status: answer,
  }))).window.document;
  return {
    sourceMark: sourcePage.querySelector('[data-testid="source-state-sentence"] [data-tone]'),
    syncMark: syncPage.querySelector('[data-testid="sync-state"] [data-tone]'),
  };
}

test("a running sync has the same words and the same mark tone on the source page and on the sync page", async () => {
  const { sourceMark, syncMark } = await bothPages(false);
  assert.equal(syncMark?.textContent, "Syncing now. Started 3 minutes ago.");
  assert.equal(sourceMark?.textContent, syncMark?.textContent);
  assert.equal(syncMark?.getAttribute("data-tone"), "none");
  assert.equal(sourceMark?.getAttribute("data-tone"), "none");
  assert.doesNotMatch(sourceMark?.getAttribute("class") ?? "", /text-primary|text-attention/, "nothing on the source page paints a colour over the neutral tone");
});

test("a sync waiting for DataConnect to finish saving keeps its sentence and its tone on both pages", async () => {
  const { sourceMark, syncMark } = await bothPages(true);
  assert.equal(syncMark?.textContent, WAITING_FOR_SAVE);
  assert.equal(sourceMark?.textContent, WAITING_FOR_SAVE);
  assert.equal(syncMark?.getAttribute("data-tone"), "none");
  assert.equal(sourceMark?.getAttribute("data-tone"), "none");
});
