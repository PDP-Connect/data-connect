// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { exploreRecordRow, exploreRecordSecondParts, exploreRecordTitle, exploreResultsLine } from "./explore-presentation.ts";

const canvas = () => readFile(fileURLToPath(new URL("./explore-canvas.tsx", import.meta.url)), "utf8");

test("round-6: a search hit keeps its kind name while matched text is secondary", () => {
  const hit = { connectionDisplayName: "Steam", displayAt: "2026-11-27T10:00:00Z", snippet: "Portal 2", stream: "owned_games" };
  assert.equal(exploreRecordTitle({ ...hit, language: "en-US", now: Date.UTC(2026, 11, 7) }), "Owned game from Nov\u00a027");
  assert.equal(exploreRecordRow(hit, Date.UTC(2026, 11, 7), 0, "en-US").title, "Owned game from Nov\u00a027");
  assert.equal(exploreRecordRow(hit, Date.UTC(2026, 11, 7), 0, "en-US").kind, "Owned games");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "owned_games", connectionDisplayName: "Steam" }), "Owned game from Steam");
});

test("the search page shows the query once in its words, with one quote style", async () => {
  const source = await canvas();
  assert.doesNotMatch(source, /See all '\{query\}'/);
  assert.doesNotMatch(source, /Search results for &lsquo;\{query\}&rsquo;/);
});

test("a matched search phrase remains whole in the secondary line of its record", () => {
  const hit = {
    connectionDisplayName: "Example games",
    displayAt: "2026-11-27T10:00:00Z",
    preview: undefined,
    recordLabel: undefined,
    snippet: "  autumn\n  puzzle adventure  ",
    stream: "owned_games",
  };
  assert.equal(exploreRecordTitle({ ...hit, language: "en-US", now: Date.UTC(2026, 11, 7) }), "Owned game from Nov\u00a027");
  assert.deepEqual(exploreRecordSecondParts(hit, { account: "Example games" }), {
    context: "Example games",
    preview: "autumn puzzle adventure",
  });
});

test("a bounded search without a reported total counts the results it actually shows", () => {
  const received = {
    completeness: "bounded_sample",
    cursor: null,
    has_more: false,
    kind: "relevance_bounded",
    ordering: "relevance",
  } as const;
  assert.equal(exploreResultsLine(received, 5, "en-US"), "5 results");
  assert.equal(exploreResultsLine(received, 1, "en-US"), "1 result");
  assert.equal(exploreResultsLine({ ...received, total: 12 }, 5, "en-US"), "Top 5 of 12 results");
});
