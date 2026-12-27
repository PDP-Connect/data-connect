// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { durationWords, oneSyncSections, oneSyncSentence, runCountPhrase, type OneSyncModel } from "./one-sync-model.ts";

const plainFinished = {
  outcome: "finished" as const,
  trigger: "scheduled",
  viewerIsRunOwner: false,
  finishedWithGaps: false,
  cause: { sentence: "", known: false, stopHead: null },
  waiting: null,
  startedAgo: null,
  genericStop: "",
};

test("the completed-run sentence states both the hours and remaining minutes", () => {
  const took = durationWords("2026-12-01T10:00:00Z", "2026-12-01T11:23:00Z");
  // These are the production presentation helpers OneSyncView uses for its headline.
  assert.equal(oneSyncSentence({ ...plainFinished, took }),
    "DataConnect started this sync on schedule. It finished. It took 1 hour 23 minutes.");
});

test("the copied-kind display adds repeated tallies before writing the row count", () => {
  const model: OneSyncModel = {
    id: "invented-run", name: "Invented source", connector: "fixture",
    connection: null, at: null, started: null, completed: null,
    outcome: "finished", trigger: "scheduled", total: 8,
    kinds: [{ kind: "messages", count: 3 }, { kind: "attachments", count: 1 }, { kind: "messages", count: 4 }],
    kindNames: { messages: "Messages", attachments: "Attachments" },
    cause: null, rawError: null, missing: [], retryHref: null, assistance: null,
  };
  // OneSyncView renders one "What it copied" row per brought item using these same words.
  const { brought } = oneSyncSections(model);
  assert.deepEqual(brought.map(row => [row.name, runCountPhrase(model.outcome, row.count)]), [
    ["Messages", "copied 7 records"],
    ["Attachments", "copied 1 record"],
  ]);
});
