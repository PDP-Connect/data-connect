// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { splitRowName } from "./sources-view-model.ts";

test("the service is the title and the account or label follows it", () => {
  assert.deepEqual(splitRowName("Amazon - shared-orders@example.com", "Amazon"), { rowTitle: "Amazon", rowLabel: "shared-orders@example.com" });
  assert.deepEqual(splitRowName("DoorDash - Travel laptop", "DoorDash"), { rowTitle: "DoorDash", rowLabel: "Travel laptop" });
  assert.deepEqual(splitRowName("Steam · account 2", "Steam"), { rowTitle: "Steam", rowLabel: "account 2" });
});

test("a name never carries two hyphen joins", () => {
  assert.deepEqual(splitRowName("GitHub - Cedar Studio - scene-account", "GitHub"), { rowTitle: "GitHub", rowLabel: "Cedar Studio · scene-account" });
});

test("a name that is only the service has no second line", () => {
  assert.deepEqual(splitRowName("Steam", "Steam"), { rowTitle: "Steam", rowLabel: null });
});

test("the person's own label keeps the service as the title", () => {
  assert.deepEqual(splitRowName("Travel laptop", "DoorDash"), { rowTitle: "DoorDash", rowLabel: "Travel laptop" });
});
