// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { enumLabel, enumReading, UNKNOWN_VALUE_SENTENCE } from "./enum-labels.ts";

test("a known value reads as one capitalised label", () => {
  assert.equal(enumLabel("succeeded"), "Succeeded");
  assert.equal(enumLabel("automatic"), "Automatic");
  assert.equal(enumLabel(true), "Yes");
  assert.equal(enumLabel("runtime"), "DataConnect");
});

test("an unknown value has no label", () => {
  assert.equal(enumLabel("something_new"), null);
  assert.equal(enumLabel(""), null);
  assert.equal(enumLabel(undefined), null);
  assert.equal(enumLabel("constructor"), null);
});

test("an unknown value reads as the shared sentence with the value as a separate code", () => {
  assert.deepEqual(enumReading("something_new"), { code: "something_new", text: UNKNOWN_VALUE_SENTENCE });
  assert.deepEqual(enumReading("  padded "), { code: "padded", text: UNKNOWN_VALUE_SENTENCE });
});

test("a known value reads as its label with no code, and a missing value reads as not recorded", () => {
  assert.deepEqual(enumReading("failed"), { code: null, text: "Failed" });
  assert.deepEqual(enumReading(undefined), { code: null, text: "Not recorded" });
  assert.deepEqual(enumReading(""), { code: null, text: "Not recorded" });
});
