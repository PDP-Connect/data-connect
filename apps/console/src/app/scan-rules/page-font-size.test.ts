// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./page-font-size.rule.ts";

defineScanRule(rule);

const count = (source: string) => rule.violations(source, "apps/console/src/example.tsx").length;

test("source: page-font-size finds a size utility and a legacy type class", () => {
  assert.equal(count(`<p className="text-sm">x</p>`), 1);
  assert.equal(count(`<p className="text-[13px]">x</p>`), 1);
  assert.equal(count(`<p className="pdpp-caption">x</p>`), 1);
});

test("source: page-font-size passes text colors and alignment", () => {
  assert.equal(count(`<p className="text-center text-muted-foreground">x</p>`), 0);
  assert.equal(count("// text-sm in a comment\n<p />"), 0);
});
