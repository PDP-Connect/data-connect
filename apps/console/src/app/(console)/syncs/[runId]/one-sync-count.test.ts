// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { oneSyncPractice, runCountSentence, storedSourceKindSentence } from "./one-sync-model.ts";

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

test("a syncing run states the source's stored total as the sum of every kind, in the page's language", () => {
  const run = oneSyncPractice("syncing");
  run.currentSource = { id: "fixture-source", connector: "northwind", name: "Northwind", currentKinds: {
    messages: { count: 3, storedCount: 12_400, line: "12,400 records", missing: false },
    threads: { count: 3, storedCount: 500, line: "500 records", missing: false },
  } };
  assert.equal(storedSourceKindSentence(run, "en-US"), "12,900 records in Northwind.");
  assert.equal(storedSourceKindSentence(run, "de-DE"), "12.900 records in Northwind.");
  assert.equal(storedSourceKindSentence({ ...run, outcome: "finished" }, "en-US"), null);
});

test("no total is stated while any kind's stored count is unknown, but a measured empty kind counts as zero", () => {
  const run = oneSyncPractice("syncing");
  assert.equal(storedSourceKindSentence(run, "en-US"), null);
  const kind = { count: 12_400, line: "12,400 records", missing: false };
  // The largest kind is known, another is not: summing the known ones would understate the source.
  run.currentSource = { id: "fixture-source", connector: "northwind", name: "Northwind", currentKinds: {
    messages: { ...kind, storedCount: 12_400 }, attachments: { ...kind, storedCount: null }, threads: { ...kind },
  } };
  assert.equal(storedSourceKindSentence(run, "en-US"), null);
  run.currentSource = { id: "fixture-source", connector: "northwind", name: "Northwind", currentKinds: { messages: { ...kind } } };
  assert.equal(storedSourceKindSentence(run, "en-US"), null, "a copy receipt alone is not a stored count");
  run.currentSource = { id: "fixture-source", connector: "northwind", name: "Northwind", currentKinds: {
    messages: { ...kind, storedCount: 0 }, threads: { ...kind, storedCount: 0 },
  } };
  assert.equal(storedSourceKindSentence(run, "en-US"), "0 records in Northwind.");
  run.currentSource = { id: "fixture-source", connector: "northwind", name: "Northwind", currentKinds: { messages: { ...kind, storedCount: 1 } } };
  assert.equal(storedSourceKindSentence(run, "en-US"), "1 record in Northwind.");
});
