// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { HOSTED_UI_CSS } from "../server/hosted-ui.ts";

const APPROVAL_SCOPE = ".hosted-ui-console-page:has(.hosted-ui-consent-pair)";

function approvalRule(suffix: string): string {
  const selector = `${APPROVAL_SCOPE}${suffix}`;
  const start = HOSTED_UI_CSS.lastIndexOf(`\n${selector} {`);
  assert.ok(start >= 0, `Missing approval-scoped rule: ${selector}`);
  return HOSTED_UI_CSS.slice(start, HOSTED_UI_CSS.indexOf("}", start));
}

test("approval title uses the picker's task measure with a shrinkable text box, never wider than its column", () => {
  // A head wider than the page's column is centred past both edges, and the title loses its first letters.
  const head = approvalRule(" .hosted-ui-consent-head");
  assert.match(head, /width: min\(100%, 42rem\)/);
  assert.doesNotMatch(head, /\b\d+vw\b/, "the width follows the column, not the window");
  assert.match(approvalRule(" .hosted-ui-consent-head > .hosted-ui-intro"), /min-width: 0/);
});

test("approval Don't allow uses the picker's outlined control border", () => {
  assert.ok(HOSTED_UI_CSS.includes("--control-border: oklch(0.62 0.005 75)"));
  assert.match(approvalRule(' .hosted-ui-consent-pair .hosted-ui-button[data-variant="ghost"]'), /border: 1\.5px solid var\(--control-border\)/);
});
