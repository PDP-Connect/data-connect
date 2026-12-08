// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./notice.rule.ts";

defineScanRule(rule);

const file = "apps/console/src/app/(console)/example.tsx";

test("source: an inset warning or danger and each sampled left-border notice are reported", () => {
  const source = [
    '<section className="mb-8 rounded-md border border-[color:var(--warning)]/35 bg-[color:var(--warning-wash)]/45 px-4 py-3 shadow-[inset_3px_0_0_0_var(--warning)]" />',
    '<section className="mb-8 rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 shadow-[inset_3px_0_0_0_color-mix(in_oklab,var(--destructive)_60%,transparent)]" />',
    '<div className="rounded-r-md border border-l-4 border-l-border px-4 py-3" role="status" />',
    '<div className="pdpp-caption mb-6 rounded-md border border-destructive/30 border-l-4 border-l-destructive/60 bg-destructive/5 px-4 py-2.5" />',
    '<div className="rounded-r-md border border-l-4 border-l-destructive/60 bg-destructive/5 px-4 py-3" />',
  ].join("\n");
  assert.deepEqual(rule.violations(source, file).map((match) => match.split(":")[0]), ["line 1", "line 2", "line 3", "line 4", "line 5"]);
});

test("source: comments, genuine live text, timeline rows, bevels and Notice usage stay clean", () => {
  const source = [
    '// <section className="shadow-[inset_3px_0_0_0_var(--warning)]" />',
    '/* <section className="shadow-[inset_3px_0_0_0_var(--warning)]" /> */',
    '{/* <div className="rounded-r-md border border-l-4 border-l-border px-4 py-3" /> */}',
    '<p role="status">Syncing</p>',
    '<li className="rounded-md border border-border/70 border-l-4 border-l-blue-500/70 bg-muted/15 px-3 py-2" />',
    '<button className="shadow-[inset_0_1px_0_rgba(255,255,255,0.18)]" />',
    '<Notice tone="warning">Rejected records</Notice>',
  ].join("\n");
  assert.deepEqual(rule.violations(source, file), []);
});
