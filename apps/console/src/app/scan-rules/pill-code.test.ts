// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./pill-code.rule.ts";

defineScanRule(rule);

const file = "apps/console/src/app/(console)/example.tsx";


function flagged(source: string): void {
  assert.match(rule.violations(source, file).join("\n"), /decides from the pill label/u, source);
}

test("source: direct, optional and reversed pill-label comparisons and switches are reported", () => {
  for (const source of [
    "response.verdict.pill.label === EXPECTED",
    "otherPill?.label !== expected",
    "expected === verdict.pill.label",
    "switch (verdict?.pill.label) { default: break; }",
  ]) flagged(source);
});

test("source: parenthesized pill-label comparisons and constant bracket members are reported", () => {
  for (const source of [
    "(verdict.pill.label) === EXPECTED",
    'EXPECTED !== (verdict["pill"][("label")])',
    'switch ((verdict.pill[("label")])) { default: break; }',
  ]) flagged(source);
});

test("source: a destructured pill label remains a pill label in switch and equality decisions", () => {
  flagged('const { label: wording } = verdict.pill; switch (wording) { case "Archived": break; }');
  flagged('const { pill: { ["label"]: wording } } = verdict; wording === EXPECTED;');
  flagged("const pill = verdict.pill; const label = pill.label; label !== EXPECTED;");
});

test("source: membership and constructing pill tone from its own copied label are reported", () => {
  flagged('const { label } = verdict.pill; ["Healthy"].includes(label);');
  flagged('const data = { pill: { label, tone: label === "Healthy" ? "green" : "amber" } };');
});

test("source: code decisions, label display and unrelated labels using exact pill wording are clean", () => {
  const source = [
    '// if (verdict.pill.label === EXPECTED) {}',
    '/* switch (verdict.pill.label) { default: break; } */',
    'const current = verdict.pill.code === "healthy";',
    'switch (verdict?.pill.code) { default: break; }',
    'const menu = menuItem.label === "Archived";',
    'const local = localLabel === "Healthy";',
    'const output = <span>{verdict.pill.label}</span>;',
    'const demoText = "Healthy";',
    'const { label } = verdict.pill; { const {label} = menuItem; label === "Archived"; }',
    'function render(label: string) { return label === "Archived"; }',
  ].join("\n");
  assert.deepEqual(rule.violations(source, file), []);
});
