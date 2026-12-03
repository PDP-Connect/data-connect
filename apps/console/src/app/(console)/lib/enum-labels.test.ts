// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { enumLabel } from "./enum-labels.ts";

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
