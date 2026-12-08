// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import React, { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import test from "node:test"
import { homeRecordRows, NewRecords } from "../components/views/new-records.tsx"
import type { TodayKindChoices } from "../lib/today-choices.ts"

Object.assign(globalThis, { React });

test("Today hides a selected connection and kind, and restores it when enabled", () => {
  const entries = [
    { connectionId: "one", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T12:00:00Z", object: "timeline_record", recordId: "a", preview: {}, source: "mail" },
    { connectionId: "two", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T11:00:00Z", object: "timeline_record", recordId: "b", preview: {}, source: "mail" },
  ] as never[]
  const hidden = [{ connectionId: "one", stream: "messages" }]
  assert.deepEqual(homeRecordRows(entries, 0, hidden).map(({ entry }) => entry.connectionId), ["two"])
  assert.equal(homeRecordRows(entries, 0, []).length, 2)
})

test("Today keeps the existing empty messages when nothing qualifies or no records exist", () => {
  const entry = { connectionId: "one", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T12:00:00Z", object: "timeline_record", recordId: "a", preview: {}, source: "mail" } as never
  const render = (entries: never[], hiddenKinds: { connectionId: string; stream: string }[]) => renderToStaticMarkup(createElement(NewRecords, { language: "en-US", entries, failed: false, hiddenKinds, now: Date.parse("2026-11-28T12:00:00Z"), timezoneOffset: 0 }))
  assert.match(render([], []), /Your newest records will appear here\./)
  assert.match(render([entry], [{ connectionId: "one", stream: "messages" }]), /Nothing new to show today\./)
})

const HOME_HREFS = {
  addSource: "/sources/add",
  approval: (id: string) => `/apps/approvals/${id}`,
  connect: "/connect",
  deployment: "/deployment",
  deploymentTokens: "/deployment/tokens",
  grant: (id: string) => `/apps/${id}`,
  grants: "/apps",
  source: (id: string) => `/sources/${id}`,
  sources: "/sources",
} as never;

async function renderToday(choices: TodayKindChoices, entries: never[]) {
  const { buildHomeViewModel } = await import("../components/views/standing-view-model.ts");
  const { buildDemoInputs } = await import("../components/views/standing-demo-data.ts");
  const { StandingOverview } = await import("../components/views/standing-overview.tsx");
  const { todayHomeInputs } = await import("../lib/today-choices.ts");
  const data = buildHomeViewModel({ ...{ ...buildDemoInputs("calm", HOME_HREFS), offset: 0 }, language: "en-US" });
  const today = todayHomeInputs(choices);
  const html = renderToStaticMarkup(createElement(StandingOverview, { language: "en-US",
    data, records: entries, recordsFailed: false, now: Date.parse("2026-11-28T12:00:00Z"), timezoneOffset: 0, ...today,
  }));
  return html.replaceAll("&#x27;", "'");
}

const UNAVAILABLE_LINE = "Couldn't load your Today choices.";
const hiddenEntry = { connectionId: "one", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T12:00:00Z", object: "timeline_record", recordId: "hidden-mail", preview: { title: "Hidden mail kind" }, source: "mail" } as never;
const shownEntry = { connectionId: "two", connectorId: "bank", stream: "transactions", displayAt: "2026-11-28T11:00:00Z", object: "timeline_record", recordId: "shown-bank", preview: { title: "Shown bank kind" }, source: "bank" } as never;

test("Today leaves the preview out and shows the one-line notice when the choices read fails", async () => {
  const html = await renderToday({ state: "unavailable" }, [hiddenEntry, shownEntry]);
  assert.ok(html.includes(UNAVAILABLE_LINE));
  assert.equal(html.split(UNAVAILABLE_LINE).length - 1, 1);
  // Hiding wins over showing: until the choices are known no kind appears, so a hidden one cannot.
  assert.ok(!html.includes("Hidden mail kind"), "a kind the person hid must not show when the choices cannot be read");
  assert.ok(!html.includes("Shown bank kind"));
  assert.ok(!html.includes("New in your data"));
  assert.doesNotMatch(html, /Could not|\(\d{3}\)|HTTP|Today preferences/);
});

test("Today hides the saved kind and shows no notice when the choices read succeeds", async () => {
  const html = await renderToday({ state: "ready", hidden: [{ connectionId: "one", stream: "messages" }] }, [hiddenEntry, shownEntry]);
  assert.ok(!html.includes(UNAVAILABLE_LINE));
  assert.ok(!html.includes("Hidden mail kind"));
  assert.ok(html.includes("Shown bank kind"));
});
