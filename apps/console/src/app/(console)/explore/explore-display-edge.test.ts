// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { exploreCountLine, exploreRecordMoment, presentRecordRowDate } from "./explore-presentation.ts";

test("an exact empty count remains a known total, not an unknown loaded page", () => {
  assert.equal(exploreCountLine({ exactTotal: 0, pageCount: 0, language: "en-US" }), "0 records");
  assert.equal(exploreCountLine({ exactTotal: null, pageCount: 0, language: "en-US" }), "Showing the newest 0");
});

test("a record exactly seven local days old keeps its own absolute time on the page", () => {
  const now = Date.parse("2026-03-15T12:00:00Z");
  const zone = "America/Los_Angeles";
  assert.equal(exploreRecordMoment("2026-03-08T15:35:00Z", now, zone, "en-US"), "Mar\u00a08, 8:35\u00a0AM");
  assert.equal(exploreRecordMoment("2026-03-09T15:35:00Z", now, zone, "en-US"), "6 days ago");
});

test("a saved-only record row labels the saved date as such", () => {
  const at = "2026-03-08T15:35:00Z";
  const common = {
    displayAt: at, legacyEventAt: undefined, fallbackLabel: "Mar\u00a08",
    language: "en-US", now: Date.parse("2026-03-15T12:00:00Z"),
    zone: "America/Los_Angeles", showInstant: true,
  };
  assert.deepEqual(presentRecordRowDate({ ...common, placement: { at, kind: "saved" } }), {
    sortValue: at, dateTime: at, label: "saved Mar\u00a08",
  });
  assert.deepEqual(presentRecordRowDate({ ...common, placement: { at, kind: "added" } }), {
    sortValue: at, dateTime: at, label: "added Mar\u00a08",
  });
});
