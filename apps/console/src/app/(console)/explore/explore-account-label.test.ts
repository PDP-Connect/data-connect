// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { exploreSourceAccount } from "./explore-account-label.ts";

test("Explore recognizes regular account labels with each supported join", () => {
  assert.deepEqual(exploreSourceAccount("Amazon - family@example.com"), { name: "Amazon", account: "family@example.com" });
  assert.deepEqual(exploreSourceAccount("Amazon — family@example.com"), { name: "Amazon", account: "family@example.com" });
  assert.deepEqual(exploreSourceAccount("Notes · Work"), { name: "Notes", account: "Work" });
  assert.deepEqual(exploreSourceAccount("Notes · Work account"), { name: "Notes", account: "Work account" });
});

test("Explore keeps source name pieces together before the last account join", () => {
  assert.deepEqual(exploreSourceAccount("Cedar Workshop · Messages · Gmail"), { name: "Cedar Workshop · Messages", account: "Gmail" });
  assert.deepEqual(exploreSourceAccount("Cedar Workshop · Messages · Gmail · family@example.com"), { name: "Cedar Workshop · Messages · Gmail", account: "family@example.com" });
  assert.deepEqual(exploreSourceAccount("Cedar Workshop — Messages · Gmail"), { name: "Cedar Workshop — Messages", account: "Gmail" });
});

test("Explore uses the last valid join when display punctuation and a hyphen coexist", () => {
  assert.deepEqual(exploreSourceAccount("Notes · Workshop - family@example.com"), { name: "Notes · Workshop", account: "family@example.com" });
  assert.deepEqual(exploreSourceAccount("Notes · Work - home"), { name: "Notes", account: "Work - home" });
});

test("Explore leaves ordinary hyphens in names alone", () => {
  assert.equal(exploreSourceAccount("Hacker-News"), undefined);
  assert.equal(exploreSourceAccount("Jellyfin - local"), undefined);
});

test("Explore does not create an account or name from an empty label part", () => {
  for (const label of [" · Work", "Notes · ", " — Work", "Notes — ", " - family@example.com", "Notes - ", " · Notes · Work", "Notes · Work · ", "Notes · · Work"]) {
    assert.equal(exploreSourceAccount(label), undefined, label);
  }
});
