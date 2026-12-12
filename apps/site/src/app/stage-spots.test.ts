// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { FEW_LIMIT, fewSpots, SPOTS, spotsFor } from "./stage-spots.ts";

const at = (spot: { x: number; y: number }): string => `${spot.x},${spot.y}`;

test("no two spots are the same place, in the full table or in the open layout for any number of marks", () => {
  assert.equal(new Set(SPOTS.map(at)).size, SPOTS.length);
  for (let count = 0; count <= FEW_LIMIT; count += 1) assert.equal(new Set(fewSpots(count).map(at)).size, count);
});

test("the open layout puts at most one more mark on one side than the other, for 1 to 12 marks", () => {
  for (let count = 1; count <= FEW_LIMIT; count += 1) {
    const chosen = spotsFor(count);
    assert.equal(chosen.density, "few");
    assert.equal(chosen.spots.length, count);
    const left = chosen.spots.filter((spot) => spot.x < 50).length;
    assert.ok(Math.abs(left - (count - left)) <= 1, `${count} marks: ${left} left, ${count - left} right`);
  }
});

test("in the open layout a thread to the card cannot pass through another mark", () => {
  // A thread leaves a mark level and runs toward the card. It is clear of every other mark when, on each side, a mark
  // nearer the card is also farther from the middle height than any mark behind it: the arc opens toward the card.
  for (let count = 1; count <= FEW_LIMIT; count += 1) {
    for (const side of [fewSpots(count).filter((spot) => spot.x < 50), fewSpots(count).filter((spot) => spot.x > 50)]) {
      for (const from of side) {
        for (const other of side) {
          const nearerCard = Math.abs(other.x - 50) < Math.abs(from.x - 50);
          if (other === from || !nearerCard) continue;
          assert.ok(Math.abs(other.y - 50) > Math.abs(from.y - 50), `${count} marks: the thread from ${at(from)} passes ${at(other)}`);
        }
      }
      const heights = side.map((spot) => spot.y).sort((p, q) => p - q);
      heights.slice(1).forEach((y, index) => assert.ok(y - (heights[index] ?? 0) >= 14, `${count} marks: two marks ${y - (heights[index] ?? 0)} apart on one side`));
      for (const spot of side) assert.ok(spot.y >= 12 && spot.y <= 88 && spot.x >= 5 && spot.x <= 95, `${count} marks: ${at(spot)} is off the stage`);
    }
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
