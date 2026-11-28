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
