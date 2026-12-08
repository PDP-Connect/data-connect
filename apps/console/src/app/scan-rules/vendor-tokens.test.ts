// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./vendor-tokens.rule.ts";

defineScanRule(rule);

const found = (source: string, file = "x.tsx") => rule.violations(source, file);

test("source: vendor-tokens: a raw Tailwind palette colour class is reported, with or without an opacity or variant", () => {
  assert.equal(found('<div className="border-amber-300 bg-amber-50 text-amber-800" />').length, 3);
  assert.equal(found('<div className="dark:bg-amber-900/20 hover:text-gray-600" />').length, 2);
  assert.equal(found('<svg className="fill-emerald-500 stroke-sky-400 ring-red-500" />').length, 3);
});

test("source: vendor-tokens: a hex colour or an oklch literal in code or CSS is reported", () => {
  assert.equal(found('const colour = "#dc2626";').length, 1);
  assert.equal(found("color: var(--destructive, #dc2626); background: #fff;", "x.css").length, 2);
  assert.equal(found('const HUMAN = "oklch(0.52 0.11 45)";').length, 1);
  assert.equal(found("--matte: oklch(0.08 0.005 260);", "x.css").length, 1);
});

test("source: vendor-tokens: design colours, tints of a design colour and non-palette utilities are clean", () => {
  assert.deepEqual(found('<div className="bg-callout-warning-bg text-callout-warning-fg border-warning/40 bg-warning-tint text-muted-foreground" />'), []);
  assert.deepEqual(found('<div className="bg-[color:var(--human)] text-[color:var(--success)] shadow-overlay" />'), []);
  assert.deepEqual(found(".a { color: var(--status-danger-fg); background: color-mix(in oklab, var(--primary) 10%, transparent); }", "x.css"), []);
});

test("source: vendor-tokens: page anchors, names that only contain a colour word and prose are clean", () => {
  assert.deepEqual(found('<a href="#add">Add</a> <a href="#fee">Fee</a>'), []);
  assert.deepEqual(found('<div className="data-text-gray-600x tabular-bg-red-500" />'), []);
  assert.deepEqual(found("// was bg-amber-50 and #fff and oklch(0.5 0 0)\n/* text-gray-600 */"), []);
});

test("source: vendor-tokens: purple and the remaining Tailwind palette families are reported", () => {
  assert.equal(found('<div className="dark:hover:bg-purple-500/20 text-indigo-950 fill-rose-50 ring-offset-cyan-500" />').length, 4);
  assert.equal(found('<div className="border-x-orange-100 via-fuchsia-400 to-teal-600 from-lime-200" />').length, 4);
});

test("source: vendor-tokens: bracket hex is reported through JSX, composition calls and templates", () => {
  assert.equal(found('<div className={cn("hover:bg-[#dc2626]", enabled && "border-[#abcdef88]")} />').length, 2);
  assert.equal(found('const classes = `dark:bg-[#abc] ${enabled ? "bg-[#1234]" : "bg-warning"}`;').length, 2);
  assert.equal(found('<svg fill="#fff" style={{ backgroundColor: "#abcdef" }} />').length, 2);
});

test("source: vendor-tokens: RGB and HSL Tailwind values and CSS declarations are reported", () => {
  assert.equal(found('const variants = cva("shadow-[0_1px_2px_rgba(0,0,0,0.12)]", { variants: { primary: { a: "bg-[hsl(180_50%_50%)]" } } });').length, 2);
  assert.equal(found('.a { color: rgb(10 20 30); background: hsla(180, 50%, 50%, .2); box-shadow: 0 1px rgba(0,0,0,.1) }', "x.css").length, 3);
});

test("source: vendor-tokens: CSS ID selectors, fragment URLs and quoted content are not paint", () => {
  assert.deepEqual(found('main #add, #fee { content: "#bad"; filter: url(#cab); color: var(--fg); }', "x.css"), []);
  assert.equal(found('main #add { color: #add; }', "x.css").length, 1);
});

test("source: vendor-tokens: JSX link and ID literals, selector calls and prose are not paint", () => {
  assert.deepEqual(found('<a href = {"#add"} id="fee">Use bg-purple-500 or #dc2626</a>'), []);
  assert.deepEqual(found('const href = "#fee"; document.querySelector("#add"); const prose = "Prefer purple to bg-purple-500";'), []);
  assert.deepEqual(found('<svg fill="url(#add)" className="[#fee]:fill-warning bg-[url(#add)]" />'), []);
});

test("source: vendor-tokens: unnumbered black and white utilities are reported, near misses are clean", () => {
  assert.equal(found('<div className={cn("fixed inset-0 bg-black/40 text-white", x)} />').length, 2);
  assert.deepEqual(found('<div className="bg-blackout text-whitespace-nowrap border-white-ish" />'), []);
});

test("source: vendor-tokens: a lone palette utility returned from a helper is reported, prose and design tokens are clean", () => {
  assert.equal(found('function row(s: string): string {\n  if (s) {\n    return "border-l-green-600";\n  }\n  return "border-l-amber-500";\n}').length, 2);
  assert.deepEqual(found('function row(): string { return "border-l-destructive"; }'), []);
  assert.deepEqual(found('const label = "text-red-500 is a palette class";'), []);
});
