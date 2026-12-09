// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./page-spacing.rule.ts";

defineScanRule(rule);

const count = (source: string) => rule.violations(source, "apps/console/src/example.tsx").length;

test("source: page-spacing finds margins, padding, gaps and auto margins", () => {
  assert.equal(count(`<div className="mt-4 gap-2" />`), 2);
  assert.equal(count(`<div className="p-[3px]" />`), 1);
  assert.equal(count(`<div className="px-5 py-8" />`), 2);
  assert.equal(count(`<div className="mt-auto" />`), 1);
  assert.equal(count(`<div className="mx-auto max-w-4xl" />`), 1);
});

test("source: page-spacing passes a width class, a comment and plain text", () => {
  assert.equal(count(`<div className="max-w-4xl" />`), 0);
  assert.equal(count(`<div className="w-full min-w-0" />`), 0);
  assert.equal(count("// mt-4 in a comment\n<div />"), 0);
});
