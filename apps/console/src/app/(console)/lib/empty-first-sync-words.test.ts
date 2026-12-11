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
  assert.match(words, /firstSyncWords\.noneConfirmed\(name\)/);
  const { EMPTY_FIRST_SYNC_CHECK } = syncCause;
  assert.match(firstSyncWords.empty("Steam"), /^DataConnect checked Steam and found no records\./);
  assert.equal(firstSyncWords.nothingCopied("Steam"), "Nothing was copied from Steam.");
  assert.doesNotMatch(`${firstSyncWords.unverifiedZero} ${firstSyncWords.unverifiedNoCount}`, /Trying again|syncs once more/);
  assert.match(firstSyncWords.unverifiedZero, /something went wrong\.$/);
  assert.equal(firstSyncWords.noneConfirmed("Steam"), "DataConnect couldn’t confirm that any Steam records were saved.");
  assert.match(EMPTY_FIRST_SYNC_CHECK, /^Check /);
});

test("the caveat about an unmeasured copy says whether the person has anything to do", () => {
  assert.match(UNMEASURED_CAVEAT, /can’t yet tell whether it got everything\. Nothing for you to do\.$/);
});
