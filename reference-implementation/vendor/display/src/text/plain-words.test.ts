// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { countForm, countWords, formatCount, joinList, joinListWithoutSerialComma } from "./plain-words.ts";

test("counts group digits in the requested language", () => {
  assert.equal(formatCount(1204, "en-US"), "1,204");
  assert.equal(formatCount(1204, "de-DE"), "1.204");
});

test("English record words do not borrow the reader's grammatical number", () => {
  assert.equal(countWords(1, { one: "record", other: "records" }, "en-US"), "1 record");
  assert.equal(countWords(1204, { one: "record", other: "records" }, "en-US"), "1,204 records");
  const forms = { one: "record", other: "records" };
  assert.equal(countWords(1, forms, "ja-JP"), "1 record");
  assert.equal(countWords(0, forms, "fr-FR"), "0 records");
  assert.equal(countWords(1.5, forms, "fr-FR"), "1,5 records");
  assert.equal(countWords(21, forms, "ru-RU"), "21 records");
  assert.equal(countWords(1, forms, "ar-EG"), "١ record");
});

test("translated forms opt into their own grammar independently of digit locale", () => {
  assert.equal(countWords(0, { one: "enregistrement", other: "enregistrements" }, "ja-JP", "fr"), "0 enregistrement");
});

test("lists retain every item and use the requested conjunction and punctuation", () => {
  for (const [items, expected] of [[[], ""], [["a"], "a"], [["a", "b"], "a and b"], [["a", "b", "c"], "a, b, and c"]] as const) {
    assert.equal(joinList(items, "en-US"), expected);
  }
  assert.equal(joinList(["a", "b", "c"], "de-DE"), "a, b und c");
});

test("a negative count keeps the plural form, as every copy it replaces wrote it", () => {
  const forms = { one: "record", other: "records" };
  assert.equal(countWords(-1, forms, "en-US"), "-1 records");
  assert.equal(countWords(-2, forms, "en-US"), "-2 records");
});

test("an empty item in a list is dropped, never written as a gap", () => {
  assert.equal(joinList(["", "B"], "en-US"), "B");
  assert.equal(joinList(["A", "", "B"], "en-US"), "A and B");
  assert.equal(joinList(["A", "  ", "B", ""], "en-US"), "A and B");
  assert.equal(joinList(["", ""], "en-US"), "");
});

test("standalone count forms use the same grammar without inserting a number", () => {
  const english = { one: "record", other: "records" };
  for (const value of [0, 1, 1.25, 2, -1, Number.NaN]) {
    assert.equal(countForm(value, english), value === 1 ? english.one : english.other);
    assert.equal(countWords(value, english, "de-DE"), `${formatCount(value, "de-DE")} ${countForm(value, english)}`);
  }
  const french = { one: "enregistrement", other: "enregistrements" };
  assert.equal(countForm(0, french, "fr"), french.one);
  assert.equal(countForm(2, french, "fr"), french.other);
});

test("the list without a serial comma keeps the language's conjunction and drops only the last comma", () => {
  assert.equal(joinListWithoutSerialComma(["Gmail", "Slack", "Notion"], "en-US"), "Gmail, Slack and Notion");
  assert.equal(joinListWithoutSerialComma(["Gmail", "Slack"], "en-US"), "Gmail and Slack");
  assert.equal(joinListWithoutSerialComma(["Smith, Jones", "Slack", "Notion"], "en-US"), "Smith, Jones, Slack and Notion");
});
