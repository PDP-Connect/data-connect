// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as streamDisplay from "./stream-display.ts";

test("only the last word of a declared label follows the ordered noun rules", () => {
  const fixtures = [
    ["Your Garmin HRV status", "Your Garmin HRV status"],
    ["Your readiness", "Your readiness"],
    ["Mailing address", "Mailing address"],
    ["Current progress", "Current progress"],
    ["Calendar entries", "Calendar entry"],
    ["Business addresses", "Business address"],
    ["Evening classes", "Evening class"],
    ["Notion databases", "Notion database"],
    ["Recent purchases", "Recent purchase"],
    ["Survey responses", "Survey response"],
    ["Travel expenses", "Travel expense"],
    ["Work boxes", "Work box"],
    ["Saved searches", "Saved search"],
    ["Saved wishes", "Saved wish"],
    ["Orders", "Order"],
    ["Reading history", "Reading history"],
    ["Entries and orders", "Entries and order"],
  ] as const;
  for (const [label, expected] of fixtures) {
    assert.equal(streamDisplay.streamSingularLabel?.({ display: { label }, name: "unrelated_code" }), expected, label);
  }
});

test("an explicit singular wins without changing the declared plural or synthesizing a label", () => {
  const stream = { display: { label: "Calendar entries", singular_label: "Diary item" }, name: "events" };
  assert.equal(streamDisplay.streamDisplayLabel("events", stream), "Calendar entries");
  assert.equal(streamDisplay.streamSingularLabel?.(stream), "Diary item");
  assert.equal(streamDisplay.streamSingularLabel?.({ name: "events" }), undefined);
});
