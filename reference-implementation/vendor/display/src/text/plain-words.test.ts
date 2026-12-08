// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { countWords, formatCount, joinList } from "./plain-words.ts";

test("counts group digits in the requested language", () => {
  assert.equal(formatCount(1204, "en-US"), "1,204");
  assert.equal(formatCount(1204, "de-DE"), "1.204");
});

test("record wording uses the requested plural rule even for zero", () => {
  assert.equal(countWords(1, { one: "record", other: "records" }, "en-US"), "1 record");
  assert.equal(countWords(1204, { one: "record", other: "records" }, "en-US"), "1,204 records");
  assert.equal(countWords(0, { one: "enregistrement", other: "enregistrements" }, "fr-FR"), "0 enregistrement");
});

test("lists retain every item and use the requested conjunction and punctuation", () => {
  for (const [items, expected] of [[[], ""], [["a"], "a"], [["a", "b"], "a and b"], [["a", "b", "c"], "a, b, and c"]] as const) {
    assert.equal(joinList(items, "en-US"), expected);
  }
  assert.equal(joinList(["a", "b", "c"], "de-DE"), "a, b und c");
});
