// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { recordFieldEntries } from "./record-fields.ts";
test("record fields follow schema order with naming fields first and no empty fields or identifiers", () => {
  assert.deepEqual(recordFieldEntries({ id: "private", blank: "", missing: null, tags: [], title: "Portal", playtime: 0, enabled: false, note: "Two\nlines" }, [{ name: "title", role: "primary-title" }], { note: {}, playtime: {}, title: {}, enabled: {} }), [["title", "Portal"], ["note", "Two\nlines"], ["playtime", 0], ["enabled", false]]);
});


test("the field that repeats the record name is omitted", () => {
  assert.deepEqual(recordFieldEntries({ name: "Portal 1", playtime_forever: 60 }, [], undefined, "Portal 1"), [["playtime_forever", 60]]);
});

test("declared dates and event times use the record's human time, not raw ISO", async () => {
  const { recordDateText } = await import("./record-fields.ts");
  const value = "2026-11-28T12:00:00Z";
  const now = Date.parse("2026-11-28T13:00:00Z");
  assert.equal(recordDateText(value, {format: "date-time"}, undefined, now), "1 hour ago");
  assert.equal(recordDateText(value, undefined, "event-time", now), "1 hour ago");
  assert.equal(recordDateText(value, {}, undefined, now), null);
  assert.equal(recordDateText("broken", {format: "date-time"}, undefined, now), null);
});
