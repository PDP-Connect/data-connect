// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/performance/useTopLevelRegex: Keep copy assertions beside the states they exercise.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as syncCause from "./sync-cause.ts";
import { firstSyncWords, UNMEASURED_CAVEAT } from "./source-status-words.ts";

// Round 7 (F27, F35).
test("the result distinguishes verified empty from unverified list evidence", () => {
  const words = readFileSync(fileURLToPath(new URL("./source-status-words.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(words, /First sync found no records/);
  assert.doesNotMatch(words, /nothing came back/);
  const { EMPTY_FIRST_SYNC_CHECK } = syncCause;
  assert.equal(firstSyncWords.empty("Steam"), "No records found in Steam.");
  assert.match(firstSyncWords.unverified, /couldn’t verify/);
  assert.match(EMPTY_FIRST_SYNC_CHECK, /^Check /);
});

test("the caveat about an unmeasured copy says whether the person has anything to do", () => {
  assert.match(UNMEASURED_CAVEAT, /can't yet tell whether it got everything\. Nothing for you to do\.$/);
});
