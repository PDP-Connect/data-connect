// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { APPROVAL_SECTION_ORDER, approvalBreadth, approvalHeadline, approvalSections, approvalSelectionLimits, approvalSummaryLine, unknownAppName } from "./approval-words.ts";

test("approval section order is identity, duration, after, read, independent of insertion order", () => {
  assert.deepEqual(APPROVAL_SECTION_ORDER, ["identity", "duration", "after", "read"]);
  assert.deepEqual(approvalSections({ read: 4, after: 3, duration: 2, identity: 1 }), [1, 2, 3, 4]);
});

test("approval counts group thousands and keep the singular record wording", () => {
  assert.equal(approvalSummaryLine(1234, "For 90 days."), "1,234 data sources · for 90 days");
  assert.match(approvalBreadth(1234), /^All 1,234 types of data/u);
  assert.equal(approvalSelectionLimits({ resources: ["one"] }), "Only 1 specific record.");
  assert.equal(approvalSelectionLimits({ resources: Array(1234).fill("record") }), "Only 1,234 specific records.");
});

test("the headline names the app only when the app gave a name, and never names a data source", () => {
  assert.equal(approvalHeadline("Concert Finder"), "Concert Finder wants to read your data");
  assert.equal(approvalHeadline("  Concert Finder "), "Concert Finder wants to read your data");
  for (const none of [null, undefined, "", "   ", unknownAppName]) {
    assert.equal(approvalHeadline(none), "An app wants to read your data");
  }
  assert.equal(approvalHeadline("x".repeat(80)), `${"x".repeat(59)}… wants to read your data`);
});
