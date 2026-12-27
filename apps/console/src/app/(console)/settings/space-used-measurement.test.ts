// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { spaceUsedWords } from "./space-used-words.ts";

test("an empty measured store does not show a misleading measurement date", () => {
  assert.equal(spaceUsedWords(1_200_000_000, "2026-12-11T21:00:00Z"), "1.2 GB · measured Dec\u00a011");
  assert.equal(spaceUsedWords(0, "2026-12-12T21:00:00Z"), "Nothing stored yet");
});

test("a known size remains readable when an invalid measurement date replaces a good one", () => {
  assert.equal(spaceUsedWords(1_200_000_000, "2026-12-11T21:00:00Z"), "1.2 GB · measured Dec\u00a011");
  assert.equal(spaceUsedWords(1_200_000_000, "invalid"), "1.2 GB");
});
