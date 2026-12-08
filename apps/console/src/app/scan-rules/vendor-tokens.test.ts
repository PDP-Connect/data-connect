// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./vendor-tokens.rule.ts";

defineScanRule(rule);

const found = (source: string) => rule.violations(source, "x.tsx");

test("source: vendor-tokens: a raw Tailwind palette colour class is reported, with or without an opacity or variant", () => {
  assert.equal(found('<div className="border-amber-300 bg-amber-50 text-amber-800" />').length, 3);
  assert.equal(found('<div className="dark:bg-amber-900/20 hover:text-gray-600" />').length, 2);
  assert.equal(found('<svg className="fill-emerald-500 stroke-sky-400 ring-red-500" />').length, 3);
});

test("source: vendor-tokens: a hex colour or an oklch literal in code or CSS is reported", () => {
  assert.equal(found('const colour = "#dc2626";').length, 1);
  assert.equal(found("color: var(--destructive, #dc2626); background: #fff;").length, 2);
  assert.equal(found('const HUMAN = "oklch(0.52 0.11 45)";').length, 1);
  assert.equal(found("--matte: oklch(0.08 0.005 260);").length, 1);
});

test("source: vendor-tokens: design colours, tints of a design colour and non-palette utilities are clean", () => {
  assert.deepEqual(found('<div className="bg-callout-warning-bg text-callout-warning-fg border-warning/40 bg-warning-tint text-muted-foreground" />'), []);
  assert.deepEqual(found('<div className="bg-[color:var(--human)] text-[color:var(--success)] shadow-overlay" />'), []);
  assert.deepEqual(found(".a { color: var(--status-danger-fg); background: color-mix(in oklab, var(--primary) 10%, transparent); }"), []);
});

test("source: vendor-tokens: page anchors, names that only contain a colour word and prose are clean", () => {
  assert.deepEqual(found('<a href="#add">Add</a> <a href="#fee">Fee</a>'), []);
  assert.deepEqual(found('<div className="data-text-gray-600x tabular-bg-red-500" />'), []);
  assert.deepEqual(found("// was bg-amber-50 and #fff and oklch(0.5 0 0)\n/* text-gray-600 */"), []);
});
