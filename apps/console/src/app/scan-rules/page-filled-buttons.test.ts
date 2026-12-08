// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./page-filled-buttons.rule.ts";

defineScanRule(rule);

test("source: page-filled-buttons reads the pages themselves", () => {
  assert.ok(rule.scope.length > 0 && rule.scope.every((path) => path.endsWith("/page.tsx")));
});
