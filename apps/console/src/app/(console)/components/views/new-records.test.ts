// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { NewRecords } from "./new-records.tsx";
Object.assign(globalThis, { React });

const entry = (recordId: string, at: string): ExplorerFeedEntry => ({
  connectorId: "steam", connectionId: "scene-steam", connectionDisplayName: "Steam", stream: "owned_games", recordId,
  displayAt: at, emittedAt: at, displayIsSemantic: true, feedRole: "row",
});

test("Home sends its newest record rows and day headings in the first document", () => {
  const html = renderToStaticMarkup(React.createElement(NewRecords, {
    entries: [entry("first", "2026-11-29T12:00:00Z"), entry("second", "2026-11-29T11:00:00Z")],
    failed: false, now: Date.parse("2026-11-29T13:00:00Z"), timezoneOffset: 0,
  }));
  assert.match(html, /href="\/sources\/scene-steam\/owned_games\/first"/);
  assert.match(html, /href="\/sources\/scene-steam\/owned_games\/second"/);
  assert.equal((html.match(/rr-g-record-day/g) ?? []).length, 1);
  assert.match(html, />Today</);
  assert.doesNotMatch(html, /Loading your newest records/);
});

test("the first document groups newest records by the viewer's day near midnight", () => {
  const html = renderToStaticMarkup(React.createElement(NewRecords, {
    entries: [entry("first", "2026-11-29T23:30:00Z"), entry("second", "2026-11-29T21:30:00Z")],
    failed: false, now: Date.parse("2026-11-30T00:00:00Z"), timezoneOffset: -120,
  }));
  assert.equal((html.match(/rr-g-record-day/g) ?? []).length, 2);
  assert.match(html, />Today</);
  assert.match(html, />Yesterday</);
});

test("a long timeline source label keeps its full text available", () => {
  const label = "Archive for weekly purchases and games across family accounts. ".repeat(3);
  const html = renderToStaticMarkup(React.createElement(NewRecords, {
    entries: [{ ...entry("first", "2026-11-29T12:00:00Z"), connectionDisplayName: label }],
    failed: false, now: Date.parse("2026-11-29T13:00:00Z"), timezoneOffset: 0,
  }));
  assert.ok(html.includes(`title="${label}"`), "the full source label remains reachable after truncation");
});
