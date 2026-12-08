// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./z-index.rule.ts";

defineScanRule(rule);

const found = (source: string) => rule.violations(source, "x.tsx");

test("source: z-index: a number in a style rule, a style object or an inline style string is reported", () => {
  assert.equal(found(".menu { z-index: 50; }").length, 1);
  assert.equal(found("const style = { zIndex: 10 };").length, 1);
  assert.equal(found('el.style.cssText = "position:absolute;z-index:5;";').length, 1);
  assert.equal(found(".under { z-index: -1; }").length, 1);
});

test("source: z-index: a Tailwind z number, plain, arbitrary or behind a variant, is reported", () => {
  assert.equal(found('<div className="fixed inset-0 z-50" />').length, 1);
  assert.equal(found('<input className="focus-visible:z-10" />').length, 1);
  assert.equal(found('<div className="z-[90] -z-10" />').length, 2);
  assert.equal(found('<div className="**:data-[slot=kbd]:z-50" />').length, 1);
});

test("source: z-index: asking for a layer by name is clean", () => {
  assert.deepEqual(found(".menu { z-index: var(--z-menu); }"), []);
  assert.deepEqual(found('<div className="fixed inset-0 z-(--z-dialog-backdrop)" />'), []);
  assert.deepEqual(found('<div className="z-[var(--z-menu)]" />'), []);
  assert.deepEqual(found("const style = { zIndex: 'var(--z-menu)' };"), []);
});

test("source: z-index: prose about a number and names that only contain z-N are clean", () => {
  assert.deepEqual(found("// the menu sits at z-index: 50 today\n/* z-50 */"), []);
  assert.deepEqual(found('<div className="size-z-50x data-z-10 w-z-1" />'), []);
});
