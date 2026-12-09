// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./page-fold.rule.ts";

defineScanRule(rule);

const technical = "apps/console/src/app/(console)/settings/technical/page.tsx";
const plain = "apps/console/src/app/(console)/settings/page.tsx";
const count = (source: string, file = plain) => rule.violations(source, file).length;

test("source: page-fold finds a native disclosure on a page that is not technical", () => {
  assert.equal(count(`<details><summary>More</summary></details>`), 1);
  assert.equal(count(`<details open>x</details>`), 1);
});

test("source: page-fold passes the component, a technical page, a comment and a string", () => {
  assert.equal(count(`<Details><summary>More</summary></Details>`), 0);
  assert.equal(count(`<details><summary>Raw answer</summary></details>`, technical), 0);
  // The consent screen mentions a native fold in a line comment only.
  assert.equal(count("{/* a native <details> would hide it */}\n// <details>\n<div />"), 0);
  assert.equal(count(`const text = "<details>";`), 0);
});
