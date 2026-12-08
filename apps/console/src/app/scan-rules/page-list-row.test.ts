// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./page-list-row.rule.ts";

defineScanRule(rule);

const count = (source: string) => rule.violations(source, "apps/console/src/example.tsx").length;

test("source: page-list-row finds a divided list, a table and a raw list item", () => {
  assert.equal(count(`<ul className="divide-y"><Row /></ul>`), 1);
  assert.equal(count(`<table><tbody /></table>`), 1);
  // The Remove unused apps confirmation: app names in a plain list.
  assert.equal(count(`<ul>{chosen.map(app => <li key={app.id}>{app.name} · {app.place}</li>)}</ul>`), 1);
  assert.equal(count(`<ul><li>One</li><li>Two</li></ul>`), 2);
});

test("source: page-list-row passes a Row, including one inside a semantic li", () => {
  assert.equal(count(`<Row><tablet /></Row>`), 0);
  assert.equal(count(`<ul>{apps.map(app => <li key={app.id}><Row name={app.name} /></li>)}</ul>`), 0);
  assert.equal(count(`<ul><li><div><RecordRow entry={entry} /></div></li></ul>`), 0);
  assert.equal(count("// <li>One</li> in a comment\n<div />"), 0);
});
