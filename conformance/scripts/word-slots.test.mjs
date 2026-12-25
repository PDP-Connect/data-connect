// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wordSlots } from "./word-slots.mjs";

const run = (status, read, captured) => {
  const dir = mkdtempSync(join(tmpdir(), "word-slots-"));
  try {
    writeFileSync(join(dir, "a.json"), JSON.stringify({ _slot: { status }, requirementIds: ["a"], statement: "s", readings: read }));
    const readings = captured.map((sha256) => ({ sha256, kind: "review", text: `words ${sha256}`, asks: "?" }));
    return wordSlots(dir)({ required: [{ requirement: { id: "a" }, outcome: "not-run", readings }], should: [], may: [] });
  } finally {
    rmSync(dir, { recursive: true });
  }
};

test("a statement is offered when the run captured exactly the words it was read against", () => {
  const { slots, refused } = run("reading", ["1", "2"], ["1", "2"]);
  assert.deepEqual([slots.length, slots[0].readings, refused.length], [1, ["1", "2"], 0]);
});

test("a statement is refused when any captured word changed, is missing or was not read", () => {
  for (const captured of [["3"], ["1"], ["1", "2", "3"], []]) {
    const { slots, refused } = run("reading", ["1", "2"], captured);
    assert.deepEqual([slots.length, refused.length], [0, 1]);
  }
});

test("other slots are left to the signer", () => {
  assert.deepEqual(run("held", ["1"], ["1"]), { slots: [], refused: [] });
});
