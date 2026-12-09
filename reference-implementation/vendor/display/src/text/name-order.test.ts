// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { compareNames } from "./plain-words.ts";

const sorted = (names: readonly string[]) => [...names].sort(compareNames);

test("numbers inside a name are read as numbers", () => {
  const names = ["Library 10", "Library 2", "Library 1", "Library 11", "Library 19", "Library 20"];
  assert.deepEqual(sorted(names), ["Library 1", "Library 2", "Library 10", "Library 11", "Library 19", "Library 20"]);
});

test("case does not decide the order between different names", () => {
  assert.deepEqual(sorted(["beta", "Alpha", "alpine", "Gamma"]), ["Alpha", "alpine", "beta", "Gamma"]);
});

test("names that differ only by case keep one order, whatever order they arrive in", () => {
  assert.deepEqual(sorted(["steam", "Steam"]), sorted(["Steam", "steam"]));
  assert.deepEqual(sorted(["b 2", "B 10", "b 10", "B 2"]), sorted(["B 2", "b 10", "b 2", "B 10"]));
  assert.equal(compareNames("Steam", "Steam"), 0);
});

test("an accent still tells two names apart", () => {
  assert.notEqual(compareNames("Café", "Cafe"), 0);
});

test("an empty name sorts first and does not throw", () => {
  assert.deepEqual(sorted(["b", "", "a"]), ["", "a", "b"]);
});
