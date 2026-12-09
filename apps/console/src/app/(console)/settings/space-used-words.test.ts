// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { spaceUsedWords, spaceWords } from "./space-used-words.ts";

test("stored sizes use one decimal only below ten, without a trailing zero", () => {
  assert.equal(spaceWords(1_400_000), "1.4 MB");
  assert.equal(spaceWords(6_400_000_000), "6.4 GB");
  assert.equal(spaceWords(9_900_000_000), "9.9 GB");
  assert.equal(spaceWords(10_000_000), "10 MB");
  assert.equal(spaceWords(137_000_000), "137 MB");
  assert.equal(spaceWords(350_000_000), "350 MB");
  assert.equal(spaceWords(24_000_000_000), "24 GB");
  assert.equal(spaceWords(1_000_000_000), "1 GB");
  assert.equal(spaceWords(6_000_000_000), "6 GB");
});

test("rounding happens before choosing the displayed precision", () => {
  assert.equal(spaceWords(9_949_999_999), "9.9 GB");
  assert.equal(spaceWords(9_950_000_000), "10 GB");
  assert.equal(spaceWords(9_960_000), "10 MB");
  assert.equal(spaceWords(1_250_000_000_000), "1.3 TB");
});

test("a rounded thousand steps up to the next decimal unit", () => {
  assert.equal(spaceWords(999_499_999), "999 MB");
  assert.equal(spaceWords(999_500_000), "1 GB");
  assert.equal(spaceWords(999_499_999_999), "999 GB");
  assert.equal(spaceWords(999_500_000_000), "1 TB");
  assert.equal(spaceWords(999_600_000_000), "1 TB");
});

test("a tiny, empty or still-unmeasured size keeps its existing wording", () => {
  assert.equal(spaceWords(999_999), "Less than 1 MB");
  assert.equal(spaceWords(0), "Nothing stored yet");
  assert.equal(spaceWords(-1), "Nothing stored yet");
  assert.equal(spaceUsedWords(null), "Working out the size");
  assert.equal(spaceUsedWords(0), "Nothing stored yet");
  assert.equal(spaceUsedWords(1_400_000), "1.4 MB");
});
