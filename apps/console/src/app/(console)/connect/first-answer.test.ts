// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { assistantNeedsAddress, assistants, selectedAssistant } from "./assistants.ts";
import { firstQuestions, questionsForKinds } from "./questions.ts";
import { needsHomeSetup } from "../components/views/setup-state.ts";
test("Home selects setup only for a person with no data source, whatever their apps", () => {
  assert.equal(needsHomeSetup({ noSources: true, known: true }), true);
  assert.equal(needsHomeSetup({ noSources: false, known: true }), false);
  assert.equal(needsHomeSetup({ noSources: true, known: false }), false);
  assert.equal(needsHomeSetup({ noSources: false, known: false }), false);
});
test("questions never offer a kind the person does not hold", () => {
  assert.deepEqual(questionsForKinds([]), []);
  for (const row of firstQuestions) assert.deepEqual(questionsForKinds([row.kind]), [row]);
  assert.ok(questionsForKinds(firstQuestions.map((row) => row.kind)).length <= 3);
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
      assert.equal(assistantNeedsAddress(app.id, origin), app.id !== "claude-code" && app.id !== "other");
    assert.equal(assistantNeedsAddress(app.id, "bad"), true);
  }
});

test("every starter question names a record kind shipped by the connectors", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const root = new URL("../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/", import.meta.url);
  const kinds = new Set(readdirSync(root).flatMap(name => {
    const manifest = JSON.parse(readFileSync(new URL(`${name}/manifest.json`, root), "utf8"));
    return (manifest.streams ?? []).map((stream: {name: string}) => stream.name);
  }));
  for (const row of firstQuestions) assert.ok(kinds.has(row.kind), row.kind);
});
