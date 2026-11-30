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

test("approval title uses the picker's task measure with a shrinkable text box", () => {
  assert.match(approvalRule(" .hosted-ui-consent-head"), /width: min\(calc\(100vw - 32px\), 42rem\)/);
  assert.match(approvalRule(" .hosted-ui-consent-head > .hosted-ui-intro"), /min-width: 0/);
});

test("approval Don't allow uses the picker's outlined control border", () => {
  assert.ok(HOSTED_UI_CSS.includes("--approval-control-border: oklch(0.62 0.005 75)"));
  assert.match(approvalRule(' .hosted-ui-consent-pair .hosted-ui-button[data-variant="ghost"]'), /border: 1\.5px solid var\(--approval-control-border\)/);
});
