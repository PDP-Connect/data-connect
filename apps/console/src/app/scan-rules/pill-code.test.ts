// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./pill-code.rule.ts";

defineScanRule(rule);

const file = "apps/console/src/app/(console)/example.tsx";

test("source: decisions using the pill label are reported even with constants, optional access or reversed comparisons", () => {
  const code = [
    "const foo = response.verdict.pill.label === EXPECTED;",
    "const bar = otherPill?.label !== expected;",
    "switch (verdict?.pill.label) { default: break; }",
    'const baz = value === "Missing optional data";',
    'const inverse = "Expired while waiting for you" !== localLabel;',
    "const red = localLabel === 'Can\\'t collect';",
    "const reversed = expected === verdict.pill.label;",
  ].join("\n");
  assert.deepEqual(rule.violations(code, file).map((match) => match.split(":")[0]), [
    "line 1", "line 2", "line 3", "line 7", "line 4", "line 5", "line 6",
  ]);
});

test("source: code comparisons, label display, unrelated menu labels and comments remain clean", () => {
  const code = [
    "// if (verdict.pill.label === EXPECTED) {}",
    "/* switch (verdict.pill.label) { default: break; } */",
    'const current = verdict.pill.code === "healthy";',
    "switch (verdict?.pill.code) { default: break; }",
    "const sameItem = menuItem.label === expectedMenuLabel;",
    'const output = <span>{verdict.pill.label}</span>;',
    'const demoText = "Healthy";',
  ].join("\n");
  assert.deepEqual(rule.violations(code, file), []);
});
