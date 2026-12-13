// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { RecordRow, RecordRunRow } from "../record-row.tsx";
import { NewRecords } from "./new-records.tsx";

Object.assign(globalThis, { React });

const instant = "2026-11-30T19:42:00Z";
const now = Date.parse("2026-11-30T21:00:00Z");
const zone = "America/Chicago";
const entry: ExplorerFeedEntry = {
  connectorId: "steam", connectionId: "scene-steam", connectionDisplayName: "Steam", stream: "owned_games",
  recordId: "event-1", displayAt: instant, emittedAt: instant, displayIsSemantic: true, feedRole: "row",
  preview: { title: "A named record", kind: "generic", eventAt: instant },
};

test("Home and the Explore feed write only the same local clock under day headings", () => {
  for (const [language, expected] of [["en-US", "1:42\u00a0PM"], ["en-GB", "13:42"]] as const) {
    const home = renderToStaticMarkup(React.createElement(NewRecords, {
      entries: [entry], failed: false, language, now, timezoneOffset: 360, timeZone: zone,
    }));
    const explore = renderToStaticMarkup(React.createElement(RecordRow, {
      entry, language, now, zone, underDayHeading: true,
    }));
    assert.match(home, />Today</);
    for (const html of [home, explore]) {
      assert.ok(html.includes(`>${expected}<`), `${language} should render ${expected}`);
      assert.doesNotMatch(html, /Nov(?:ember)?[\s\u00a0]+30|30[\s\u00a0]+Nov(?:ember)?/);
    }
  }
});

test("a grouped date-only record has no clock, and an ungrouped record retains its declared date", () => {
  const grouped = renderToStaticMarkup(React.createElement(RecordRow, {
    entry: { ...entry, displayAt: "2026-11-30" }, language: "en-US", now, zone, underDayHeading: true,
  }));
  assert.doesNotMatch(grouped, /Nov[\s\u00a0]+30|\d:\d{2}/);
  const ungrouped = renderToStaticMarkup(React.createElement(RecordRow, { entry, language: "en-US", now, zone }));
  assert.match(ungrouped, /Nov\u00a030, 1:42\u00a0PM/);
});

test("disclosure rows under a heading use the same clock, not a second date", () => {
  const html = renderToStaticMarkup(React.createElement(RecordRunRow, {
    at: instant, connectorId: entry.connectorId, label: "Two records", language: "en-GB", now,
    source: "Steam", zone, underDayHeading: true, children: null,
  }));
  assert.match(html, />13:42</);
  assert.doesNotMatch(html, /30[\s\u00a0]+Nov/);
});
