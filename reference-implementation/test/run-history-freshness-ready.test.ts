// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { learnRunHistoryMissing, runHistoryMissingUpTo } from "../server/stores/run-history-freshness-ready.ts";

test("the table is used for a source only once it is known which of its syncs can be missing", async () => {
  assert.equal(runHistoryMissingUpTo("a"), null);
  await assert.rejects(learnRunHistoryMissing(() => Promise.reject(new Error("busy"))), /busy/);
  assert.equal(runHistoryMissingUpTo("a"), null, "a read that failed tells nothing");
  let reads = 0;
  const read = () => {
    reads += 1;
    return Promise.resolve(new Map([["a", 41]]));
  };
  await learnRunHistoryMissing(read);
  await learnRunHistoryMissing(read);
  assert.equal(reads, 1);
  assert.equal(runHistoryMissingUpTo("a"), 41);
  assert.equal(runHistoryMissingUpTo("b"), 0, "a source without a missing sync");
});
