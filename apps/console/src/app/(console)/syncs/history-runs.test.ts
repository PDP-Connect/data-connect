// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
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
    React.createElement(HistoryRuns, { language: "en-US", rows: history.data, sources, offset: 0 })
  )
  assert.ok(html.indexOf("Needs you") < html.indexOf('data-row="sync"'))
  assert.match(html, /href="\/data-sources\/practice-source-0"/)
  assert.doesNotMatch(html, /<button|Your Venmo/)
  // The owner's step is a pressable button to the same data source page, beside the row's words, not words inside a link.
  const page = new JSDOM(html).window.document
  const label = answer.action?.label
  assert.ok(label, "the answer names a step")
  const buttons = [...page.querySelectorAll("a.pdpp-btn")]
  assert.equal(buttons.length, 1)
  assert.equal(buttons[0]!.textContent, label)
  assert.equal(buttons[0]!.getAttribute("href"), "/data-sources/practice-source-0")
  assert.equal(buttons[0]!.parentElement?.closest("a"), null, "not nested inside the row's own link")
  assert.ok(![...page.querySelectorAll('[data-tone="attention"]')].some((mark) => mark.textContent?.includes(label)), "the step is no longer plain words in the warning line")
  sources[0]!.currentAnswer = { ...answer, needsYou: false }
  const recovered = renderToStaticMarkup(
    React.createElement(HistoryRuns, { language: "en-US", rows: history.data, sources, offset: 0 })
  )
  assert.doesNotMatch(recovered, /Needs you|data-tone="attention"/)
  assert.equal((recovered.match(/data-row="sync"/g) ?? []).length, 3)
})

test("finished history sentences start with a capital", () => {
  const history = syncDayPractice("three", 0);
  if (history.mode !== "syncs") throw Error("mode");
  const row = {...history.data[0]!, outcome:"finished" as const, records:5};
  const html = renderToStaticMarkup(React.createElement(HistoryRuns, { language: "en-US",rows:[row],sources:historyPracticeSources(),offset:0}));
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
  const html = renderToStaticMarkup(React.createElement(HistoryRuns, { language: "en-US",rows:[row], sources:historyPracticeSources(), offset}));
  assert.ok(html.includes(expectedClock), html);
  assert.ok(html.includes(`day=${expectedDay}`), html);
});

for (const [zone, now, at, offset, day, heading, clock] of [
  ["America/New_York", "2026-03-08T16:00:00Z", "2026-03-08T04:30:00Z", -240, "2026-03-07", "Yesterday", "23:30"],
  ["America/Los_Angeles", "2026-11-01T16:00:00Z", "2026-11-01T07:30:00Z", -480, "2026-11-01", "Today", "00:30"],
] as const) test(`a sync at ${at} belongs under ${heading} in ${zone}`, (t) => {
  t.mock.method(Date, "now", () => Date.parse(now))
  const history = syncDayPractice("three", 0)
  if (history.mode !== "syncs") throw Error("mode")
  const props = {
    language: "en-US", rows: [{ ...history.data[0]!, id: null, at, outcome: "finished" as const }],
    sources: historyPracticeSources(), offset, zone,
  }
  const html = renderToStaticMarkup(React.createElement(HistoryRuns, props))
  assert.match(html, new RegExp(`>${heading}<`))
  assert.ok(html.includes(`day=${day}`), html)
  assert.ok(html.includes(`>${clock}<`), html)
})

test("the daily fold opens the source's separate syncs and identifies a partial count", () => {
  const history = syncDayPractice("three", 0)
  if (history.mode !== "syncs") throw Error("mode")
  const [failed, copied, quiet, notStarted] = [
    ...history.data,
    { ...history.data[0]!, history_id: "4", id: null, outcome: "could_not_start" as const },
  ]
  assert.ok(failed && copied && quiet && notStarted)
  const day = "2026-11-29"
  const rows = [failed, copied, { ...quiet, records: 0 }, notStarted].map(row => ({
    ...row,
    at: `${day}T08:00:00Z`,
  }))
  const html = renderToStaticMarkup(React.createElement(HistoryRuns, { language: "en-US",
    rows,
    sources: historyPracticeSources(),
    offset: 0,
    demo: "mixed",
    more: [{ day, connection_id: quiet.connection_id }],
  }))
  const { window } = new JSDOM(html)
  try {
    const summaries = window.document.querySelectorAll("a[data-row=sync-summary]")
    assert.equal(summaries.length, 1)
    const summary = summaries[0]!
    assert.equal(
      summary.querySelector(".rr-g-row__second")?.textContent,
      "Checked once · Nothing to copy · 1 could not start · Latest syncs only"
    )
    const url = new URL(summary.getAttribute("href")!, "https://console.example")
    assert.equal(url.pathname, "/sync-history/day")
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      day, connection_id: quiet.connection_id, demo: "history-day", fixture: "mixed",
    })
    assert.equal(window.document.querySelectorAll('a[data-row="sync"]').length, 2)
  } finally {
    window.close()
  }
})
