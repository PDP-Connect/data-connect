// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { APPROVAL_SECTION_ORDER, approvalBreadth, approvalHeadline, approvalIdentity, approvalSections, approvalSelectionLimits, approvalSummaryLine, saysItIs, unknownAppName, unverifiedAppWarning } from "./approval-words.ts";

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

test("the headline names the app only when the app gave a name, and the sources it asks for", () => {
  assert.equal(approvalHeadline("Concert Finder", ["Steam"]), "Concert Finder wants to read Steam");
  assert.equal(approvalHeadline("  Concert Finder ", ["Steam", "Gmail"]), "Concert Finder wants to read data from 2 data sources");
  assert.equal(approvalHeadline("Concert Finder", []), "Concert Finder wants to read your data");
  for (const none of [null, undefined, "", "   ", unknownAppName]) {
    assert.equal(approvalHeadline(none, ["Steam"]), "An app wants to read Steam");
  }
  assert.equal(approvalHeadline("x".repeat(80), []), `${"x".repeat(59)}… wants to read your data`);
});

test("a request that was not checked says only what the app says it is, and that it cannot tell where you go", () => {
  const unchecked = approvalIdentity({ name: "Concert Finder", checked: false, returnHost: "evil.example", verifiedHost: "evil.example" });
  assert.equal(unchecked.title, "Says it is Concert Finder.");
  assert.equal(unchecked.address, "DataConnect can't tell where you go after you approve.");
  assert.equal(unchecked.warning, unverifiedAppWarning);
  assert.ok(!unchecked.summary.includes("evil.example"));
  assert.equal(approvalIdentity({ name: null, checked: false }).title, "An app that gave no name.");
  assert.equal(saysItIs(null), "An app that gave no name.");
});
