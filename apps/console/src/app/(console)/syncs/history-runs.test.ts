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
test("a failed run that needs you is listed once, in its day, with its action; there is no Needs you group", () => {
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
  const document = new JSDOM(html).window.document
  assert.doesNotMatch(html, /Needs you/)
  assert.equal(document.querySelectorAll('[data-row="sync"]').length, history.data.length, "each run is one row")
  const steps = [...document.querySelectorAll('a[href="/data-sources/practice-source-0"]')]
  assert.equal(steps.length, 1, "the source's step is offered once")
  assert.match(steps[0]!.textContent ?? "", /^Open Amazon to sign in again$/)
  assert.ok(steps[0]!.classList.contains("pdpp-btn"), "the step is a pressable navigation control")
  assert.equal(steps[0]!.parentElement?.closest("a"), null, "not nested inside the run row's own link")
  assert.ok(![...document.querySelectorAll('[data-tone="attention"]')].some((mark) => mark.textContent?.includes(steps[0]!.textContent ?? "")), "the step is not duplicated inside the warning")
  assert.doesNotMatch(html, /<button|pdpp-btn--filled|Your Venmo/)
  sources[0]!.lastRunId = "a-newer-run"
  const older = renderToStaticMarkup(
    React.createElement(HistoryRuns, { language: "en-US", rows: history.data, sources, offset: 0 })
  )
  assert.doesNotMatch(older, /href="\/data-sources\/practice-source-0"/, "only the source's newest run carries its step")
  sources[0]!.lastRunId = undefined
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

// Under its day heading a row ends with the time alone, not the date again.
for (const [at, offset, expectedDay, expectedWords] of [
  ["2026-11-29T00:30:00Z", -480, "2026-11-28", "4:30\u00a0PM"],
  ["2026-11-01T09:30:00Z", -420, "2026-11-01", "2:30\u00a0AM"],
  ["2026-11-01T09:30:00Z", -480, "2026-11-01", "1:30\u00a0AM"],
] as const) test(`history date and destination share offset ${offset} at ${at}`, () => {
  const history = syncDayPractice("three", 0);
  if (history.mode !== "syncs") throw Error("mode");
  const row = {...history.data[0]!, id:null, at, outcome:"finished" as const};
  const html = renderToStaticMarkup(React.createElement(HistoryRuns, { language: "en-US",rows:[row], sources:historyPracticeSources(), offset, now: Date.parse("2026-12-07T12:00:00Z")}));
  assert.ok(html.includes(`>${expectedWords}<`), html);
  assert.ok(html.includes(`day=${expectedDay}`), html);
});

for (const [zone, now, at, offset, day, heading, words, records] of [
  ["America/Los_Angeles", "2026-03-08T08:05:00Z", "2026-03-08T07:55:00Z", -480, "2026-03-07", "Yesterday", "11:55\u00a0PM", 5],
  ["America/Los_Angeles", "2026-03-08T08:05:00Z", "2026-03-08T08:15:00Z", -480, "2026-03-08", "Today", "12:15\u00a0AM", 0],
  ["America/New_York", "2026-03-08T16:00:00Z", "2026-03-08T04:30:00Z", -240, "2026-03-07", "Yesterday", "11:30\u00a0PM", 0],
  ["America/Los_Angeles", "2026-11-01T16:00:00Z", "2026-11-01T07:30:00Z", -480, "2026-11-01", "Today", "12:30\u00a0AM", 0],
] as const) test(`a sync at ${at} belongs under ${heading} in ${zone}`, () => {
  const history = syncDayPractice("three", 0)
  if (history.mode !== "syncs") throw Error("mode")
  const props = {
    language: "en-US", rows: [{ ...history.data[0]!, id: null, at, outcome: "finished" as const, records }],
    sources: historyPracticeSources(), offset, zone, now: Date.parse(now),
  }
  const html = renderToStaticMarkup(React.createElement(HistoryRuns, props))
  assert.match(html, new RegExp(`>${heading}<`))
  assert.ok(html.includes(`day=${day}`), html)
  assert.ok(html.includes(`>${words}<`), html)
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
