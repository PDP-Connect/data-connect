// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { HistoryRuns } from "./history-runs.tsx"
import { syncDayPractice, historyPracticeSources } from "../history/practice.ts"
import { sourceAnswer } from "../lib/source-status-words.ts"
import { buildSourcesDemoSummaries } from "../sources/sources-demo-data.ts"
Object.assign(globalThis, { React })
test("round 5: current owner action leads history; recovered failures stay ordinary rows", () => {
  const history = syncDayPractice("three", 0)
  if (history.mode !== "syncs") throw Error("mode")
  const sources = historyPracticeSources()
  const summary = buildSourcesDemoSummaries("mixed")[0]!
  const answer = sourceAnswer(
    {
      ...summary,
      last_run: {
        ...summary.last_run!,
        failure_reason: "session_expired",
        status: "failed",
      },
      owner_state: { ...summary.owner_state!, resolver: "system_degraded" },
    },
    { now: new Date() }
  )
  assert.equal(answer.needsYou, true)
  sources[0]!.currentAnswer = answer
  const html = renderToStaticMarkup(
    React.createElement(HistoryRuns, { rows: history.data, sources, offset: 0 })
  )
  assert.ok(html.indexOf("Needs you") < html.indexOf('data-row="sync"'))
  assert.match(html, /href="\/sources\/practice-source-0"/)
  assert.doesNotMatch(html, /<button|pdpp-btn|Your Venmo/)
  sources[0]!.currentAnswer = { ...answer, needsYou: false }
  const recovered = renderToStaticMarkup(
    React.createElement(HistoryRuns, { rows: history.data, sources, offset: 0 })
  )
  assert.doesNotMatch(recovered, /Needs you|data-tone="attention"/)
  assert.equal((recovered.match(/data-row="sync"/g) ?? []).length, 3)
})

test("finished history sentences start with a capital", () => {
  const history = syncDayPractice("three", 0);
  if (history.mode !== "syncs") throw Error("mode");
  const row = {...history.data[0]!, outcome:"finished" as const, records:5};
  const html = renderToStaticMarkup(React.createElement(HistoryRuns, {rows:[row],sources:historyPracticeSources(),offset:0}));
  assert.match(html, /Copied 5 records/);
});

for (const [at, offset, expectedDay, expectedClock] of [
  ["2026-11-29T00:30:00Z", -480, "2026-11-28", "16:30"],
  ["2026-11-01T09:30:00Z", -420, "2026-11-01", "02:30"],
  ["2026-11-01T09:30:00Z", -480, "2026-11-01", "01:30"],
] as const) test(`history clock and destination share offset ${offset} at ${at}`, () => {
  const history = syncDayPractice("three", 0);
  if (history.mode !== "syncs") throw Error("mode");
  const row = {...history.data[0]!, id:null, at, outcome:"finished" as const};
  const html = renderToStaticMarkup(React.createElement(HistoryRuns, {rows:[row], sources:historyPracticeSources(), offset}));
  assert.ok(html.includes(expectedClock), html);
  assert.ok(html.includes(`day=${expectedDay}`), html);
});
