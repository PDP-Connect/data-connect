// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { enumLabel, enumReading, enumText } from "./enum-labels.ts";

test("a known value reads as one capitalised label", () => {
  assert.equal(enumLabel("succeeded"), "Succeeded");
  assert.equal(enumLabel("automatic"), "Automatic");
  assert.equal(enumLabel(true), "Yes");
  assert.equal(enumLabel("runtime"), "DataConnect");
});

test("an unknown value has no label, so the page shows the code alone", () => {
  assert.equal(enumLabel("something_new"), null);
  assert.equal(enumLabel(""), null);
  assert.equal(enumLabel(undefined), null);
  assert.equal(enumLabel("constructor"), null);
});

test("a known value reads as its label with no code beside it", () => {
  assert.deepEqual(enumReading("succeeded"), { code: null, text: "Succeeded" });
});

test("an unknown value reads as its code alone, with no sentence about the missing name", () => {
  assert.deepEqual(enumReading(" something_new "), { code: "something_new", text: "" });
  assert.equal(enumText("succeeded"), "Succeeded");
});

test("no value reads as not recorded", () => {
  assert.deepEqual(enumReading(undefined), { code: null, text: "Not recorded" });
  assert.deepEqual(enumReading(""), { code: null, text: "Not recorded" });
});

test("enumText names a value or returns null: it never returns a code", () => {
  for (const value of [" something_new ", "constructor", "x".repeat(40), "0", "Succeeded "]) {
    const name = enumText(value);
    assert.ok(name === null || name === enumLabel(value), `${JSON.stringify(value)} gave ${name}`);
  }
  assert.equal(enumText(" something_new "), null);
  assert.equal(enumText("succeeded"), "Succeeded");
  assert.equal(enumText(undefined), "Not recorded");
});
