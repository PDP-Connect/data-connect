// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { FEW_SPOTS, SPOTS, spotsFor } from "./stage-spots.ts";

const at = (spot: { x: number; y: number }): string => `${spot.x},${spot.y}`;

test("no two spots in either table are the same place", () => {
  for (const table of [SPOTS, FEW_SPOTS]) assert.equal(new Set(table.map(at)).size, table.length);
});

test("the few table's first N spots, for 8 to 12 marks, put at most one more mark on one side than the other", () => {
  assert.equal(FEW_SPOTS.length, 12);
  for (let count = 8; count <= 12; count += 1) {
    const chosen = spotsFor(count);
    assert.equal(chosen.density, "few");
    assert.equal(chosen.spots.length, count);
    const left = chosen.spots.filter((spot) => spot.x < 50).length;
    assert.ok(Math.abs(left - (count - left)) <= 1, `${count} marks: ${left} left, ${count - left} right`);
  }
});

test("thirteen marks or more use the full table, and never two marks share a spot", () => {
  assert.equal(spotsFor(13).density, "many");
  assert.equal(spotsFor(30).spots.length, 30);
  // More marks than spots: only as many as there are spots are placed; nothing wraps onto an earlier spot.
  const crowded = spotsFor(45);
  assert.equal(crowded.spots.length, SPOTS.length);
  assert.equal(new Set(crowded.spots.map(at)).size, crowded.spots.length);
  assert.equal(spotsFor(0).spots.length, 0);
});
