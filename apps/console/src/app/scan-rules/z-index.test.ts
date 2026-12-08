// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./z-index.rule.ts";

defineScanRule(rule);

const found = (source: string, file = "x.tsx") => rule.violations(source, file);

test("source: z-index: a number in a style rule, a style object or an inline style string is reported", () => {
  assert.equal(found(".menu { z-index: 50; }", "x.css").length, 1);
  assert.equal(found("const style = { zIndex: 10 };").length, 1);
  assert.equal(found('el.style.cssText = "position:absolute;z-index:5;";').length, 1);
  assert.equal(found(".under { z-index: -1; }", "x.css").length, 1);
});

test("source: z-index: a quoted key, a signed, cast or string number and a member assignment are reported", () => {
  assert.equal(found("const style = { 'zIndex': 10 };").length, 1);
  assert.equal(found('const style = { "z-index": 10 };').length, 1);
  assert.equal(found("const style = { zIndex: '50' };").length, 1);
  assert.equal(found("const style = { zIndex: (10) as const };").length, 1);
  assert.equal(found("const style = { zIndex: open ? 10 : 'var(--z-menu)' };").length, 1);
  assert.equal(found("el.style.zIndex = 5;").length, 1);
  assert.equal(found('el.style["zIndex"] = "5";').length, 1);
  assert.equal(found('el.style.setProperty("z-index", "5");').length, 1);
  assert.equal(found('<div style={{ zIndex: 10 }} />').length, 1);
  assert.equal(found(".menu { z-index: +50; }", "x.css").length, 1);
  assert.equal(found(".menu { z-index:50 !important; }", "x.css").length, 1);
  assert.equal(found('<div className="[z-index:5]" />').length, 1);
});

test("source: z-index: a Tailwind z number, plain, arbitrary or behind a variant, is reported", () => {
  assert.equal(found('<div className="fixed inset-0 z-50" />').length, 1);
  assert.equal(found('<input className="focus-visible:z-10" />').length, 1);
  assert.equal(found('<div className="z-[90] -z-10" />').length, 2);
  assert.equal(found('<div className="**:data-[slot=kbd]:z-50" />').length, 1);
  assert.equal(found('const base = cn("relative", open && "z-20");').length, 1);
  assert.equal(found("const c = `fixed ${a} z-30`;").length, 1);
  assert.equal(found(".a { @apply fixed z-50; }", "x.css").length, 1);
});

test("source: z-index: asking for a layer by name is clean", () => {
  assert.deepEqual(found(".menu { z-index: var(--z-menu); }", "x.css"), []);
  assert.deepEqual(found('<div className="fixed inset-0 z-(--z-dialog-backdrop)" />'), []);
  assert.deepEqual(found('<div className="z-[var(--z-menu)]" />'), []);
  assert.deepEqual(found("const style = { zIndex: 'var(--z-menu)' };"), []);
  assert.deepEqual(found("const style = { zIndex: layers.menu }; el.style.zIndex = layer;"), []);
});

test("source: z-index: prose about a number and names that only contain z-N are clean", () => {
  assert.deepEqual(found("// the menu sits at z-index: 50 today\n/* z-50 */"), []);
  assert.deepEqual(found('<div className="size-z-50x data-z-10 w-z-1" />'), []);
  assert.deepEqual(found("export const A = () => <p>The menu sits at z-50, set with z-index: 50.</p>;"), []);
  assert.deepEqual(found("/* z-index: 50 */ .a::after { color: red; } /* @apply z-50; */", "x.css"), []);
});
