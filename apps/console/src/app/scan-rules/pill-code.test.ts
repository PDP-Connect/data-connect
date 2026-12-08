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

test("source: defaulted, loosely compared, asserted and Set-member pill labels are reported", () => {
  for (const source of [
    'const text = verdict.pill.label ?? "none"; text === EXPECTED;',
    '(verdict.pill.label ?? "") === EXPECTED',
    'verdict.pill.label == EXPECTED',
    "EXPECTED != verdict.pill.label",
    "verdict.pill!.label === EXPECTED",
    "(verdict.pill as Pill).label === EXPECTED",
    "KNOWN.has(verdict.pill.label)",
    'switch (verdict.pill.label ?? "") { default: break; }',
  ]) flagged(source);
});

test("source: defaults, loose equality and Set membership on unrelated labels are clean", () => {
  const source = [
    'const text = menuItem.label ?? "none"; text === "Archived";',
    "menuItem.label == EXPECTED",
    "KNOWN.has(menuItem.label)",
    "const shown = verdict.pill.label ?? fallbackText;",
    "const same = verdict.pill.code == other.pill.code;",
  ].join("\n");
  assert.deepEqual(rule.violations(source, file), []);
});

test("source: a checking helper handed the pill label is reported", () => {
  flagged('const pill = nestedObject(verdict, "pill"); checkVocabulary(pill?.label, KNOWN_LABELS, "pill.label", unknown);');
  flagged("assertKnownLabel(verdict.pill.label);");
  flagged("vocab.checkVocabulary(verdict.pill.label, KNOWN);");
});

test("source: helpers that only display the label, or check another pill field, are clean", () => {
  const source = [
    'const pill = nestedObject(verdict, "pill");',
    'checkVocabulary(pill?.tone, KNOWN_TONES, "pill.tone", unknown);',
    "render(verdict.pill.label);",
    "checkVocabulary(menuItem.label, KNOWN);",
  ].join("\n");
  assert.deepEqual(rule.violations(source, file), []);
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
