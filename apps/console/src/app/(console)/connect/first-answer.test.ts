// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { assistantNeedsAddress, assistants, selectedAssistant } from "./assistants.ts";
import { connectQuestions } from "./questions.ts";
import { streamDisplayLabel } from "../../../../../../reference-implementation/vendor/display/src/identity/stream-display.ts";
import { needsHomeSetup } from "../components/views/setup-state.ts";
test("Home selects setup only for a person with no data source, whatever their apps", () => {
  assert.equal(needsHomeSetup({ noSources: true, known: true }), true);
  assert.equal(needsHomeSetup({ noSources: false, known: true }), false);
  assert.equal(needsHomeSetup({ noSources: true, known: false }), false);
  assert.equal(needsHomeSetup({ noSources: false, known: false }), false);
});
test("the person's voice preserves authored plural, singular and mass-noun labels", () => {
  for (const label of ["saved tracks", "Amazon account", "Netflix viewing history"]) {
    const personLabel = streamDisplayLabel("key", { name: "key", display: { label: `Your ${label}` } }, "person");
    assert.equal(personLabel, label);
    assert.deepEqual(connectQuestions([{ connectionId: "source", label: personLabel, newest: 1, eventLastWeek: false }]), [
      `What’s new in my ${label}?`,
    ]);
  }
  assert.equal(streamDisplayLabel("liked", { name: "liked", display: { label: "Recently played contexts" } }, "person"), undefined);
  assert.equal(streamDisplayLabel("Your internal name", undefined, "person"), undefined);
});

test("questions use the freshest kind per source and only one dated summary", () => {
  const sources = [
    { connectionId: "uber", label: "Uber trips", newest: 3, eventLastWeek: true },
    { connectionId: "chase", label: "Chase transactions", newest: 4, eventLastWeek: true },
    { connectionId: "venmo", label: "Venmo friends", newest: 8, eventLastWeek: false },
    { connectionId: "venmo", label: "Venmo transactions", newest: 9, eventLastWeek: true },
    { connectionId: "other", label: "older data", newest: 1, eventLastWeek: false },
  ];
  assert.deepEqual(connectQuestions(sources), [
    "Summarize my Venmo transactions from last week.",
    "What’s new in my Chase transactions?",
    "What’s new in my Uber trips?",
  ]);
  assert.deepEqual(connectQuestions([sources[2]!]), ["What’s new in my Venmo friends?"]);
  assert.deepEqual(connectQuestions([]), []);
});

test("each assistant's URL selects it; unknown and absent select the chooser", () => {
  for (const app of assistants)
    assert.equal(selectedAssistant(new URL(`https://example.com/connect?app=${app.id}`).searchParams.get("app")!), app);
  assert.equal(selectedAssistant(), undefined);
  assert.equal(selectedAssistant("invalid"), undefined);
});
test("each assistant respects all four address states", () => {
  for (const app of assistants) {
    assert.equal(assistantNeedsAddress(app.id, "https://data.example.com"), false);
    for (const origin of ["http://localhost:18700", "http://192.168.2.3:18700"])
      assert.equal(assistantNeedsAddress(app.id, origin), app.id !== "claude-code" && app.id !== "claude-desktop" && app.id !== "codex" && app.id !== "other");
    assert.equal(assistantNeedsAddress(app.id, "bad"), true);
  }
});
