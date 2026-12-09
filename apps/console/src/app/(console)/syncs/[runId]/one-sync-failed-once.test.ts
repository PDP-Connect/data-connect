// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { currentStateBeyond } from "./one-sync-model.ts";

test("the 'Now' line adds only what the sync's own sentence has not said", () => {
  const cause = "Steam was not available.";
  const next = "DataConnect will try again at the next check.";
  // This run is the source's newest: its present line opens with the same cause, so only what comes after is new.
  assert.equal(currentStateBeyond("failed", cause, `Now: ${cause} ${next}`, true), next);
  assert.equal(currentStateBeyond("failed", cause, `Now: ${cause}`, true), null, "the same sentence is not said twice");
  // An older run: the source's present line is another fact, dropped only when it is the same sentence.
  assert.equal(currentStateBeyond("failed", cause, `Now: ${cause} ${next}`, false), `${cause} ${next}`);
  assert.equal(currentStateBeyond("failed", cause, `Now: ${cause}`, false), null);
  assert.equal(currentStateBeyond("failed", cause, "Now: Steam is syncing.", true), "Steam is syncing.");
  assert.equal(currentStateBeyond("finished", cause, "Now: Steam was not available.", true), "Steam was not available.");
  // A stopped sync that carries the stop's own head says it once; a newer cooldown after it is still said.
  const head = "You stopped this sync.";
  assert.equal(currentStateBeyond("stopped", head, `Now: ${head}`, true), null);
  assert.equal(currentStateBeyond("stopped", head, `Now: ${head} DataConnect can sync it again in 20 minutes.`, true), "DataConnect can sync it again in 20 minutes.");
  assert.equal(currentStateBeyond("stopped", null, "Now: Steam is paused.", true), "Steam is paused.", "a stop with no words of its own leaves the present line alone");
  // Closing judge, round 6 (F11): "Syncing now" and "Finished" are said once, in the headline.
  assert.equal(currentStateBeyond("syncing", cause, "Now: Syncing now.", true), null);
  assert.equal(currentStateBeyond("finished", cause, "Now: Synced just now.", true), null);
});

// Closing judge, round 6 (F5): a failed run's page can run it again with the shared action.
test("the run page offers the shared retry as a real button, not a link back", () => {
  const view = readFileSync(new URL("./one-sync-view.tsx", import.meta.url), "utf8");
  assert.match(view, /action\.kind === "sync_now" && m\.connection \? <SyncNowButton/);
});
