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
  assert.ok(html.includes('href="/explore?connection=scene-steam"'));
  assert.ok(html.includes("2 new records"));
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

test("Home shows one row per source per day and never titles it with a record kind", () => {
  const html = renderToStaticMarkup(React.createElement(NewRecords, {
    entries: [
      entry("first", "2026-11-29T12:00:00Z"),
      entry("second", "2026-11-29T11:00:00Z"),
      { ...entry("single", "2026-11-29T10:00:00Z"), connectionId: "library", connectionDisplayName: "Library", preview: { title: "On the shelf", kind: "generic" } },
    ],
    failed: false, now: Date.parse("2026-11-29T13:00:00Z"), timezoneOffset: 0,
  }));
  assert.ok(html.includes(">Steam<"));
  assert.ok(html.includes("2 new records"));
  assert.ok(html.includes(">Library<"));
  assert.ok(html.includes("On the shelf"));
  assert.ok(!html.toLowerCase().includes(">owned games<"));
});

test("a partial read caps recent source days and labels counts as lower bounds", () => {
  const entries = Array.from({ length: 6 }, (_, index) => ({
    ...entry(`record-${index}`, "2026-11-29T12:00:00Z"),
    connectionId: `source-${index}`, connectionDisplayName: `Library ${index}`,
  }));
  const html = renderToStaticMarkup(React.createElement(NewRecords, {
    entries, hasMore: true, failed: false, now: Date.parse("2026-11-29T13:00:00Z"), timezoneOffset: 0,
  }));
  assert.equal(html.split("At least 1 new record").length - 1, 5);
  assert.ok(!html.includes("Library 5"));
});
