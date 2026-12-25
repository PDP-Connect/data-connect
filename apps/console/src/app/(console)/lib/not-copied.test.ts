// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { notCopiedByConnector } from "./not-copied.ts";

const streams = [
  { name: "orders", display: { label: "Your orders", detail: "Orders and their items. Gift receipts are not included." } },
  { name: "returns", display: { label: "Your returns", detail: "Returns you started. Gift receipts are not included. Prices are in U.S. dollars." } },
  { name: "statements", display: { label: "Your statements", detail: "Does not include tax forms or letters." } },
  { name: "wishlist", display: { label: "Your wishlist", detail: "Items you saved, including ones not in stock." } },
  { name: "bare" },
];

test("a limit is said in the connector's own sentence, once for every kind that has it", () => {
  assert.deepEqual(notCopiedByConnector(["orders", "returns", "statements"], streams), [
    { kinds: ["orders", "returns"], label: "Your orders, Your returns", sentence: "Gift receipts are not included." },
    { kinds: ["statements"], label: "Your statements", sentence: "Does not include tax forms or letters." },
  ]);
});

test("only the kinds this sync copied are named", () => {
  assert.deepEqual(notCopiedByConnector(["statements"], streams).map((limit) => limit.label), ["Your statements"]);
});

test("a connector that states no limit gives none", () => {
  assert.deepEqual(notCopiedByConnector(["wishlist", "bare", "unknown"], streams), []);
  assert.deepEqual(notCopiedByConnector(["orders"], undefined), []);
});
