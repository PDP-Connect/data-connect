// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { NEEDS_YOU, needsYouOf, recordsKept } from "./standing-words.ts";

test("settings and lock-screen titles retain their established wording", () => {
  assert.equal(NEEDS_YOU, "Needs you");
  assert.equal(needsYouOf("Example"), "Example needs you");
});

test("the standalone promise and its itemized version keep identical approved wording", () => {
  assert.equal(recordsKept("en-US"), "Your records are kept.");
  assert.equal(recordsKept("en-US", []), "Your records are kept.");
  assert.equal(recordsKept("en-US", ["records", "schedule", "sign-in"]), "Your records, schedule, and sign-in are kept.");
});

test("the promise agrees with a single kept thing", () => {
  assert.equal(recordsKept("en-US", ["schedule"]), "Your schedule is kept.");
  assert.equal(recordsKept("en-US", ["sign-in"]), "Your sign-in is kept.");
  assert.equal(recordsKept("en-US", ["records"]), "Your records are kept.");
  assert.equal(recordsKept("en-US", ["schedule", "sign-in"]), "Your schedule and sign-in are kept.");
  // Ruling 3 uses the reader's list language even while the sentence is English.
  assert.equal(recordsKept("de-DE", ["records", "schedule", "sign-in"]), "Your records, schedule und sign-in are kept.");
});
