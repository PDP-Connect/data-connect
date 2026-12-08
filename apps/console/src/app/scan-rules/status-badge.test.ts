// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./status-badge.rule.ts";

defineScanRule(rule);

test("source: hand-built state marks and status-color pills are flagged without catching decoration", () => {
  const file = "apps/console/src/status.tsx";
  for (const source of [
    '<span className="rr-g-state">Waiting</span>',
    '<p className="rr-g-state--sentence">Waiting</p>',
    '<span data-tone="accent">Running</span>',
    "<span className={`pdpp-status-badge ${statusClass}`}>{label}</span>",
    '<span className="rounded-full bg-red-500">Failed</span>',
    '<span className="rounded-full bg-amber-100">Needs attention</span>',
    '<span className="rounded-full text-danger">{"Stopped"}</span>',
  ]) {
    assert.equal(rule.violations(source, file).length, 1, source);
  }
  for (const source of [
    '<StatusBadge tone="accent">Syncing</StatusBadge>',
    '<span className="rounded-full bg-green-600" aria-hidden="true" />',
    '<span className="rounded-full bg-red-500">Promotional offer</span>',
    '<span className="bg-red-500">Failed</span>',
    '/* <span data-tone="accent">Running</span> */',
    "<Button data-tone={tone} />",
    "<label className={buttonClass({ tone })} data-tone={tone} />",
    '<div className="rr-s-toast" data-tone="error" role="alert" />',
    '<StateMark tone="attention" className="rr-g-state--sentence">{warning}</StateMark>',
  ]) {
    assert.deepEqual(rule.violations(source, file), [], source);
  }
});

test("source: shapes the first version of the rule missed are flagged", () => {
  const file = "apps/console/src/status.tsx";
  const flagged: Record<string, string> = {
    "a class held in a local constant": 'const badge = "rr-g-state"; const A = () => <span className={badge}>Waiting</span>;',
    "a constant used inside a template": 'const base = "pdpp-status-badge"; const A = () => <b className={`${base} x`}>Waiting</b>;',
    "a rounded blue Syncing pill": '<span className="rounded-full bg-blue-100">Syncing</span>',
    "a pill whose classes are reordered": '<span className="px-2 bg-amber-100 text-xs rounded-full">Needs attention</span>',
    "a pill with a variant prefix on the colour": '<span className="rounded-full dark:bg-red-500">Failed</span>',
    "a pill on a native tag other than span": '<div className="rounded-full bg-green-600">Connected</div>',
    "a class inside a call": '<span className={cn("rr-g-state", extra)}>Waiting</span>',
    "a class as an object key": '<span className={clsx({ "rr-g-state__dot": on })} />',
    "a class in a parenthesised conditional": '<span className={(on ? "rr-g-state" : "")}>Waiting</span>',
    "a class in a conditional expression": '<span className={on ? "pdpp-status-badge" : undefined}>Waiting</span>',
    "a data-tone given as an expression string": '<span data-tone={"danger"}>Failed</span>',
    "a data-tone held in a constant": 'const tone = "attention"; const A = () => <span data-tone={tone}>Stopped</span>;',
    "a modifier on a component that is not the shared badge": '<Chip className="rr-g-state--sentence">Waiting</Chip>',
    "an aliased import of another name": 'import { StateMark as Mark } from "x"; const A = () => <Chip className="rr-g-state">x</Chip>;',
  };
  for (const [name, source] of Object.entries(flagged)) {
    assert.equal(rule.violations(source, file).length, 1, name);
  }
});

test("source: shapes the first version of the rule flagged wrongly are clean", () => {
  const file = "apps/console/src/status.tsx";
  const clean: Record<string, string> = {
    "a span with a tone that belongs to something else": '<span data-tone="muted">Waiting</span>',
    "a span with a dynamic tone": "<span data-tone={tone}>Waiting</span>",
    "a modifier on an aliased StateMark": 'import { StateMark as Mark } from "x"; const A = () => <Mark className="rr-g-state--sentence">w</Mark>;',
    "a modifier on an aliased StatusBadge": 'import { StatusBadge as Badge } from "x"; const A = () => <Badge className="rr-g-state--sentence">w</Badge>;',
    "a modifier on a namespaced StateMark": '<ui.StateMark className="rr-g-state--sentence">w</ui.StateMark>',
    "a class that only contains a mark name": '<span className="my-rr-g-state-x">Waiting</span>',
    "a pill on a word that is not a status": '<span className="rounded-full bg-blue-100">Beta</span>',
    "a class constant that is not a mark": 'const c = "rounded-full"; const A = () => <span className={c}>Failed</span>;',
    "a mark name only in a comment": '// className="rr-g-state"\nconst A = () => <span />;',
    "a mark name in a lookup key": '<span className={styles["rr-g-state"]}>Waiting</span>',
  };
  for (const [name, source] of Object.entries(clean)) {
    assert.deepEqual(rule.violations(source, file), [], name);
  }
});
