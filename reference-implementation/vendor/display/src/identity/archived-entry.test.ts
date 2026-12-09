// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { archivedEntryLine, archivedNameDetails } from "./archived-entry.ts";
import { connectionPresentationNames, sourceConnectionDisplayName } from "./connection-display-name.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const words = { language: "en-US", now: NOW, zone: "UTC" };
const SENTENCE = "Saved from a data source that was removed.";

test("an archived entry's line says what it saved and over which days, with the year when it is not this year", () => {
  assert.equal(
    archivedEntryLine({ record_count: 1204, saved_from: "2025-03-03T10:00:00Z", saved_until: "2025-06-09T08:00:00Z" }, words),
    `${SENTENCE} 1,204 records, saved Mar 3, 2025 to Jun 9, 2025.`,
  );
  assert.equal(
    archivedEntryLine({ record_count: 1204, saved_from: "2025-06-09T01:00:00Z", saved_until: "2025-06-09T23:00:00Z" }, words),
    `${SENTENCE} 1,204 records, saved Jun 9, 2025.`,
    "one day only",
  );
  assert.equal(archivedEntryLine({ record_count: 1204, saved_from: null, saved_until: null }, words), `${SENTENCE} 1,204 records.`, "no span known");
  assert.equal(archivedEntryLine({ record_count: 1, saved_from: null, saved_until: null }, words), `${SENTENCE} 1 record.`);
  assert.equal(
    archivedEntryLine({ record_count: 3, saved_from: "2026-03-03T10:00:00Z", saved_until: "2026-06-09T08:00:00Z" }, words),
    `${SENTENCE} 3 records, saved Mar 3 to Jun 9.`,
    "this year's days carry no year",
  );
  assert.equal(
    archivedEntryLine({ record_count: 3, saved_from: "2025-12-30T10:00:00Z", saved_until: "2026-01-02T08:00:00Z" }, words),
    `${SENTENCE} 3 records, saved Dec 30, 2025 to Jan 2, 2026.`,
    "both ends read alike when one is in another year",
  );
  assert.equal(archivedEntryLine({ record_count: null, saved_from: null, saved_until: null }, words), SENTENCE, "nothing is said without a count");
  assert.equal(archivedEntryLine(null, words), SENTENCE);
});

test("same-named archived entries are told apart by their last day, then by their count, never by a made-up number", () => {
  const details = archivedNameDetails([
    { id: "a", name: "Steam", facts: { record_count: 1204, saved_from: null, saved_until: "2025-06-09T08:00:00Z" } },
    { id: "b", name: "Steam", facts: { record_count: 88, saved_from: null, saved_until: "2025-06-10T08:00:00Z" } },
    { id: "c", name: "Steam", facts: { record_count: 12, saved_from: null, saved_until: "2025-06-10T09:00:00Z" } },
    { id: "d", name: "Steam · scene-account", facts: { record_count: 5, saved_from: null, saved_until: "2025-06-10T09:00:00Z" } },
  ], words);
  assert.deepEqual(Object.fromEntries(details), {
    a: "saved until Jun 9, 2025",
    b: "saved until Jun 10, 2025 · 88 records",
    c: "saved until Jun 10, 2025 · 12 records",
  });
  // Entries that still read alike stay alike: nothing is invented to part them.
  const twins = archivedNameDetails([
    { id: "a", name: "Steam", facts: { record_count: 7, saved_from: null, saved_until: null } },
    { id: "b", name: "Steam", facts: { record_count: 7, saved_from: null, saved_until: null } },
  ], words);
  assert.deepEqual(Object.fromEntries(twins), { a: "7 records", b: "7 records" });
});

test("where an archived entry's name stands alone it carries the words that tell it apart", () => {
  const row = (id: string, detail: string | null) => ({
    archive: { name_detail: detail, record_count: 1204, saved_from: null, saved_until: null },
    connection_id: id,
    connector_display_name: "Steam",
    connector_id: "steam",
    display_name: "steam",
    source_visibility: "archived",
  });
  assert.equal(sourceConnectionDisplayName(row("a", "saved until Jun 9, 2025")), "Steam (removed) · saved until Jun 9, 2025");
  assert.equal(sourceConnectionDisplayName(row("b", null)), "Steam (removed)");
  const names = connectionPresentationNames([row("a", "saved until Jun 9, 2025"), row("b", "saved until Jun 10, 2025")]);
  assert.equal(names.get("a")?.line, "Steam (removed) · saved until Jun 9, 2025");
  assert.equal(names.get("b")?.line, "Steam (removed) · saved until Jun 10, 2025");
});
