// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { runCountSentence } from "./one-sync-model.ts";

test("a finished run states its plain count", () => {
  assert.equal(runCountSentence("finished", 7000), "Copied 7,000 records.");
  assert.equal(runCountSentence("finished", 1), "Copied 1 record.");
  assert.equal(runCountSentence("finished", 0), "Nothing to copy.");
});

test("an interrupted run never states a count it cannot vouch for", () => {
  assert.equal(runCountSentence("interrupted", 7000), "Copied at least 7,000 records.");
  assert.equal(runCountSentence("interrupted", 1), "Copied at least 1 record.");
  assert.equal(runCountSentence("interrupted", 0), null, "no count reported before the cut is not 'nothing to copy'");
  assert.equal(runCountSentence("finished", 0), "Nothing to copy.");
});
