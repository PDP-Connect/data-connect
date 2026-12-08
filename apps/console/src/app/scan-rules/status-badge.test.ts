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
